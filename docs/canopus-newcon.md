# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

A Node.js (CommonJS, Node ≥18) Playwright script that automates the **Credenciamento de Lance** flow in Newcon (Canopus Consórcios, an ASP.NET Web Forms app). For each row of a CSV (`grupo,cota,versao`) it logs in, filters the cota, selects "2º Fixo", and then either screenshots the screen (dry-run) or confirms the bid, downloads the Stimulsoft PDF report, and uploads it to Google Drive. Code comments, log messages, and user-facing errors are in Portuguese — keep it that way.

**`--confirm` registers real financial bids.** Never run `npm run real` / `--confirm` to test a change; use `--dry-run` (optionally with `--limit N`). No `npm run real` run should happen without the user asking for it explicitly.

## Commands

There is no build, lint, or test suite.

```bash
npm install && npm run install-browsers   # deps + Playwright Chromium
npm run dry-run                            # node src/index.js --dry-run
npm run real                               # node src/index.js --confirm  (REAL bids)
npm run auth                               # Google Drive OAuth only → writes token.json
node src/index.js --dry-run --limit 1      # smoke-test against the first CSV row
HEADFUL=true node src/index.js --dry-run --limit 1   # watch the browser
```

Docker (headless only; `./data` is mounted at `/app/data` and holds `cotasreal.csv`, `token.json`, and all outputs):

```bash
docker compose build
docker compose run --rm --service-ports newcon npm run auth   # --service-ports needed for OAuth callback on 43117
docker compose run --rm newcon npm run dry-run
```

The Dockerfile base image is pinned to `mcr.microsoft.com/playwright:v1.47.0-jammy`; if the `playwright` npm version is bumped, bump the image tag to match or the bundled browsers won't line up.

## Architecture

`src/index.js` orchestrates: load config → read CSV → (confirm mode only) init `DriveClient` → launch `NewconClient` → login once → loop cotas. Each cota is wrapped in its own try/catch, so one failure logs an error + `screenshots/error_*.png` and moves on. Exit codes: `0` all ok, `1` some cotas failed, `2` fatal (e.g. login/navigation failure).

- **`config.js` does its work at `require` time**: loads `.env`, parses CLI args with yargs (`.strict()`, `--dry-run` and `--confirm` are mutually exclusive and one is required), validates `NEWCON_URL/USER/PASS`, creates output dirs, and throws if the CSV doesn't exist or `DRIVE_FOLDER_ID` is missing in confirm mode. Relative paths are resolved against the project root, not the cwd.
- **`auth.js`** pushes `--dry-run` onto `process.argv` before requiring config to get past the mode check — so `npm run auth` still requires the Newcon env vars and an existing CSV.
- **`newcon.js` (`NewconClient`)** holds all page interaction. Selectors are hardcoded ASP.NET control IDs (`#ctl00_Conteudo_...`, TreeView node `#ctl00_Conteudo_ctl00_tvwMenut3`), and navigation is confirmed via `waitForURL` on `.aspx` page names (`frmMain`, `frmMainMenu`, `frmConCpCadCredenciamentoLance_Filtro`, `frmConCpCadCredenciamentoLance`, `frmConCmNewconReports`). A page-level `dialog` listener registered in `start()` auto-accepts **every** alert/confirm — this is how the two confirmation popups after "Confirmar" get through. This is intentional, including the "Consorciado já credenciado nesta assembleia… Deseja continuar?" confirm for a cota that already has bids in that assembly: the user wants the bid registered anyway, so don't add logic to dismiss or skip it. Always start from the login URL: the session's `applicationKey` is dynamic, so deep URLs from old sessions don't work. In the top menu, "Contemplação" is an `<a>` with no `href` (so `getByRole('link')` can't find it) and its submenu is hover-only; `_openPreContemplacao()` instead reads the `href` of the hidden "Pré-Contemplação" item (`frmMainMenu.aspx?ID_Modulo=CP&ID_SubGrupo=PC…`), caches the absolute URL, and `goto`s it. Both `goToCredenciamento()` and `backToFilter()` go through it, then click the TreeView node `#ctl00_Conteudo_ctl00_tvwMenut3` ("Credenciamento").

**The login page needs a `Referer` header.** Without one, the server resets the TCP connection
right after the TLS handshake and answers nothing at all — Playwright reports
`net::ERR_CONNECTION_RESET`, which reads like the site being down. Any `Referer` gets through (even
a made-up one), the User-Agent is irrelevant, and **both spellings of the URL work**. `newcon.js`
sends the Portal do Parceiro address (`REFERER_PADRAO`, overridable with `NEWCON_REFERER`) on the
login `goto`, and the page it is leaving on the Pré-Contemplação `goto`; a test fails if any
`page.goto` in `src/` is written without one.

Measured on 2026-11-16, from the office and from the production VM, with curl and with the
worker's own Chromium: no `Referer` → connection reset; with `Referer` → 200. Until then this file
said the `frmCorCCCnsLogin.aspx` casing was what got reset — that was this same rule showing
through, because the only link anyone ever followed to that spelling came from the portal (the
"NewCon" button there points at `…/www/frmCorCCCnsLogin.aspx`) and so carried the header.
That is why it took a production failure — two dry-runs refused on 2026-11-16 — to spot it.

**A senha do Newcon expira.** Quando isso acontece, o site aceita o POST do login e devolve um
alert `Usuário ou senha inválida.`; a página não sai da tela de login, e o `waitForURL` do
`login()` estoura os 30 s. Era assim que o log da execução ficava em 09/12/2026, quando a senha
expirou e o dry-run automático do dia 10 (39 cotas) falhou inteiro: só
`não foi possível entrar no Newcon: page.waitForURL: Timeout 30000ms exceeded.`, com o alert na
linha de cima e nenhuma pista de que o problema era a senha. Hoje o worker lê esse alert
(`senhaInvalida` em `avisos-newcon.js`) e a execução falha dizendo
`o Newcon não aceitou a senha (inválida ou expirada): troque a senha no site da Canopus e guarde
a nova em Lances → Conexões`. Quem troca a senha é uma pessoa, no site da
Canopus (a tela de troca deles não está mapeada aqui, e a plataforma não chuta nela): a senha
nova se guarda na plataforma em **Lances → Conexões**, e vale no login da execução seguinte.
- **Known per-cota failures** throw `NewconCotaError` (exported from `newcon.js`), whose message is written for the user:
  - `searchCota()` waits for the main-frame navigation after "Localizar" and checks where it landed. It continues on `frmConCpCadCredenciamentoLance.aspx`. It throws when Newcon opens `frmConCpCnsHistoricoOfertaLance.aspx` (history only, no credenciamento available; the message includes the last assembly with a bid). It also throws when the page stays on the `_Filtro` page (e.g. a nonexistent versão). In that case it includes Newcon's red validation text, such as "Consorciado inválido.", read by `_redMessage()`: there is no known element id, so it takes the visible red leaf text.
  - `selectSegundoFixo()` throws when `#ctl00_Conteudo_rgLance_2` is disabled (e.g. group 6620 has no "2º Lance Fixo") and lists the enabled modalities.
  - Each of these fails in about a second, instead of hitting the 30 s Playwright timeout.
  - `index.js` logs them without a stack.
  - The final summary lists every failed cota with its reason. `result.confirmAttempted` is set right before `confirmAndWaitReport()`, so a failure after that point is flagged as "the bid may have been registered", not "not registered".
- **PDF download**: the report page (`CONCM/frmConCmNewconReports.aspx`) uses the classic ASP.NET Stimulsoft WebViewer, whose toolbar is in the **main page**, not in the `webScrollFrame_…StiWebRelatorio` iframe. `downloadReportPdf()` selects "Adobe PDF File..." in `select[id$="StiWebRelatorio_SaveTypeList"]` and clicks `input[id$="StiWebRelatorio_Save"]`. The server answers with a `Content-Disposition: attachment` `Report.pdf` (no settings dialog), which is caught as a Playwright `download` and checked for a `%PDF-` header. If any of that fails, it falls back to `page.pdf()`: the whole page with the Newcon menu, and it only works headless.
- **Testing the report/PDF step without placing a bid**: on the credenciamento screen (after `searchCota`, without selecting a lance type), `#ctl00_Conteudo_btnHistorico` opens a grid (`table[id*="grdHistLances"]`) of past offers. Each row's `input[id$="srcPrint"]` reprints that protocol's receipt on the same `frmConCmNewconReports.aspx` viewer. Use that to exercise `downloadReportPdf()` instead of running `--confirm`.
- **`drive.js` (`DriveClient`)** uses a Desktop-app OAuth client (scope `drive.file`) whose keys come from `GOOGLE_CLIENT_ID` + `GOOGLE_CLIENT_SECRET` in `.env`, falling back to `credentials.json` only when both are empty. With no `token.json`, it spins up a local HTTP server (random port, or `DRIVE_OAUTH_PORT`/`BIND_HOST` in Docker), prints the auth URL, and saves the token; refreshed tokens are merged back into `token.json`.
- **`csv.js`**: the default input is `cotasreal.csv`, the client spreadsheet (`ADMINISTRADORA,…,NOME,GRUPO,COTA,TIPO DE CONSÓRCIO,ACESSO A COTA ,TELEFONE,E-MAIL`). Headers are normalized (accents stripped, trimmed, lowercased), and only `grupo`, `cota`, `nome` and the optional `versao` are used, so the legacy `grupo,cota,versao` format still parses. It auto-detects `;` vs `,`, strips non-digits, and zero-pads grupo/cota/versao to 6/4/2 digits. versao defaults to `00`: the spreadsheet has no versão column, and `00` is the value confirmed to work in Newcon.
- **PDF file names** come from `reportFileName()` in `newcon.js`: `NOME DO CLIENTE - 006650-0924-00 - AAAA-MM-DD.pdf`, using the local date. Grupo/cota stay in the name because one client can have several cotas. Without a `nome` it falls back to `credenciamento_<tag>_<date>.pdf`. Drive uploads reuse the local basename.
- **`logger.js`** writes one JSONL file per run to `logs/run-<timestamp>.jsonl` and mirrors a compact line to stdout.

## Descoberto na plataforma (dry-run de 2026-09-15, só leitura)

Usado por `workers/canopus/src/leitura-credenciamento.js`. Nada disso preenche campo, marca modalidade ou confirma.

- **Tela de credenciamento** (depois de `searchCota`):
  - `#ctl00_Conteudo_edtDT_Assembleia`: data da assembleia (ex.: `15/09/2026`). É um `<input>` **editável**: só ler o valor, nunca preencher.
  - `#ctl00_Conteudo_lblNO_Assembleia`: número da assembleia (ex.: `027`).
  - `#ctl00_Conteudo_lblVA_Lance_Fixo_2`: percentual do 2º Lance Fixo (ex.: `30.0000`). Vizinhos: `lblVA_Lance_Fixo`, `lblVA_Lance_Minimo`, `lblVA_Lance_Maximo`, `lblVA_Lance_Limitado`.
  - `#ctl00_Conteudo_lblNM_Ocorrencia`: texto vermelho "Último lance ofertado em: 13/09/2026 às 19:52:31, através da(o) Web". **Não diz de qual assembleia** é o lance.
  - Radios da modalidade: `rgLance_0` (LL, Livre), `rgLance_1` (LF, Fixo), `rgLance_2` (LS, 2º Fixo), `rgLance_3` (LM, Limitado), `rgLance_4` (LI, Fidelidade; desabilitado na 6650/0236).
    **A plataforma marca o radio da modalidade cadastrada na cota** (`workers/canopus/src/modalidade.js`,
    decisão do usuário em 15/10/2026): `fixo` → `rgLance_1`, `segundo_fixo` → `rgLance_2`. Livre, Limitado e
    Fidelidade não são dados pela plataforma (erro conhecido): não se sabe que valor o Newcon espera nelas.
    O percentual de cada modalidade tem rótulo próprio — ver `lblVA_Lance_Fixo` e `lblVA_Lance_Fixo_2`.
- **Histórico** (`#ctl00_Conteudo_btnHistorico`, submit): abre um **painel na mesma página** (a URL continua `frmConCpCadCredenciamentoLance.aspx`), fechado por `#ctl00_Conteudo_lbkFechaHistorico`. Grade `#ctl00_Conteudo_ucHistoricoOfertaLance_grdHistLances`, colunas: Protocolo, Assembleia, Credenciamento (data e hora), Modalidade ("2º Lance Fixo"), Acesso, Tipo Oferta, Usuário (login do Newcon: não guardar), Vl. Lance, % Lance, Pc. Lance, % Embutido, Vl Embutido, Lance Automático, Vl. FGTS, Tipo Redução, Construtora, Troca de Chaves, Sequência, 2ª Via. É pela coluna **Assembleia** que se sabe se a cota já tem lance na assembleia atual (a 6650/0236 tinha 2 em 15/09/2026).
- **Grupo 6620** (6620/1372): a tela abre, a assembleia é lida (nº 010) e o "2º Fixo" vem desabilitado; modalidades habilitadas: Livre, Fixo, Limitado. Cota desse grupo cadastrada como `fixo` passa a ser atendida (a plataforma marca Fixo); cadastrada como `segundo_fixo` continua dando erro conhecido.
- **6650/2068**: "Localizar" leva ao Histórico das Ofertas (sem credenciamento; último lance na assembleia de 16/06/2026).

## Descoberto na Etapa 3 (2026-09-15, sem confirmar lance)

Usado por `workers/canopus/src/avisos-newcon.js`, `reimpressao.js` e `lance-real.js`.

- **Prazo de oferta encerrado**: na hora de "Localizar", o Newcon pode mostrar um `alert` e **ficar na página do filtro**:
  `Oferta de Lance só poderá ser realizada até 02:30 hora(s) antes da assembleia.\nTérmino da oferta de lance: 15/09/2026 à(s) 14:00 hora(s).`
  A plataforma trata como **erro conhecido** da cota (`prazoEncerrado`), com o término na mensagem. Acontece no dry-run, na reimpressão e no lance real (antes de qualquer clique em Confirmar).
- **Reimpressão pelo Histórico** (validada na 6650/2068, protocolo 1788714): o painel do Histórico abre na mesma página (grade `grdHistLances`); o `input[id$="srcPrint"]` da linha do protocolo **navega na mesma aba** para `CONCM/frmConCmNewconReports.aspx`, e o PDF sai por `downloadReportPdf()` como no lance real. Cota sem credenciamento (como a 6650/2068) já cai na página do Histórico das Ofertas, com a mesma grade. Não registra lance.
- **Protocolo depois de Confirmar** (texto do `alert` nos logs das execuções reais do script legado em 13/09/2026, com espaço no fim; a plataforma nunca clicou em Confirmar):
  `Anote os números dos protocolos: 2º Lance Fixo (Automático): 1889071 `
  `extrairProtocolo` pega o número; sem ele, a cota vira `erro_apos_confirmar` para conferência manual.
- **Avisos que só aparecem depois de Confirmar**: "Consorciado já credenciado nesta assembleia… Deseja continuar?" (`jaCredenciado`) e "Cota com Parcelas em Atraso. Deseja prosseguir?" (`parcelasEmAtraso`). Decisão do usuário: aceitar e marcar o lance (`parcelas_em_atraso`). Lance já existente na assembleia é barrado **antes**, pelo Histórico, salvo "registrar mesmo assim" na revisão.

Secrets and runtime files (`.env`, `credentials.json`, `token.json`, `client_secret_*.json`, `cotasreal.csv` (client names, phones and e-mails), and the contents of `downloads/`, `screenshots/`, `logs/`) are in `.gitignore`; see `.env.example` for all config variables. The Docker `data/` folder holds the same secrets but is only in `.dockerignore`, not `.gitignore`.
