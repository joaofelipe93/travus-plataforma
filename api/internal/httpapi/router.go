// Package httpapi monta as rotas HTTP da API.
package httpapi

import (
	"context"
	"crypto/x509"
	"log/slog"
	"net/http"
	"runtime/debug"
	"sync"
	"sync/atomic"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/joaofelipe93/travus-plataforma/api/internal/assistente"
	"github.com/joaofelipe93/travus-plataforma/api/internal/atendimentowa"
	"github.com/joaofelipe93/travus-plataforma/api/internal/boletoswa"
	"github.com/joaofelipe93/travus-plataforma/api/internal/checkin"
	"github.com/joaofelipe93/travus-plataforma/api/internal/cripto"
	"github.com/joaofelipe93/travus-plataforma/api/internal/db"
	"github.com/joaofelipe93/travus-plataforma/api/internal/drive"
	"github.com/joaofelipe93/travus-plataforma/api/internal/funil"
)

// Pinger é o que o /health precisa do banco (o *pgxpool.Pool satisfaz).
type Pinger interface {
	Ping(ctx context.Context) error
}

type ConfigGoogle struct {
	ClientID     string
	ClientSecret string
	// Pasta inicial dos comprovantes: quem manda é a configuração do Canopus, que a tela
	// edita (GOOGLE_DRIVE_PASTA_ID vale enquanto ninguém escolheu outra).
	PastaDrive string
}

// Config do servidor HTTP.
type Config struct {
	// Origem pública do app (ex.: http://app.localhost): checagem de Origin e
	// redirecionamento para /login.
	AppOrigin string
	// Cookie com Secure e prefixo __Host-. Só desligue se o navegador recusar em dev.
	CookieSecure      bool
	SessaoInatividade time.Duration
	SessaoMaxima      time.Duration
	// Token de serviço exigido nas rotas internas (worker). Mínimo 32 caracteres.
	TokenWorker string
	// Screenshots têm dados pessoais: são apagados depois deste prazo. Padrão quando a
	// configuração do Canopus (configuracao_canopus) não pode ser lida.
	RetencaoScreenshots time.Duration
	// Lance real só com LANCE_REAL_HABILITADO=true. O worker tem a sua própria chave.
	LanceRealHabilitado bool
	// Envio dos boletos no WhatsApp dos clientes só com BOLETOS_ENVIO_HABILITADO=true. Com ela
	// desligada, a rodada monta as mensagens e não manda nada (ensaio).
	BoletosEnvioHabilitado bool
	// Prazo, contado do fim do dry-run, para aprová-lo como lance real. Padrão quando a
	// configuração do Canopus não pode ser lida.
	ValidadeDryRun time.Duration
	// Cifra segredos de integrações (token do Google). Sem cofre, não há envio ao Drive.
	Cofre  *cripto.Cofre
	Google ConfigGoogle
	// Alertas por e-mail e monitor externo (vigia.go).
	Vigia ConfigVigia
	// Notificador de check-in (tela WhatsApp). nil: as rotas respondem "indisponível".
	Checkin *checkin.Cliente
	// Serviço que manda os boletos no WhatsApp dos clientes (outro número). nil: "indisponível".
	BoletosWhatsapp *boletoswa.Cliente
	// Assistente da tela inicial (assistente.go).
	Assistente ConfigAssistente

	// Atendimento (atendimento_agente.go, issue #100). Cada bot escolhe o modelo dele, então
	// aqui vai uma fábrica em vez de um modelo pronto; nil (sem ANTHROPIC_API_KEY) deixa o
	// serviço indisponível.
	//
	// Não há chave de envio no servidor: **o botão do bot é o único interruptor** (decisão do
	// usuário em 29/10/2026). Para parar tudo de uma vez, o jeito é desligar os bots na tela ou
	// derrubar o container do WhatsApp.
	ModeloAtendimento func(nome string) assistente.Modelo
	// Serviço que conecta os WhatsApps dos bots (workers/atendimento-whatsapp). nil = as rotas
	// de Conexões respondem "indisponível" em vez de falhar.
	AtendimentoWhatsapp *atendimentowa.Cliente
	// Chave de integração do Funil de Vendas, o CRM da Smart (FUNIL_CHAVE no .env). Vazia: a
	// integração não liga, e a tela diz que falta a chave no servidor. É segredo: a API deles a
	// recebe na query string, então ela não entra em log nenhum (ver internal/funil).
	FunilChave string
	// Substitui o cliente do Funil nos testes: nenhum teste fala com o CRM.
	FunilCliente *funil.Cliente
	// Versão publicada (version.txt) e commit, mostrados no /health.
	Versao string
	Commit string
}

type Servidor struct {
	cfg   Config
	pool  *pgxpool.Pool
	q     *db.Queries
	ping  Pinger
	hub   *Hub
	agora func() time.Time

	// Fechado no desligamento: encerra os streams SSE abertos.
	encerrando     chan struct{}
	encerrarUmaVez sync.Once

	// Fila do Drive: acordada quando um lance ganha PDF. enviadorDrive substitui o
	// cliente do Google nos testes.
	acordarDrive chan struct{}
	// Fila do Funil de Vendas: acordada quando um lead nasce com a integração ligada.
	acordarFunil  chan struct{}
	enviadorDrive drive.Enviador
	driveMu       sync.Mutex
	driveCliente  drive.Enviador
	driveVersao   time.Time
	// Pasta do cliente em memória: muda na configuração, o cliente é remontado.
	drivePastaEmUso string
	avisouDrive     string

	// Vigia: início da API, último contato do worker (UnixNano) e alertas já avisados.
	inicio              time.Time
	ultimoContatoWorker atomic.Int64
	vigiaMu             sync.Mutex
	alertas             map[string]*alertaAtivo
	vigiaRaizes         *x509.CertPool
	// Notificador de check-in: desde quando está sem resposta ou com o WhatsApp fora (só a
	// goroutine do vigia mexe).
	checkinSemRespostaDesde time.Time
	whatsappForaDesde       time.Time
	// Atendimento: desde quando o serviço está sem resposta, e desde quando o número de cada
	// bot está fora (só a goroutine do vigia mexe).
	atendimentoSemRespostaDesde time.Time
	atendimentoBotForaDesde     map[string]time.Time

	// Assistente: uma pergunta por vez e limite por hora, por pessoa.
	limiteAssistente limitadorAssistente
}

func NovoServidor(cfg Config, pool *pgxpool.Pool) *Servidor {
	if cfg.ValidadeDryRun == 0 {
		cfg.ValidadeDryRun = 2 * time.Hour
	}
	if cfg.Vigia.Intervalo == 0 {
		cfg.Vigia.Intervalo = 5 * time.Minute
	}
	if cfg.Vigia.LimiteDisco == 0 {
		cfg.Vigia.LimiteDisco = 0.8
	}
	return &Servidor{
		cfg: cfg, pool: pool, q: db.New(pool), ping: pool, hub: NovoHub(pool), agora: time.Now,
		encerrando: make(chan struct{}), acordarDrive: make(chan struct{}, 1),
		acordarFunil: make(chan struct{}, 1),
		inicio:       time.Now(), alertas: map[string]*alertaAtivo{},
	}
}

// Encerrar fecha os streams SSE (use com http.Server.RegisterOnShutdown).
func (s *Servidor) Encerrar() {
	s.encerrarUmaVez.Do(func() { close(s.encerrando) })
}

// RodarTarefasDeFundo: escuta de eventos para o SSE, limpeza de screenshots vencidos,
// envio de comprovantes ao Google Drive, dry-run automático do Canopus, rodadas automáticas de
// boletos (dias 8 e 14) e vigia (alertas).
func (s *Servidor) RodarTarefasDeFundo(ctx context.Context) {
	go s.hub.Rodar(ctx)
	go s.rodarFilaDrive(ctx)
	go s.rodarFilaFunil(ctx)
	go s.rodarAgendador(ctx)
	go s.rodarAgendadorBoletos(ctx)
	go s.rodarVigia(ctx)
	go func() {
		t := time.NewTicker(time.Hour)
		defer t.Stop()
		for {
			if n, err := s.q.ApagarArquivosExpirados(ctx); err != nil {
				if ctx.Err() == nil {
					slog.Warn("falha ao apagar screenshots vencidos", "erro", err)
				}
			} else if n > 0 {
				slog.Info("screenshots vencidos apagados", "quantidade", n)
			}
			select {
			case <-ctx.Done():
				return
			case <-t.C:
			}
		}
	}()
}

// Rotas da API. No gateway, o navegador chega por app.<domínio>/api/... (o Traefik
// remove o /api) e ferramentas por api.<domínio>/... Tudo menos /health, /auth/login e
// /auth/verificar passa antes pelo ForwardAuth; mesmo assim a API valida a sessão de novo.
// As rotas do worker ficam em RotasInternas, em outra porta.
func (s *Servidor) Rotas() http.Handler {
	editores := []db.PerfilUsuario{db.PerfilUsuarioAdmin, db.PerfilUsuarioOperador}
	admins := []db.PerfilUsuario{db.PerfilUsuarioAdmin}
	mux := http.NewServeMux()

	mux.HandleFunc("GET /health", s.health)

	mux.HandleFunc("POST /auth/login", s.login)
	mux.HandleFunc("GET /auth/verificar", s.verificar)
	mux.Handle("GET /auth/sessao", s.autenticado(s.sessao))
	mux.Handle("POST /auth/logout", s.autenticado(s.logout))

	// Meu perfil: dados de contato e credenciais pessoais (perfil.go). Todo perfil mexe nos
	// próprios dados; o panorama de quem já cadastrou o quê é só do admin.
	mux.Handle("GET /perfil", s.autenticado(s.meuPerfil))
	mux.Handle("PATCH /perfil", s.autenticado(s.atualizarMeuPerfil))
	mux.Handle("PUT /perfil/credenciais/{credencial}", s.autenticado(s.gravarMinhaCredencial))
	mux.Handle("DELETE /perfil/credenciais/{credencial}", s.autenticado(s.apagarMinhaCredencial))
	mux.Handle("GET /credenciais", s.autenticado(exigirPerfil(s.panoramaCredenciais, admins...)))

	// Cadastro de clientes (crm.go): um só para a plataforma inteira, digitado, não mais
	// importado de planilha. O que separa um serviço do outro é a ativação por cliente.
	mux.Handle("GET /clientes", s.autenticado(s.listarClientes))
	mux.Handle("POST /clientes", s.autenticado(exigirPerfil(s.criarCliente, editores...)))
	mux.Handle("GET /clientes/{id}", s.autenticado(s.buscarCliente))
	mux.Handle("PATCH /clientes/{id}", s.autenticado(exigirPerfil(s.atualizarCliente, editores...)))
	mux.Handle("DELETE /clientes/{id}", s.autenticado(exigirPerfil(s.excluirCliente, editores...)))
	mux.Handle("PUT /clientes/{id}/servicos/{servico}", s.autenticado(exigirPerfil(s.definirServicoDoCliente, editores...)))
	mux.Handle("GET /servicos", s.autenticado(s.listarServicos))

	// Serviço de Atendimento (atendimento.go, issue #100): os bots de WhatsApp e o fluxo de cada
	// um. Todo perfil enxerga; admin e operador mexem. `envio_habilitado` — o que autoriza a
	// plataforma a falar com cliente de verdade — é **só admin**, como aprovar lance real.
	mux.Handle("GET /atendimento/modelos", s.autenticado(s.listarModelosAtendimento))
	mux.Handle("GET /atendimento/pontos-de-partida", s.autenticado(s.listarPontosDePartida))
	mux.Handle("GET /atendimento/bots", s.autenticado(s.listarBots))
	mux.Handle("POST /atendimento/bots", s.autenticado(exigirPerfil(s.criarBot, editores...)))
	mux.Handle("GET /atendimento/bots/{id}", s.autenticado(s.buscarBot))
	mux.Handle("PUT /atendimento/bots/{id}", s.autenticado(exigirPerfil(s.atualizarBot, editores...)))
	mux.Handle("DELETE /atendimento/bots/{id}", s.autenticado(exigirPerfil(s.excluirBot, editores...)))
	mux.Handle("PUT /atendimento/bots/{id}/perguntas", s.autenticado(exigirPerfil(s.definirPerguntasDoBot, editores...)))
	// Etapa D: Conexões do Atendimento. Só admin: quem vê o QR pareia um aparelho na conta do
	// WhatsApp daquele bot, e a mensagem de teste sai para um telefone de verdade.
	mux.Handle("GET /atendimento/whatsapp", s.autenticado(exigirPerfil(s.situacaoWhatsappAtendimento, admins...)))
	mux.Handle("POST /atendimento/bots/{id}/whatsapp/teste", s.autenticado(exigirPerfil(s.testarWhatsappAtendimento, admins...)))
	mux.Handle("POST /atendimento/bots/{id}/whatsapp/desconectar", s.autenticado(exigirPerfil(s.desconectarWhatsappAtendimento, admins...)))
	// Etapa C: as telas. O painel é contagem, todo perfil vê; a conversa traz telefone e o que a
	// pessoa escreveu, então fica com admin e operador (a mesma régua da tela de Reservas).
	mux.Handle("GET /atendimento/resumo", s.autenticado(s.resumoAtendimento))
	mux.Handle("GET /atendimento/conversas", s.autenticado(exigirPerfil(s.listarConversas, editores...)))
	mux.Handle("GET /atendimento/conversas/{id}", s.autenticado(exigirPerfil(s.buscarConversa, editores...)))
	// Assumir e devolver: quem atende a pessoa é quem pode ler a conversa (issue #128).
	mux.Handle("POST /atendimento/conversas/{id}/assumir", s.autenticado(exigirPerfil(s.assumirConversa, editores...)))
	mux.Handle("POST /atendimento/conversas/{id}/devolver", s.autenticado(exigirPerfil(s.devolverConversaAoBot, editores...)))
	// Funil de Vendas (issue #128): a configuração é conta de terceiros, então **só admin**; o
	// reenvio de um lead que falhou é de quem já mexe em lead.
	mux.Handle("GET /atendimento/integracao/funil", s.autenticado(exigirPerfil(s.integracaoFunil, "admin")))
	mux.Handle("PUT /atendimento/integracao/funil", s.autenticado(exigirPerfil(s.salvarIntegracaoFunil, "admin")))
	mux.Handle("POST /atendimento/leads/{id}/reenviar-funil", s.autenticado(exigirPerfil(s.reenviarLeadAoFunil, editores...)))
	// Etapa E: os leads. Dado pessoal de quem escreveu, e a promoção a cliente mexe no cadastro
	// de toda a plataforma: admin e operador, como no resto do cadastro.
	mux.Handle("GET /atendimento/leads", s.autenticado(exigirPerfil(s.listarLeads, editores...)))
	mux.Handle("GET /atendimento/leads/{id}", s.autenticado(exigirPerfil(s.buscarLeadNaTela, editores...)))
	mux.Handle("PATCH /atendimento/leads/{id}", s.autenticado(exigirPerfil(s.atualizarLead, editores...)))
	mux.Handle("POST /atendimento/leads/{id}/aproveitar", s.autenticado(exigirPerfil(s.aproveitarLead, editores...)))
	mux.Handle("POST /atendimento/leads/{id}/descartar", s.autenticado(exigirPerfil(s.descartarLead, editores...)))
	mux.Handle("GET /cotas", s.autenticado(s.listarCotas))
	mux.Handle("POST /cotas", s.autenticado(exigirPerfil(s.criarCota, editores...)))
	mux.Handle("GET /cotas/grupos", s.autenticado(s.listarGrupos))
	mux.Handle("PUT /cotas/{id}", s.autenticado(exigirPerfil(s.atualizarCota, editores...)))
	mux.Handle("PATCH /cotas/{id}", s.autenticado(exigirPerfil(s.definirCotaAtiva, editores...)))
	mux.Handle("DELETE /cotas/{id}", s.autenticado(exigirPerfil(s.excluirCota, editores...)))

	// Importações antigas: só consulta. Importar planilha saiu da plataforma com o CRM;
	// o histórico fica porque as cotas importadas apontam para ele.
	mux.Handle("GET /importacoes", s.autenticado(s.listarImportacoes))
	mux.Handle("GET /importacoes/{id}", s.autenticado(s.buscarImportacao))

	// Configuração do serviço Canopus (configuracao.go): dry-run automático, pasta do Drive e
	// prazos. Todo perfil vê; admin e operador editam.
	mux.Handle("GET /configuracao/canopus", s.autenticado(s.configuracaoCanopus))
	mux.Handle("PUT /configuracao/canopus", s.autenticado(exigirPerfil(s.atualizarConfiguracaoCanopus, editores...)))

	mux.Handle("GET /execucoes", s.autenticado(s.listarExecucoes))
	mux.Handle("POST /execucoes", s.autenticado(exigirPerfil(s.criarExecucao, editores...)))
	mux.Handle("GET /execucoes/{id}", s.autenticado(s.buscarExecucao))
	mux.Handle("POST /execucoes/{id}/cancelar", s.autenticado(exigirPerfil(s.cancelarExecucao, editores...)))
	mux.Handle("GET /execucoes/{id}/eventos", s.autenticado(s.eventosExecucao))
	mux.Handle("GET /arquivos/{id}", s.autenticado(s.baixarArquivo))

	// Etapa 3: lance real (só admin aprova) e reimpressão de comprovante.
	mux.Handle("GET /execucoes/{id}/revisao", s.autenticado(s.revisaoDryRun))
	mux.Handle("POST /execucoes/reais", s.autenticado(exigirPerfil(s.aprovarExecucaoReal, admins...)))
	mux.Handle("POST /execucoes/reimpressoes", s.autenticado(exigirPerfil(s.criarReimpressao, editores...)))
	mux.Handle("POST /lances/{id}/reenviar-drive", s.autenticado(exigirPerfil(s.reenviarAoDrive, editores...)))
	mux.Handle("GET /integracoes/google-drive", s.autenticado(exigirPerfil(s.situacaoGoogleDrive, admins...)))
	// Credenciais do Newcon (newcon.go): a senha expira, e trocá-la não pode depender de ssh.
	mux.Handle("GET /integracoes/newcon", s.autenticado(exigirPerfil(s.situacaoNewcon, admins...)))
	mux.Handle("PUT /integracoes/newcon", s.autenticado(exigirPerfil(s.salvarCredenciaisNewcon, admins...)))

	// Reservas recebidas pelo notificador (reservas.go): dados de hóspedes, sem o perfil leitura.
	mux.Handle("GET /reservas", s.autenticado(exigirPerfil(s.listarReservas, editores...)))

	// WhatsApp do notificador de check-in (whatsapp.go): o QR dá acesso à conta, só admin.
	mux.Handle("GET /integracoes/whatsapp", s.autenticado(exigirPerfil(s.situacaoWhatsapp, admins...)))
	mux.Handle("GET /integracoes/whatsapp/grupos", s.autenticado(exigirPerfil(s.gruposWhatsapp, admins...)))
	mux.Handle("PUT /integracoes/whatsapp/grupo", s.autenticado(exigirPerfil(s.definirGrupoWhatsapp, admins...)))
	mux.Handle("POST /integracoes/whatsapp/teste", s.autenticado(exigirPerfil(s.testeWhatsapp, admins...)))
	mux.Handle("POST /integracoes/whatsapp/desconectar", s.autenticado(exigirPerfil(s.desconectarWhatsapp, admins...)))

	// Serviço de boletos da Canopus (boletos.go): rodada de envio (busca os boletos do mês) e de
	// cobrança. Todo perfil acompanha; admin e operador criam e cancelam.
	// WhatsApp dos boletos (outro número): o QR dá acesso à conta, então só admin.
	mux.Handle("GET /integracoes/whatsapp-boletos", s.autenticado(exigirPerfil(s.situacaoWhatsappBoletos, admins...)))
	mux.Handle("POST /integracoes/whatsapp-boletos/teste", s.autenticado(exigirPerfil(s.testeWhatsappBoletos, admins...)))
	mux.Handle("POST /integracoes/whatsapp-boletos/desconectar", s.autenticado(exigirPerfil(s.desconectarWhatsappBoletos, admins...)))

	mux.Handle("GET /boletos/configuracao", s.autenticado(s.configuracaoBoletos))
	mux.Handle("PUT /boletos/configuracao", s.autenticado(exigirPerfil(s.atualizarConfiguracaoBoletos, editores...)))
	mux.Handle("GET /boletos/rodadas", s.autenticado(s.listarRodadas))
	mux.Handle("POST /boletos/rodadas", s.autenticado(exigirPerfil(s.criarRodada, editores...)))
	mux.Handle("GET /boletos/rodadas/{id}", s.autenticado(s.buscarRodada))
	mux.Handle("POST /boletos/rodadas/{id}/cancelar", s.autenticado(exigirPerfil(s.cancelarRodada, editores...)))

	// Assistente da tela inicial (assistente.go): todo perfil pergunta; as ferramentas dependem do perfil.
	mux.Handle("GET /assistente", s.autenticado(s.estadoAssistente))
	mux.Handle("POST /assistente/conversa", s.autenticado(s.conversarAssistente))

	return recuperar(mux)
}

type healthResponse struct {
	Status     string `json:"status"`
	Servico    string `json:"servico"`
	Banco      string `json:"banco"`
	ViaGateway bool   `json:"via_gateway"`
	Host       string `json:"host,omitempty"`
	Horario    string `json:"horario"`
	Versao     string `json:"versao"`
	Commit     string `json:"commit"`
}

// health responde se a API está de pé e se alcança o Postgres. "via_gateway" indica se a
// requisição passou pelo Traefik, que sempre preenche X-Forwarded-Host.
func (s *Servidor) health(w http.ResponseWriter, r *http.Request) {
	resp := healthResponse{
		Status:     "ok",
		Servico:    "api",
		Banco:      "ok",
		ViaGateway: r.Header.Get("X-Forwarded-Host") != "",
		Host:       r.Header.Get("X-Forwarded-Host"),
		Horario:    s.agora().UTC().Format(time.RFC3339),
		Versao:     valorOuPadrao(s.cfg.Versao, "dev"),
		Commit:     valorOuPadrao(s.cfg.Commit, "desconhecido"),
	}
	code := http.StatusOK

	ctx, cancel := context.WithTimeout(r.Context(), 2*time.Second)
	defer cancel()
	if err := s.ping.Ping(ctx); err != nil {
		// O detalhe do erro fica só no log: a rota é pública.
		slog.Warn("health: banco indisponível", "erro", err)
		resp.Status, resp.Banco = "degradado", "indisponivel"
		code = http.StatusServiceUnavailable
	}

	responderJSON(w, code, resp)
}

func recuperar(h http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		defer func() {
			if v := recover(); v != nil {
				if v == http.ErrAbortHandler {
					panic(v)
				}
				slog.Error("pânico no handler", "metodo", r.Method, "caminho", r.URL.Path, "valor", v, "pilha", string(debug.Stack()))
				responderErro(w, http.StatusInternalServerError, mensagemErroInterno)
			}
		}()
		h.ServeHTTP(w, r)
	})
}
