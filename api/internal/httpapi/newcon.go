package httpapi

// Credenciais do Newcon guardadas na plataforma (issue #158).
//
// A senha do Newcon expira de vez em quando. Em 09/12/2026 ela expirou: o dry-run automático do
// dia 10 falhou com "Usuário ou senha inválida." e os lances do mês não saíram. Trocar a senha
// exigia ssh na VM, editar o canopus.env e recriar o container do worker. Agora um admin troca
// pela tela (Lances → Conexões) e a senha nova vale na próxima execução, sem deploy.
//
// Quem troca a senha DENTRO do Newcon continua sendo uma pessoa: a plataforma só guarda a senha
// que já foi trocada lá. A tela de troca de senha deles não está mapeada em
// docs/canopus-newcon.md, e a regra da casa é não chutar em sistema de terceiros.
//
// Sem nada gravado, o worker segue usando NEWCON_USER e NEWCON_PASS do ambiente: a plataforma
// que nunca passou por esta tela funciona como antes.

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"

	"github.com/joaofelipe93/travus-plataforma/api/internal/db"
)

const (
	IntegracaoNewcon    = "newcon"
	contextoCofreNewcon = "integracao:newcon"

	limiteUsuarioNewcon = 100
	limiteSenhaNewcon   = 200
)

// credenciaisNewcon é o que vai cifrado em integracoes.dados_cifrados. TrocadaPor é o e-mail de
// quem salvou, para a tela dizer a quem recorrer quando o login começar a falhar.
type credenciaisNewcon struct {
	Usuario    string `json:"usuario"`
	Senha      string `json:"senha"`
	TrocadaPor string `json:"trocada_por,omitempty"`
}

// lerCredenciaisNewcon devolve (nil, nil, nil) quando não há nada gravado — o caso normal de
// "ainda usa o ambiente". Linha gravada que não decifra é erro: quem chama decide se cai no
// ambiente (o worker) ou mostra o problema (a tela).
func (s *Servidor) lerCredenciaisNewcon(ctx context.Context) (*credenciaisNewcon, *time.Time, error) {
	integ, err := s.q.BuscarIntegracao(ctx, IntegracaoNewcon)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil, nil
	}
	if err != nil {
		return nil, nil, err
	}
	if s.cfg.Cofre == nil {
		return nil, &integ.AtualizadoEm, errors.New("CHAVE_CRIPTOGRAFIA não configurada: a senha do Newcon guardada não decifra")
	}
	bruto, err := s.cfg.Cofre.Decifrar(integ.DadosCifrados, contextoCofreNewcon)
	if err != nil {
		return nil, &integ.AtualizadoEm, fmt.Errorf("a senha do Newcon não decifra (CHAVE_CRIPTOGRAFIA trocada?): %w", err)
	}
	var cred credenciaisNewcon
	if err := json.Unmarshal(bruto, &cred); err != nil {
		return nil, &integ.AtualizadoEm, err
	}
	return &cred, &integ.AtualizadoEm, nil
}

type pedidoCredenciaisNewcon struct {
	Usuario string `json:"usuario"`
	Senha   string `json:"senha"`
}

// situacaoNewcon: o que a tela Lances → Conexões mostra. Nunca devolve a senha, e nem uma dica
// dela: senha de Newcon é curta, e "os últimos 4 caracteres" entregariam metade dela.
func (s *Servidor) situacaoNewcon(w http.ResponseWriter, r *http.Request, _ *UsuarioSessao) {
	resp := map[string]any{
		"cofre_configurado": s.cfg.Cofre != nil,
		// "plataforma": o worker usa o que está no banco; "servidor": usa NEWCON_USER/NEWCON_PASS.
		"origem":        "servidor",
		"usuario":       nil,
		"atualizado_em": nil,
		"trocada_por":   nil,
		"problema":      nil,
	}
	cred, em, err := s.lerCredenciaisNewcon(r.Context())
	switch {
	case err != nil && em != nil:
		// Há senha gravada, mas a API não consegue lê-la: o worker vai cair no ambiente.
		resp["atualizado_em"] = em
		resp["problema"] = err.Error()
	case err != nil:
		erroInterno(w, r, err)
		return
	case cred != nil:
		resp["origem"] = "plataforma"
		resp["usuario"] = cred.Usuario
		resp["atualizado_em"] = em
		if cred.TrocadaPor != "" {
			resp["trocada_por"] = cred.TrocadaPor
		}
	}
	responderJSON(w, http.StatusOK, resp)
}

// salvarCredenciaisNewcon grava usuário e senha cifrados. Só admin: é a credencial com que a
// plataforma entra no Newcon e registra lance.
func (s *Servidor) salvarCredenciaisNewcon(w http.ResponseWriter, r *http.Request, u *UsuarioSessao) {
	var p pedidoCredenciaisNewcon
	if err := lerJSON(w, r, &p, 4<<10); err != nil {
		responderErro(w, http.StatusBadRequest, "informe o usuário e a senha do Newcon")
		return
	}
	// Espaço nas pontas é erro de copiar e colar, e no Newcon viraria "senha inválida" sem
	// explicação: some aqui, antes de gravar.
	usuario, senha := strings.TrimSpace(p.Usuario), strings.TrimSpace(p.Senha)
	switch {
	case s.cfg.Cofre == nil:
		responderErro(w, http.StatusServiceUnavailable, "CHAVE_CRIPTOGRAFIA não configurada: a API não guarda segredo sem o cofre")
		return
	case usuario == "" || senha == "":
		responderErro(w, http.StatusBadRequest, "informe o usuário e a senha do Newcon")
		return
	case !utf8.ValidString(usuario) || !utf8.ValidString(senha):
		responderErro(w, http.StatusBadRequest, "usuário ou senha com caracteres inválidos")
		return
	case utf8.RuneCountInString(usuario) > limiteUsuarioNewcon || utf8.RuneCountInString(senha) > limiteSenhaNewcon:
		responderErro(w, http.StatusBadRequest, "usuário ou senha longos demais")
		return
	}

	cred := credenciaisNewcon{Usuario: usuario, Senha: senha, TrocadaPor: u.Email}
	limpo, err := json.Marshal(cred)
	if err != nil {
		erroInterno(w, r, err)
		return
	}
	cifrado, err := s.cfg.Cofre.Cifrar(limpo, contextoCofreNewcon)
	if err != nil {
		erroInterno(w, r, err)
		return
	}
	if err := s.q.SalvarIntegracao(r.Context(), db.SalvarIntegracaoParams{
		Nome: IntegracaoNewcon, DadosCifrados: cifrado,
	}); err != nil {
		erroInterno(w, r, err)
		return
	}
	// A auditoria guarda quem trocou e o usuário do Newcon. A senha não entra aqui nem em log.
	s.auditar(r.Context(), r, &u.ID, "newcon_credenciais_atualizadas", "integracao", IntegracaoNewcon,
		map[string]any{"usuario": usuario})
	s.situacaoNewcon(w, r, u)
}

// credenciaisNewconWorker: rota interna (porta 8081, token de serviço). O worker pergunta a cada
// execução, logo antes do login. 204 quer dizer "nada gravado: use o ambiente".
func (s *Servidor) credenciaisNewconWorker(w http.ResponseWriter, r *http.Request) {
	cred, _, err := s.lerCredenciaisNewcon(r.Context())
	if err != nil {
		erroInterno(w, r, err)
		return
	}
	if cred == nil {
		w.WriteHeader(http.StatusNoContent)
		return
	}
	responderJSON(w, http.StatusOK, map[string]any{"usuario": cred.Usuario, "senha": cred.Senha})
}
