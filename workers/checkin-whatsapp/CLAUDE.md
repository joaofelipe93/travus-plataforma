# CLAUDE.md: notificador de check-in (WhatsApp)

Serviço da Travus Plataforma: recebe o webhook de reserva/cancelamento do PMS e publica no **grupo do WhatsApp** os **resumos diários** das reservas (issue #17) — de hoje, de amanhã e dos **próximos 7 dias** —, com mensagem avulsa para o que chega tarde demais para o resumo e para **alteração de reserva**. Veio de `~/Documentos/airbnb` (que rodava com PM2 na VM `appairbnb`); aqui roda em container. Leia também o `CLAUDE.md` da raiz.

O projeto é escrito em português — comentários, logs, mensagens de commit e documentação. Mantenha esse padrão.

## Na plataforma

- Container `checkin-whatsapp` (`Dockerfile`: Node 24). `HOST=0.0.0.0` dentro do container: a porta não é publicada, só o Traefik e a rede do compose a alcançam.
- **Banco: o Postgres da plataforma, schema `checkin`** (`checkin.eventos`, `checkin.mensagens`, `checkin.configuracao`, `checkin.reservas`, `checkin.resumos`), criado pelas migrações `api/migrations/00006`, `00007` e `00010`. Mudança de tabela é migração nova na API (goose), nunca DDL no serviço. O serviço conecta com o papel `checkin` (`DATABASE_URL`), que só tem SELECT/INSERT/UPDATE nesse schema e não enxerga o resto da plataforma; o login é ligado pelo `api migrate up` com `CHECKIN_DB_SENHA`. As consultas usam sempre o nome qualificado (`checkin.mensagens`).
- Sessão do WhatsApp em `/dados` (volume): `auth_info/` (**credenciais do número pareado**). Fica fora do banco de propósito: não é dado de consulta. Nunca na imagem nem no git.
- **Envio que sai mas não é registrado** (Postgres caiu entre o `sendText` e o UPDATE): o id fica em memória (`enviadasSemRegistro`) e é registrado antes de qualquer outro envio. Não troque isso por "tenta de novo no próximo ciclo": a mensagem sairia duas vezes no grupo.
- **Um processo só.** Duas conexões na mesma sessão do Baileys derrubam uma à outra, e cada processo tem o próprio laço da fila (mensagem duplicada no grupo). Não rode este serviço localmente com a sessão da produção.
- Os testes (`npm test`, também no `make test` da raiz) usam só dados fictícios: o repositório é público.

## Comandos

```bash
npm run dev             # tsx watch, recarrega a cada alteração
npm run typecheck       # tsc --noEmit — rode antes de considerar qualquer mudança pronta
npm test                # suíte completa (node:test + tsx)
npm run test:watch      # re-roda ao salvar
npm run typecheck:tests # checa tipos incluindo tests/
npm run build           # gera dist/
npm start               # roda dist/ (produção)
```

Antes de considerar qualquer mudança pronta: `npm run typecheck` **e** `npm test`. Não há linter.

Os testes usam o runner nativo do Node — sem framework. Cada arquivo roda em processo próprio, **um de cada vez** (`--test-concurrency=1`: dividem as tabelas do Postgres de teste, `travus_teste`, com as migrações aplicadas pelos testes da API). Rode pelo `make test` da raiz (container `checkin-teste`); fora dele, sem `TEST_DATABASE_URL`, só os testes que não tocam no banco passam. `tests/helpers/setup.ts` **precisa ser o primeiro import**: `config/env.ts` valida o ambiente (e faz `process.exit(1)` se faltar variável) e `db/index.ts` cria o pool já no momento do import. O laço da fila expõe `aguardarCiclo()` para os testes (e o encerramento) esperarem o ciclo em andamento. O teste do worker troca `whatsapp/client.ts` e `whatsapp/sender.ts` por dublês via `mock.module` — daí a flag `--experimental-test-module-mocks` no script. Nenhum teste abre socket nem fala com o WhatsApp.

**A suíte só roda no Node 24.** No 22 o `mock.module` não expõe os named exports do dublê para quem importa estaticamente, e `src/whatsapp/outbox.ts` importa `getStatus`/`isConnected` de `./client.js` assim — o arquivo do worker nem carrega. Isso é limitação do dublê, não da aplicação: no 22 o typecheck e o build passam e quase todos os testes rodam, e por isso `engines` continua em `>=22`. Se for preciso rodar a suíte no 22, o caminho é trocar `mock.module` por injeção de dependência em `startOutboxWorker` — não mexer no especificador do mock, que já foi testado e não resolve.

Dois tokens (header `x-webhook-token` ou `Authorization: Bearer`), de propósito separados: o **`WEBHOOK_SECRET`** é o que o provedor do webhook conhece e só abre o webhook; o **`ADMIN_TOKEN`** (`CHECKIN_ADMIN_TOKEN` no `deploy/.env`) é só da API da plataforma e abre as rotas de administração. Quem tem o token do webhook não lê o QR nem os payloads.

| Método | Rota | Token | Descrição |
|---|---|---|---|
| `POST` | `/webhooks/nova-reserva` | webhook | Recebe o webhook (qualquer JSON). Responde `scheduled` (guardada para o resumo), `queued` (mensagem avulsa), `updated` (alteração de reserva avisada), `checkin` (check-in efetuado), `ignored` (não é reserva: sem id e sem data), `duplicate` ou `stored_no_target`. **Única rota no gateway.** |
| `GET` | `/health` | — | Estado do serviço, da conexão e da fila. |
| `GET` | `/whatsapp/status` | admin | Conexão, número pareado, **string do QR**, grupo de destino e fila. |
| `GET` | `/whatsapp/groups` | admin | Grupos do número pareado e JIDs. |
| `PUT` | `/whatsapp/grupo` | admin | Escolhe o grupo de destino (`{"jid"}`; só grupo de que o número participa). Grava em `checkin.configuracao`. |
| `POST` | `/whatsapp/test` | admin | Mensagem de teste **no grupo real**. |
| `POST` | `/whatsapp/desconectar` | admin | Desvincula o aparelho, apaga a sessão e gera QR novo (`reiniciarSessao`). A fila espera. |
| `GET` | `/events?limit=20` | admin | Payloads recebidos (dados de hóspedes). |

O grupo de destino é o escolhido na tela (`checkin.configuracao`) ou, enquanto ninguém escolheu, `WHATSAPP_GROUP_JID`. É lido a cada webhook: trocar o grupo não pede reinício.

## Arquitetura

```
webhook → grava em `checkin.eventos` → atualiza `checkin.reservas` → responde 200
                                          ├ (check-in efetuado) → "🛎️ Check-in realizado" em `checkin.mensagens`
                                          ├ (mudou data/chalé/nº de hóspedes) → "🔄 Alteração de Reserva"
                                          ├ (chegou tarde / falta id ou data) → avulsa em `checkin.mensagens`
                                          └ (sem id E sem data: não é reserva) → só o evento, nada no grupo
agendador (1 min) → 08h "para Hoje" e "Próximas Reservas (7 dias)", 17h "para Amanhã"
                      → `checkin.resumos` + `checkin.mensagens`
laço da fila → Baileys → grupo
```

O ponto central é que **a resposta HTTP e o envio do WhatsApp são desacoplados**. O socket do Baileys pode estar reconectando quando o webhook chega, e o provedor não pode esperar por isso. O handler em `src/routes/webhook.ts` nunca chama o WhatsApp; ele só enfileira. Quem entrega é o worker de `src/whatsapp/outbox.ts`, num `setInterval` que **pula o ciclo inteiro quando `isConnected()` é falso** — assim uma desconexão não consome tentativas de retry.

Consequência para quem for mexer: não adicione envio síncrono no caminho do webhook, mesmo que pareça mais simples.

### Resumo diário (issue #17)

O grupo recebia uma mensagem por webhook, e isso poluía a conversa. Agora recebe **três resumos por dia** (`domain/template.ts`, textos fixados por teste):

| Hora | Título | O que lista |
|---|---|---|
| **08h** (`RESUMO_HORA_HOJE`) | "✅ *Reservas Confirmadas para Hoje* · 2 chegadas" | os check-ins de hoje (`formatResumo`) |
| **08h** (`RESUMO_HORA_FUTURAS`) | "📆 *Próximas Reservas — 7 dias* · 5 chegadas" | de **depois de amanhã** até `RESUMO_DIAS_FUTURAS` dias à frente, agrupado por dia (`formatResumoFuturas`) |
| **17h** (`RESUMO_HORA_AMANHA`) | "✅ *Reservas Confirmadas para Amanhã* · 2 chegadas" | os check-ins de amanhã (`formatResumo`) |

Fuso em `RESUMO_FUSO` (`America/Sao_Paulo`).

**O resumo operacional e o de planejamento têm formatos diferentes** (decisão do usuário,
07/12/2026: "melhorar a visibilidade das informações destacando cada informação… as reservas que
são para 7 dias não precisa ser igual as de hoje, porque fica muita coisa no grupo"). Até aqui os
três usavam o mesmo bloco de **seis linhas por reserva** — uma por campo —, e cinco reservas
viravam uma parede de texto.

- **Hoje e amanhã** (`linhasReserva`, também usada na avulsa e na alteração): **três linhas**, que
  agrupam o que se lê junto — `🏠 *imóvel*` / `📅 entrada → saída · 👥 n hóspedes` /
  `👤 *hóspede* · ☎️ telefone · 🌐 canal`. **Nada foi omitido**: são os resumos operacionais.
- **Futuras** (`linhaDaFutura`): **uma linha por reserva** — `🏠 *imóvel* · hóspede · 👥 n` —, com
  as do mesmo dia coladas sob o cabeçalho do dia. Estadia, canal e telefone ficam de fora: ali
  o que se quer é planejar, e esses campos importam no dia (e estão na tela de Reservas).
- **Negrito é o único destaque que o WhatsApp dá** (não há cor), e por isso fica reservado ao
  imóvel e ao nome do hóspede. Na linha das futuras o nome vai sem negrito: destacar tudo não
  destaca nada, e quem lê procura o imóvel primeiro.
- **As datas dos resumos vão sem o ano** (`07/12 → 09/12`): é sempre hoje, amanhã ou dentro da
  janela. A **avulsa** e o "o que mudou" da **alteração** mantêm `dd/mm/aaaa`, porque podem
  apontar para qualquer mês, inclusive do ano seguinte.
- O título leva a **contagem** (`· 2 chegadas`, no singular quando é uma). Sem reserva o título sai
  sem contagem — e aí quem chama não envia nada.

O resumo das futuras é de 30/11/2026 (decisão do usuário: "as reservas futuras serem diárias, e não ser somente no dia anterior e no dia da reserva"). **Hoje e amanhã ficam fora da janela dele de propósito** — eles já têm resumo próprio, e repetir mandaria a mesma reserva duas vezes no mesmo dia; é por isso que `RESUMO_DIAS_FUTURAS` tem mínimo 2.

**Cuidado com a coluna `data` de `checkin.resumos`**: em `hoje` e `amanha` ela é o dia de check-in que a mensagem lista; em `futuras` é o **dia em que o resumo saiu** (é o que faz o `UNIQUE (tipo, data)` valer como "um por dia"). Por isso `resumoJaMontado` filtra `tipo IN ('hoje','amanha')` — sem o filtro, o resumo de futuras de hoje faria toda reserva com check-in hoje parecer atrasada e virar avulsa.

- **`checkin.reservas`**: a situação atual de cada reserva (uma linha por id do PMS, `domain/reserva-id.ts`). O webhook atualiza; o cancelamento muda o status e a reserva sai do resumo. Evento mais antigo que o último aplicado não sobrescreve.
- **`checkin.resumos`**: um registro por `(tipo, data)`, **também sem reserva** (aí sem mensagem). É o que impede o resumo de sair duas vezes e o que o webhook consulta para saber se chegou tarde.
- **Mensagem avulsa** (`resumos/evento.ts`, `tratarEvento`), só quando o resumo não resolve:
  - **alteração de uma reserva que o grupo já conhece** (ver a seção própria abaixo): "🔄 Alteração de Reserva", na hora, independente de resumo;
  - reserva cujo dia de check-in **já teve resumo** (feita depois das 17h para amanhã, ou no próprio dia): "Nova Reserva Realizada", como antes;
  - cancelamento de reserva confirmada que **já saiu** num resumo ou avulsa: "Cancelamento de Reserva";
  - payload a que falta **uma** das duas coisas — id sem data de check-in legível (`domain/datas.ts`:
    `dd/mm/aaaa` ou ISO), ou data sem id — ou em formato desconhecido: vai avulsa, como antes.
- **Check-in efetuado** (`checkin`): o PMS avisa na mesma rota quando o hóspede chega (automação do usuário,
  30/09/2026). `isCheckinRealizado` (`domain/checkin.ts`) reconhece pelo nome do evento (`event`, `event_type`,
  `trigger`…, casando `check_in`/`checkin` e descartando `check-out`), por um status de hospedado
  (`checked_in`, `in_house`, `hospedado`…) ou pela hora do check-in (`checked_in_at`, `checkin_at`…);
  **cancelamento tem precedência**. Vira mensagem própria, com título `🛎️ *Check-in realizado*`.
  Dois cuidados que não são óbvios:
  - **a chave de deduplicação leva `:checkin`**. O evento vem com o MESMO id da reserva; se o payload repetir
    `status: confirmed`, sem esse sufixo ele seria descartado como duplicata da reserva e o grupo nunca saberia
    da chegada. Check-in repetido do mesmo hóspede continua sendo `duplicate`, que é o certo;
  - **não escreve em `checkin.reservas`**. O payload do check-in é mais enxuto que o da reserva, e o upsert
    trocava campo por campo; por isso o `ON CONFLICT` agora usa `coalesce` (evento novo não apaga check-out,
    telefone, canal nem hóspede já gravados) e o ramo do check-in nem chama `aplicarReserva`.
  Se o payload real usar outro nome de campo, é em `isCheckinRealizado` que se acrescenta — e o vigia da API
  avisa quando chega evento que não viramos nada.
- **Evento ignorado** (`ignored`): sem id da reserva **e** sem data de check-in não há reserva nenhuma para
  anunciar. Fica gravado em `checkin.eventos` (auditável em `GET /events`) e **nada** vai para o grupo.
  Motivo: o PMS tem mais de uma automação apontada para esta URL (um workflow diário por imóvel manda só
  `date` e `property_name`), e a regra antiga transformava cada uma num "✅ Nova Reserva Realizada" com o
  nome do imóvel e nada mais — 54 avisos falsos no grupo em 6 dias (decisão do usuário, 29/09/2026).
  Para o caso não virar silêncio, o vigia da API alerta quando aparecem eventos assim em 24 h
  (`VigiaCheckinIgnorados`): é o sinal de que o PMS mudou um campo ou ligou outra automação.
  - check-in já passado: só atualiza a reserva.
- **A trava**: o webhook e o agendador trabalham sob `comTravaDoResumo` (`pg_advisory_xact_lock`, `db/index.ts`). Sem ela, uma reserva gravada enquanto o resumo é montado ficaria fora do resumo e sem avulsa. Não tire.
- **Agendador** (`resumos/agendador.ts`): confere a cada minuto. Serviço fora do ar na hora → o resumo sai quando ele voltar, **no mesmo dia**. Na primeira subida de um dia depois das 08h, o de hoje sai na hora. Sem grupo escolhido, não registra (sai quando houver grupo).
- **Primeira subida**: `preencherReservas` preenche `checkin.reservas` com os eventos já recebidos (só com a tabela vazia, antes do HTTP aceitar webhook), sem mandar nada.

### Alteração de reserva (30/11/2026)

O PMS manda a alteração **no mesmo webhook, com o mesmo id e o mesmo `status: confirmed`** da reserva original. Até esta versão isso significava que ela casava com a chave de deduplicação da original e era respondida como `duplicate`: **o grupo nunca sabia da troca de data e `checkin.reservas` ficava com a data velha** — o que também estragava o resumo do dia certo. O usuário pediu o aviso em 30/11/2026 ("quando houver uma atualização da reserva, como alteração de data, extensão de estadia, fazer o disparo").

- **Quatro campos disparam** (`domain/alteracao.ts`, `mudancasDaReserva`): entrada, saída, imóvel e nº de hóspedes. Nome do hóspede, telefone e canal **não** — mudam por correção de cadastro no PMS e virariam barulho no grupo (decisão do usuário).
- **Campo que o evento não trouxe não é mudança.** Isso espelha o `coalesce` do upsert: payload mais enxuto (outra automação do PMS) não apaga o que está gravado, logo também não pode parecer que apagou.
- **A chave de deduplicação ganha `:alt:<hash>`** quando — e só quando — algo mudou (`sufixoAlteracao`, em `routes/webhook.ts`). Payload que não muda nada continua com a **chave nua**, e é isso que mantém intactas a deduplicação do reenvio idêntico do provedor e as chaves das reservas já gravadas em produção. O hash leva **o antes e o depois** (`impressaoDasMudancas`): sem isso, desfazer uma alteração (A→B→A) casaria com a ida e a volta seria descartada.
- **O aviso vem antes do ramo "check-in já passou"**, de propósito: estadia estendida acontece com o hóspede na casa, e era justo esse o caso que ficava silencioso. O que silencia é a reserva **já encerrada** (check-out novo, ou o gravado, anterior a hoje).
- Reserva cancelada que volta confirmada **não** é alteração: é reativação, e esse caminho (`statusAnterior !== 'confirmada'`) não mudou — continua caindo na deduplicação quando as datas são as mesmas.
- A mensagem (`formatAlteracaoMessage`) mostra a reserva como ficou e, embaixo, "*O que mudou:*" com o antes e o depois linha por linha. Texto fixado por teste.

### Idempotência

`dedupe_key` vem do primeiro campo de id encontrado no payload (`id`, `reservation_id`, `booking_id`…) ou, na falta deles, do SHA-256 do corpo. Provedores de webhook reenviam, e sem isso o grupo receberia a mensagem duas vezes.

A sutileza: um evento repetido só é rejeitado se **já foi processado** (`eventoProcessado`: tem `processado_em`, gravado quando virou avulsa ou entrou na reserva do resumo, ou já gerou mensagem, caso dos eventos anteriores ao resumo diário). Sem essa checagem, eventos gravados antes de `WHATSAPP_GROUP_JID` existir ficariam presos como duplicados para sempre e nunca seriam enviados — exatamente na janela de setup inicial. Não simplifique isso para um `if (isDuplicate) return`.

### `src/domain/checkin.ts` é o ponto de refatoração

`normalizeCheckin` faz busca tolerante do mesmo campo em vários nomes e aninhamentos (`guest.name`, `hospede.nome`, `guest_name`…) e aceita não achar nada.

O primeiro payload real já é conhecido — um workflow de PMS entregando reservas do Booking, com `guest_name`, `property_name`, `guest_phone`, `booking_uuid`, datas em `dd/mm/aaaa` e números como texto (`"guests": "2"`). Está congelado como fixture em `tests/domain/checkin.test.ts` e `tests/domain/template.test.ts`. O bloco `_payload:_` que ia anexado na mensagem **já foi removido**: ele existia para revelar esse formato.

O mesmo webhook entrega **reserva e cancelamento**, distinguidos pelo `status` (issues #8 e #9). `isCancelamento` casa por prefixo (`cancel…`) para cobrir as grafias em inglês e português, e aceita `cancellation_reason` preenchido como sinal alternativo. O formato das duas mensagens está fixado por teste — mudanças de texto quebram a suíte de propósito.

A busca tolerante **continua** de propósito. Há um exemplo de um canal só; um parse estrito com zod agora rejeitaria variações ainda não vistas (outros canais, cancelamento, alteração de reserva). A rede de segurança é a linha `⚠️ Formato não reconhecido` da mensagem, mais o `warn` em `routes/webhook.ts` — se aparecerem, o formato mudou e há payload novo em `GET /events`.

Ao ajustar campos, **nada fora de `checkin.ts` e `template.ts` deve precisar mudar** — se precisar, algo vazou de camada. A exceção conhecida é `ID_FIELDS` em `domain/reserva-id.ts`, que é chave de deduplicação e da reserva, não exibição.

**Cuidado com a chave de deduplicação.** Ela tem duas armadilhas, e as duas já morderam.

O corpo desse provedor inclui `_workflow_execution_id`, que muda a cada execução. Se o campo de id da reserva não estiver em `ID_FIELDS`, a chave cai no SHA-256 do corpo inteiro e um reprocessamento vira mensagem duplicada no grupo. Foi o que aconteceu com `booking_uuid` antes de ele ser adicionado.

E o **cancelamento chega com o mesmo id da reserva**, mudando só o `status`. Por isso a chave leva um sufixo de status quando ele não é `confirmed` (`nova-reserva:<uuid>:cancelled`) — sem isso o cancelamento casaria com a reserva original e seria descartado como duplicata, e o grupo nunca saberia. O `confirmed` e a ausência de status ficam **sem** sufixo de propósito: mudar a chave das reservas invalidaria as já gravadas em produção e duplicaria a próxima mensagem de cada uma.

E a **alteração de reserva** chega com o mesmo id *e* o mesmo status: o que a separa é o sufixo `:alt:<hash>` do que mudou, descrito na seção acima.

Consequência para quem for mexer: ao adicionar um novo tipo de evento que reaproveita o id da reserva, o status (ou algo equivalente) precisa entrar na chave.

## Restrições que não são negociáveis

- **A Cloud API oficial da Meta não envia para grupos**, só para conversas individuais. Por isso o Baileys (WhatsApp Web) está embutido. Não sugira trocar por Cloud API/Twilio enquanto o destino for um grupo.
- **`baileys` está fixado em `6.7.24`** (dist-tag `legacy`). A `7.0.0-rc*` tem quedas silenciosas de conexão relatadas. Não atualize sem verificar se saiu uma estável.
- **Só o webhook é público.** Não publique a porta do container nem crie rota no gateway para `/whatsapp/*` ou `/events`: `GET /whatsapp/status` devolve a string do QR — quem a capturar pareia o próprio dispositivo na conta — e `GET /events` devolve os payloads completos das reservas. O `WEBHOOK_SECRET` viaja em header, então só por HTTPS.
- **`/dados` (ou `data/`, rodando fora do container) contém as credenciais da sessão do WhatsApp** (`auth_info/`). Nunca versionar, nunca colar conteúdo em logs ou PRs. `checkin.eventos` guarda os payloads completos (nome, telefone e e-mail de hóspedes).
- O número pareado é um chip dedicado. Baileys é não-oficial e o número pode ser bloqueado pela Meta.

### Detalhes do Baileys que já causaram problema

- **Um socket por vez.** Cada socket só trata os próprios eventos enquanto for o atual (`este === sock`), e `connect()` desiste se `reiniciarSessao` começou no meio (contador `geracao`). Sem isso, o fechamento do socket antigo agendaria outra reconexão (dois sockets na mesma sessão) e o `creds.update` dele regravaria as credenciais na pasta recém-apagada.
- `printQRInTerminal` está deprecado — o QR é tratado no evento `connection.update` (campo `qr`) em `src/whatsapp/client.ts`.
- `creds.update` → `saveCreds` é obrigatório, senão a sessão não persiste e o QR reaparece a cada restart.
- `DisconnectReason.restartRequired` (515) é **esperado** logo após o pareamento e exige reconexão imediata — não confundir com `loggedOut` (401), que invalida as credenciais e exige apagar `AUTH_DIR`.
