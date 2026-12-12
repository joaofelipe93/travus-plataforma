package httpapi

// Testes das credenciais do Newcon guardadas na plataforma (issue #158). Precisam de Postgres
// (TEST_DATABASE_URL). A senha usada aqui é fictícia: senha de verdade não entra em teste.

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/joaofelipe93/travus-plataforma/api/internal/db"
)

const senhaNewconFicticia = "senha-ficticia-1234"

type situacaoNewconJSON struct {
	CofreConfigurado bool       `json:"cofre_configurado"`
	Origem           string     `json:"origem"`
	Usuario          *string    `json:"usuario"`
	AtualizadoEm     *time.Time `json:"atualizado_em"`
	TrocadaPor       *string    `json:"trocada_por"`
	Problema         *string    `json:"problema"`
}

type credenciaisNewconJSON struct {
	Usuario string `json:"usuario"`
	Senha   string `json:"senha"`
}

func getInterno(t *testing.T, h http.Handler, caminho, token string) *httptest.ResponseRecorder {
	t.Helper()
	r := httptest.NewRequest(http.MethodGet, caminho, nil)
	if token != "" {
		r.Header.Set("Authorization", "Bearer "+token)
	}
	r.Header.Set("X-Worker", "canopus-teste")
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, r)
	return rec
}

func TestNewconCredenciaisTrocadasPelaTela(t *testing.T) {
	s := servidorComCofre(t)
	h := s.Rotas()
	interno := s.RotasInternas()
	criarUsuario(t, s, "admin@exemplo.com", db.PerfilUsuarioAdmin)
	criarUsuario(t, s, "operador@exemplo.com", db.PerfilUsuarioOperador)
	admin, rec := entrar(t, h, "admin@exemplo.com", senhaTeste)
	esperarStatus(t, rec, http.StatusOK, "login do admin")
	operador, rec := entrar(t, h, "operador@exemplo.com", senhaTeste)
	esperarStatus(t, rec, http.StatusOK, "login do operador")

	// A credencial com que a plataforma entra no Newcon e registra lance é só de admin.
	esperarStatus(t, operador.req(http.MethodGet, "/integracoes/newcon", nil, nil),
		http.StatusForbidden, "operador vendo as credenciais")
	esperarStatus(t, operador.enviarJSON(http.MethodPut, "/integracoes/newcon",
		map[string]string{"usuario": "99999", "senha": senhaNewconFicticia}),
		http.StatusForbidden, "operador trocando a senha")
	esperarStatus(t, (&navegador{t: t, h: h}).req(http.MethodGet, "/integracoes/newcon", nil, nil),
		http.StatusUnauthorized, "sem sessão")

	// Nada gravado: a tela diz "servidor" e o worker recebe 204 (segue com o ambiente).
	rec = admin.req(http.MethodGet, "/integracoes/newcon", nil, nil)
	esperarStatus(t, rec, http.StatusOK, "situação inicial")
	inicial := decodificar[situacaoNewconJSON](t, rec)
	if inicial.Origem != "servidor" || inicial.Usuario != nil || inicial.AtualizadoEm != nil {
		t.Errorf("situação inicial: %+v", inicial)
	}
	if !inicial.CofreConfigurado {
		t.Error("cofre_configurado devia ser true neste teste")
	}
	esperarStatus(t, getInterno(t, interno, "/internal/newcon/credenciais", tokenWorkerTeste),
		http.StatusNoContent, "worker sem nada gravado")

	// Grava. Espaço nas pontas é erro de copiar e colar e não vai para o Newcon.
	rec = admin.enviarJSON(http.MethodPut, "/integracoes/newcon",
		map[string]string{"usuario": "  99999 ", "senha": " " + senhaNewconFicticia + " "})
	esperarStatus(t, rec, http.StatusOK, "gravar as credenciais")
	if strings.Contains(rec.Body.String(), senhaNewconFicticia) {
		t.Error("a senha voltou para o navegador")
	}
	gravada := decodificar[situacaoNewconJSON](t, rec)
	if gravada.Origem != "plataforma" || valorOuVazio(gravada.Usuario) != "99999" {
		t.Errorf("depois de gravar: %+v", gravada)
	}
	if valorOuVazio(gravada.TrocadaPor) != "admin@exemplo.com" || gravada.AtualizadoEm == nil {
		t.Errorf("quem trocou e quando: %+v", gravada)
	}

	// O worker recebe a senha nova pela porta interna, sem reiniciar nada.
	rec = getInterno(t, interno, "/internal/newcon/credenciais", tokenWorkerTeste)
	esperarStatus(t, rec, http.StatusOK, "worker lendo as credenciais")
	doWorker := decodificar[credenciaisNewconJSON](t, rec)
	if doWorker.Usuario != "99999" || doWorker.Senha != senhaNewconFicticia {
		t.Errorf("o worker recebeu %q com senha de %d caracteres", doWorker.Usuario, len(doWorker.Senha))
	}
	esperarStatus(t, getInterno(t, interno, "/internal/newcon/credenciais", ""),
		http.StatusUnauthorized, "rota interna sem token de serviço")

	// A auditoria registra quem trocou, sem a senha.
	if n := contarAuditoria(t, s, "newcon_credenciais_atualizadas"); n != 1 {
		t.Errorf("auditoria: %d registros, quer 1", n)
	}
	var detalhes []byte
	if err := s.pool.QueryRow(context.Background(),
		"SELECT detalhes FROM auditoria WHERE acao = 'newcon_credenciais_atualizadas' ORDER BY id DESC LIMIT 1",
	).Scan(&detalhes); err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(detalhes), senhaNewconFicticia) {
		t.Error("a senha entrou na auditoria")
	}
	if !strings.Contains(string(detalhes), "99999") {
		t.Errorf("a auditoria devia guardar o usuário: %s", detalhes)
	}

	// Recusas. Nenhuma delas apaga o que já estava gravado.
	for _, caso := range []struct {
		nome  string
		corpo map[string]string
	}{
		{"senha em branco", map[string]string{"usuario": "99999", "senha": "   "}},
		{"usuário em branco", map[string]string{"usuario": "", "senha": senhaNewconFicticia}},
		{"senha longa demais", map[string]string{"usuario": "99999", "senha": strings.Repeat("x", 201)}},
		{"usuário longo demais", map[string]string{"usuario": strings.Repeat("u", 101), "senha": senhaNewconFicticia}},
	} {
		esperarStatus(t, admin.enviarJSON(http.MethodPut, "/integracoes/newcon", caso.corpo),
			http.StatusBadRequest, caso.nome)
	}
	rec = getInterno(t, interno, "/internal/newcon/credenciais", tokenWorkerTeste)
	esperarStatus(t, rec, http.StatusOK, "credenciais depois das recusas")
	if decodificar[credenciaisNewconJSON](t, rec).Senha != senhaNewconFicticia {
		t.Error("um PUT recusado mexeu na senha gravada")
	}

	// Trocar de novo substitui (não existe histórico de senha: só a que vale).
	esperarStatus(t, admin.enviarJSON(http.MethodPut, "/integracoes/newcon",
		map[string]string{"usuario": "99999", "senha": senhaNewconFicticia + "-nova"}),
		http.StatusOK, "trocar outra vez")
	rec = getInterno(t, interno, "/internal/newcon/credenciais", tokenWorkerTeste)
	if decodificar[credenciaisNewconJSON](t, rec).Senha != senhaNewconFicticia+"-nova" {
		t.Error("a segunda troca não valeu")
	}
}

// Sem CHAVE_CRIPTOGRAFIA a API não guarda segredo: recusa com 503 e a tela explica.
func TestNewconSemCofre(t *testing.T) {
	s := novoServidorTeste(t)
	h := s.Rotas()
	criarUsuario(t, s, "admin@exemplo.com", db.PerfilUsuarioAdmin)
	admin, rec := entrar(t, h, "admin@exemplo.com", senhaTeste)
	esperarStatus(t, rec, http.StatusOK, "login")

	esperarStatus(t, admin.enviarJSON(http.MethodPut, "/integracoes/newcon",
		map[string]string{"usuario": "99999", "senha": senhaNewconFicticia}),
		http.StatusServiceUnavailable, "gravar sem cofre")

	rec = admin.req(http.MethodGet, "/integracoes/newcon", nil, nil)
	esperarStatus(t, rec, http.StatusOK, "situação sem cofre")
	situacao := decodificar[situacaoNewconJSON](t, rec)
	if situacao.CofreConfigurado || situacao.Origem != "servidor" {
		t.Errorf("sem cofre: %+v", situacao)
	}
}
