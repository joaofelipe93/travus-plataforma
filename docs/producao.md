# Produção (Etapa 4)

Roteiro para colocar a Travus Plataforma numa VM e mantê-la. Decisões do usuário:

- **VM**: DigitalOcean `s-2vcpu-2gb` (2 vCPU, 2 GB de RAM, 60 GB), Ubuntu 24.04, **dedicada** (nunca a `appairbnb`). Parada, a plataforma usa menos de 200 MB; os picos são o Chromium num dry-run (0,5 a 1 GB) e o build no deploy (o `publicar.sh` compila uma imagem por vez), com os 2 GB de swap do `preparar.sh` de folga. Se apertar, redimensione para `s-2vcpu-4gb` (seção 1). O Newcon aceitou login a partir de IP da DigitalOcean (teste de 14/09/2026).
- **Domínio**: a definir (`app.<domínio>` e `api.<domínio>`).
- **Backup do Postgres**: na própria VM, com cópia manual para fora (`make backup-baixar`).
- **Alertas**: e-mail (vigia da API) + monitor externo.
- **Notificador de check-in (WhatsApp)**: sai da VM `appairbnb` e passa a rodar nesta VM, com fila e eventos no mesmo Postgres. O número é **pareado de novo** pela tela Reservas → Conexões (sem copiar a sessão nem o histórico da `appairbnb`). Roteiro na seção 9.
- **Atendimento (bots de WhatsApp)**: sobe junto e **sobe vazio** — sem bot cadastrado não há sessão nem QR. Cada bot tem o próprio número, pareado pela tela Atendimento → Conexões, e **um bot só responde depois de ligado** (um botão, na tela). A VM de 2 GB comporta **2 bots** (`MAX_SESSOES=2`). Roteiro na seção 10.

Nada disso roda sem pedido: criar a VM, mexer no DNS, publicar e ligar o lance real são decisões do usuário, na hora.

## Como está montado

```
sua máquina                                  VM (/opt/travus)
make deploy VM=travus@<ip>  ── git archive ─► releases/<commit>/        (código, sem segredos)
                            ── ssh ─────────► deploy/vm/publicar.sh <commit>
                                                ├─ compartilhado/.env         (deploy/.env de produção)
                                                ├─ compartilhado/canopus.env  (credenciais do Newcon)
                                                ├─ docker compose -f docker-compose.yml -f docker-compose.prod.yml up
                                                └─ atual → releases/<commit>
                                              backups/ (diario, semanal, mensal)
```

- `deploy/docker-compose.prod.yml` vai por cima do compose local: Traefik nas portas 80 e 443, com o HTTP redirecionando; certificados do Let's Encrypt (`deploy/traefik/traefik.producao.yml`); HSTS; dashboard fechado; backup diário ligado; vigia com a pasta de backups e o certificado.
- O deploy publica **só o que está commitado** (sem push para o GitHub) e **recusa** publicar com execução em andamento (`FORCAR=1` passa por cima).
- Os segredos ficam só na VM, em `/opt/travus/compartilhado`, e são ligados a cada versão por link simbólico.

## 1. Criar a VM (usuário)

1. Droplet **Basic, Regular, `s-2vcpu-2gb`** (2 vCPU, 2 GB, 60 GB), **Ubuntu 24.04 LTS**, autenticação **por chave SSH** (sua chave pública), nome `travus-producao`. Não precisa de script de inicialização (user data): as atualizações e o resto vêm do `preparar.sh` (seção 2).
   - **Aumentar depois**: desligue a VM (sem execução em andamento), Resize → **CPU and RAM only** → `s-2vcpu-4gb` → ligue. Dá para voltar. **Não** marque o aumento de disco: esse não volta atrás.
2. Opcional e pago: backups semanais da própria DigitalOcean. Os backups do Postgres ficam na mesma VM; se ela se perder, só sobra a última cópia baixada.
3. Anote o IP. **Não use nem altere a VM `appairbnb`**: o `preparar.sh` para se encontrar o usuário `checkin` ou o PM2. Ela continua mandando as notificações até a seção 9, e quem a desliga é você.

## 2. Preparar a VM

Na sua máquina, uma vez:

```bash
ssh root@<ip> 'bash -s' < deploy/vm/preparar.sh
ssh travus@<ip>        # a partir daqui, root e senha estão bloqueados no SSH
```

Para repetir o script depois (ele não estraga o que já foi feito): `ssh travus@<ip> 'sudo bash -s' < deploy/vm/preparar.sh`. Se ao fim houver `/var/run/reboot-required` (o `upgrade` costuma trazer kernel novo), reinicie agora, com a VM ainda vazia: `ssh travus@<ip> sudo systemctl reboot`.

O script faz `apt-get update` e `apt-get upgrade` e instala Docker (repositório oficial, logs com rotação), firewall (22, 80, 443), fail2ban, atualizações automáticas de segurança (`unattended-upgrades`, todo dia), swap de 2 GB, fuso `America/Sao_Paulo`, o usuário `travus` (sudo, só chave) e as pastas em `/opt/travus`.

As atualizações automáticas **não reiniciam a VM** de propósito: um reinício no meio de um dry-run ou de um lance real derrubaria o worker. Atualização de kernel fica pendente até o reinício manual (ver Rotina).

Rede até o Newcon a partir da VM (sem login):

```bash
scp -r tools/teste-ip-vm travus@<ip>:/tmp/ && ssh travus@<ip> 'bash /tmp/teste-ip-vm/teste-ip.sh --sem-login'
```

## 3. DNS (usuário)

Dois registros do tipo **A**, TTL 300: `app.<domínio>` e `api.<domínio>` → IP da VM. Confira com `dig +short app.<domínio>` antes do primeiro deploy (o Let's Encrypt precisa alcançar a VM pela porta 80).

## 4. Segredos na VM

**Credenciais do Newcon do worker** (as três variáveis; a caixa da URL tanto faz):

```bash
ssh travus@<ip> 'umask 077; cat > /opt/travus/compartilhado/canopus.env'
# cole, depois Ctrl+D:
# NEWCON_URL=https://cnp3.consorciocanopus.com.br/WWW/frmCorCcCnsLogin.aspx
# NEWCON_USER=...
# NEWCON_PASS=...
# NEWCON_REFERER=   (opcional: em branco vai o Portal do Parceiro, que o Newcon exige)
```

Essas três variáveis continuam sendo o **valor inicial e a reserva**. Depois que a plataforma
está no ar, a senha do Newcon se troca na tela **Lances → Conexões** (só admin): ela fica cifrada
no banco com a `CHAVE_CRIPTOGRAFIA` e o worker a lê no começo de cada execução, então a troca
vale na execução seguinte, sem editar este arquivo e sem recriar o container. Enquanto ninguém
cadastrar nada pela tela, vale o que está aqui.

**deploy/.env de produção**: o primeiro `make deploy` cria `/opt/travus/compartilhado/.env` a partir de `deploy/.env.producao.example`, com senha do Postgres, `WORKER_TOKEN` e `CHAVE_CRIPTOGRAFIA` novos, e para. A cada deploy, o `publicar.sh` acrescenta os segredos que faltarem sem trocar os existentes (`CHECKIN_WEBHOOK_SECRET`, `CHECKIN_ADMIN_TOKEN`, `CHECKIN_DB_SENHA`, `ASSISTENTE_DB_SENHA`). Então:

```bash
ssh -t travus@<ip> 'nano /opt/travus/compartilhado/.env'
```

- `DOMINIO_APP`, `DOMINIO_API`;
- `CERT_RESOLVER=le-teste` no primeiro deploy (certificado de teste, sem limite de emissões);
- `SMTP_*`, `ALERTA_DE`, `ALERTA_PARA` (Gmail: `smtp.gmail.com`, porta 587, senha de app);
- `LANCE_REAL_HABILITADO=false`;
- **copie a `CHAVE_CRIPTOGRAFIA` para o seu gerenciador de senhas**: sem ela, o token do Google no banco não decifra.

## 5. Primeiro deploy

```bash
make deploy VM=travus@<ip>                                                   # cria o .env e para
make deploy VM=travus@<ip>                                                   # sobe tudo
make smoke-producao APP=app.<domínio> API=api.<domínio> INSEGURO=1            # certificado de teste
```

Com tudo verde, troque `CERT_RESOLVER=le` no `.env` da VM e publique de novo (o mesmo commit serve):

```bash
make deploy VM=travus@<ip>
make smoke-producao APP=app.<domínio> API=api.<domínio>                       # certificado de verdade
```

**O Traefik não troca sozinho o certificado de teste pelo de verdade**: enquanto tiver um certificado válido para o domínio (o de teste, em `acme-teste.json`), ele não pede outro, e o `acme.json` fica vazio. Depois de publicar com `CERT_RESOLVER=le`, apague os de teste e reinicie o Traefik (alguns segundos fora do ar):

```bash
ssh travus@<ip> 'docker exec travus-traefik-1 rm -f /letsencrypt/acme-teste.json && cd /opt/travus/atual && docker compose -f deploy/docker-compose.yml -f deploy/docker-compose.prod.yml restart traefik'
```

Confira o emissor (sem `STAGING`) e só então rode o smoke: `echo | openssl s_client -connect <ip>:443 -servername app.<domínio> 2>/dev/null | openssl x509 -noout -issuer`.

Se o DNS da sua rede ainda guarda um IP antigo (troca recente de registro), o smoke falha por ir ao lugar errado. Rode-o de um container com os domínios fixados no IP da VM:

```bash
docker run --rm --add-host app.<domínio>:<ip> --add-host api.<domínio>:<ip> -v "$PWD/tools/smoke:/smoke:ro" debian:bookworm-slim \
  bash -c 'apt-get update -qq >/dev/null && apt-get install -y -qq curl openssl ca-certificates >/dev/null && bash /smoke/producao.sh app.<domínio> api.<domínio>'
```

## 6. Usuários, planilha, Drive, assistente e alertas

Comandos na VM rodam dentro da versão atual:

```bash
ssh -t travus@<ip> 'cd /opt/travus/atual && make usuario args="criar --email ana@exemplo.com --nome \"Ana\" --perfil admin"'
ssh -t travus@<ip> 'cd /opt/travus/atual && make alerta-teste'
```

- **Cadastro**: a produção começa com o banco vazio. Cadastre os clientes e as cotas pela tela (Clientes → Novo cliente, `/clientes`).
- **Google Drive** (opcional): preencha `GOOGLE_*` no `.env`, publique e importe o token:
  ```bash
  scp workers/canopus/token.json travus@<ip>:/opt/travus/atual/workers/canopus/token.json
  ssh -t travus@<ip> 'cd /opt/travus/atual && make google-token && rm workers/canopus/token.json && make google-status'
  ```
- **Assistente da tela inicial** (opcional): crie uma chave em console.anthropic.com (cada pergunta tem custo; acompanhe
  o gasto lá) e ponha `ANTHROPIC_API_KEY=` em `/opt/travus/compartilhado/.env` você mesmo (a chave não passa pelo
  Claude). O modelo padrão é `claude-haiku-4-5` (o mais barato); `ASSISTENTE_MODELO=claude-sonnet-5` ou `claude-opus-5` erra menos nas perguntas difíceis. Depois, peça um
  deploy (o `publicar.sh` já gera `ASSISTENTE_DB_SENHA`, a senha do papel só leitura que a consulta livre usa). Sem a
  chave, a tela inicial mostra que o assistente não está configurado e o resto funciona normal. Cada pergunta fica na
  auditoria (`acao = 'assistente_pergunta'`, com os tokens gastos).

## 7. Monitor externo

O vigia só avisa enquanto a API está de pé. Para a VM inteira fora do ar:

1. **healthchecks.io** (grátis): crie um check com período de 5 min e tolerância de 10 min, integração por e-mail; copie a URL de ping para `VIGIA_PING_URL` e publique. O vigia faz o ping a cada 5 min quando a API e o banco respondem; se os pings param, o healthchecks.io avisa.
2. **UptimeRobot** (grátis, opcional, recomendado): monitores HTTP de 5 min para `https://api.<domínio>/health` e `https://app.<domínio>/login` (cobre Traefik e web).

## 8. Primeiro dry-run a partir da VM

Só com o ok do usuário, e com **nenhuma outra sessão do Newcon** aberta (script antigo parado). Crie um dry-run de 1 cota pela tela e acompanhe. O lance real continua desligado.

## 9. Notificador de check-in: migrar da `appairbnb`

O notificador (`workers/checkin-whatsapp`) sobe junto com a plataforma, desde o primeiro deploy, e fica esperando o pareamento: sem sessão do WhatsApp nem grupo, os webhooks que chegarem são gravados e nada é enviado. A `appairbnb` continua de pé até o passo 7, e **só ela recebe os webhooks do PMS até o passo 5**: não há mensagem em dobro no grupo.

Só com o ok do usuário, com a plataforma já no ar pela seção 5 e um usuário admin criado.

1. **Parear** (admin, pela tela): `https://app.<domínio>/reservas/conexoes` (Reservas → Conexões) → aparece o QR. No celular do **chip dedicado** (o mesmo da `appairbnb`): WhatsApp → Configurações → Dispositivos conectados → Conectar dispositivo → escaneie. A tela mostra "conectado como +55 …". O aparelho novo aparece no celular como **Travus Plataforma**; o da `appairbnb` continua lá como **Check-in Notifier** (cada um tem a própria sessão, os dois funcionam ao mesmo tempo).
2. **Grupo** (em Reservas → Configurações): "Escolher grupo" → o mesmo grupo que recebe as notificações hoje → "Usar este grupo". Se ele não aparece na lista, o número não participa do grupo.
3. **Teste** (em Conexões): "Enviar mensagem de teste" (todos do grupo recebem; avise antes).
4. **Token do webhook** (novo, diferente do da `appairbnb`):
   ```bash
   ssh travus@<ip> 'grep ^CHECKIN_WEBHOOK_SECRET= /opt/travus/compartilhado/.env'
   ```
5. **Trocar no PMS** (usuário): URL do webhook `https://api.<domínio>/webhooks/nova-reserva`, cabeçalho `x-webhook-token: <token do passo 4>` (ou `Authorization: Bearer <token>`), o mesmo formato de hoje. Só `POST` nessa rota chega ao notificador.
   - **Não reprocesse reservas antigas no PMS logo depois da troca**: o banco novo não conhece as que a `appairbnb` já notificou e mandaria de novo ao grupo.
6. **Conferir** na próxima reserva ou cancelamento real: a mensagem chega **uma vez** no grupo e a tela Conexões mostra "Enviadas: 1". Se algo der errado, volte a URL e o token antigos no PMS: a `appairbnb` ainda está de pé.
7. **Desligar a `appairbnb`** (usuário, depois de alguns dias sem problema): pare o notificador antigo na `appairbnb` (instalada pelo `bootstrap-vps.sh` do projeto airbnb: `sudo -iu checkin pm2 stop checkin-notifier && sudo -iu checkin pm2 save`) e, no celular, em Dispositivos conectados, **remova o "Check-in Notifier"** (nunca o "Travus Plataforma"). Destruir a VM é decisão sua, depois; o `data/` dela tem o histórico antigo de reservas.

Depois da migração:

- **Sessão caiu** (removida no celular, número trocado, conexão travada): o vigia avisa em 10 min com o link da tela; um admin escaneia o QR de novo. "Desconectar e gerar novo QR" na tela força uma sessão nova (as mensagens esperam na fila).
- **Trocar o token do webhook**: apague a linha `CHECKIN_WEBHOOK_SECRET` do `.env` da VM, publique (o `publicar.sh` gera outro) e atualize o PMS.
- **Backup**: eventos, reservas, resumos e fila estão no Postgres (`checkin.eventos`, `checkin.reservas`, `checkin.resumos`, `checkin.mensagens`) e entram no dump; os payloads têm nome, telefone e e-mail de hóspedes. A sessão do WhatsApp fica no volume `travus_checkin-dados` e **não** tem backup: perdida a VM, pareie de novo.

## 10. Atendimento (bots de WhatsApp): parear cada número

O serviço (`workers/atendimento-whatsapp`) sobe junto com a plataforma desde o deploy que o
trouxer, e **sobe vazio**: sem bot cadastrado não existe sessão, nenhum QR aparece e nada é
enviado. Ele é o único serviço com **vários números** — um por bot.

**Um bot tem um botão**: ligado ou desligado (Atendimento → Bots, ou a lista em Configurações).
Ligado, ele responde quem escrever para o número dele; desligado, não abre conversa nem responde,
e o que estiver na fila espera. Admin e operador mexem nesse botão.

Não há chave de ambiente no caminho: para parar tudo de uma vez, desligue os bots na tela ou
derrube o container (`docker compose stop atendimento-whatsapp`). O que existe de limite, e não é
botão, são os **tetos** de cada bot (tokens por conversa, respostas por hora).

1. **Criar o bot** (admin ou operador): `https://app.<domínio>/atendimento/bots` → "Novo bot".
   Escolha um **ponto de partida** (em branco, plano de saúde empresarial, consórcio ou
   qualificação genérica), ajuste as instruções e confira **as perguntas** em Atendimento → Bots →
   *o bot*. Ele nasce **desligado**.
2. **Parear antes de ligar**: deixe o bot desligado e pareie o número (passo 3). Com ele
   desligado, nada é respondido — e a mensagem de teste (passo 4) continua funcionando.
3. **Parear o número** (admin): Atendimento → **Conexões** → o cartão daquele bot mostra o QR.
   No celular do **chip daquele atendimento**: WhatsApp → Dispositivos conectados → Conectar
   dispositivo → escaneie. **Confira o nome do bot no cartão antes de escanear**: cada QR é de um
   bot, e o aparelho aparece no celular como `Travus <nome do bot>`.
   - **Nunca pareie aqui o chip das reservas nem o dos boletos.** São três serviços e três
     números; duas conexões na mesma sessão derrubam uma à outra.
4. **Testar o pareamento** (em Conexões): "Enviar teste" para **o seu próprio número**. Ela sai
   mesmo com o bot desligado — é com ela que se confere se o número pareado é o certo.
5. **Ligar o bot** (Atendimento → Bots → *o bot*, ou a lista em Configurações). A partir daí **o
   texto que o modelo escreve sai sem revisão humana** para quem escrever ao bot. **Antes de
   divulgar o número, escreva para ele você mesmo pelo WhatsApp** e leia a conversa em
   Atendimento → Conversas: é o teste que não mente, porque é o caminho de verdade.

### Memória: quantos bots cabem

Cada sessão do Baileys custa memória, e esta VM tem **2 GB** divididos com Postgres, API, web,
Traefik e os outros dois serviços de WhatsApp. Por isso o compose de produção fixa
`MAX_SESSOES=2` (o padrão do código é 4) e `mem_limit: 512m` neste serviço:

- **até 2 bots**: cabe na VM atual;
- **3 ou mais**: redimensione a VM para 4 GB **antes** de ligar o terceiro bot e só então suba
  `ATENDIMENTO_MAX_SESSOES` no `.env`. Bot ligado acima do teto **fica sem sessão** — ele aparece
  assim em Conexões e o vigia avisa, em vez de o processo morrer sem memória no meio de uma
  conversa.

### Depois de pareado

- **Sessão caiu** (removida no celular, número trocado, conexão travada): o vigia avisa em 10 min
  com o link da tela, e as respostas esperam na fila. Um admin escaneia o QR de novo; "Desconectar
  e gerar novo QR" força uma sessão nova **daquele bot**, sem encostar nos outros.
- **Custo**: cada mensagem respondida é uma chamada ao modelo. O painel mostra os tokens do mês, e
  cada bot tem teto de tokens por conversa e de respostas por hora (Atendimento → Bots → *o bot*).
- **Backup**: bots, fluxo, conversas, mensagens, coletas e leads estão no Postgres (schema
  `atendimento`) e entram no dump — **com nome, telefone e o texto do que as pessoas escreveram**.
  As sessões do WhatsApp ficam no volume `travus_atendimento-dados` e **não** têm backup: perdida
  a VM, pareie de novo.

## 10b. Boletos: a saída de rede pelo Cloudflare WARP

O **Boleto Fácil** da Canopus fica atrás da Cloudflare, que **desafia o IP de saída desta VM**
(`403` com `Cf-Mitigated: challenge` e a página "Just a moment"; a VM aparece como `loc=US`). Sem
isto montado, **toda rodada de boletos falha** com "a página do Boleto Fácil respondeu HTTP 403".
O que passa é sair pelo **proxy do Cloudflare WARP** rodando na própria VM — o raciocínio, as
medições e as alternativas estão em [`canopus-boleto-facil.md`](canopus-boleto-facil.md).

**Não é parte do deploy**: mora na VM, como o `canopus.env`. Para remontar numa VM nova:

```bash
# 1. cliente do WARP
curl -fsSL https://pkg.cloudflareclient.com/pubkey.gpg | sudo gpg --yes --dearmor \
  -o /usr/share/keyrings/cloudflare-warp-archive-keyring.gpg
echo "deb [signed-by=/usr/share/keyrings/cloudflare-warp-archive-keyring.gpg] \
  https://pkg.cloudflareclient.com/ $(lsb_release -cs) main" | sudo tee /etc/apt/sources.list.d/cloudflare-client.list
sudo apt-get update && sudo apt-get install -y cloudflare-warp socat

# 2. registro anônimo e MODO PROXY (túnel completo trocaria o IP do worker do Newcon!)
warp-cli --accept-tos registration new
warp-cli --accept-tos mode proxy
warp-cli --accept-tos proxy port 40000
warp-cli --accept-tos connect
warp-cli --accept-tos status          # Connected / Network: healthy

# 3. a ponte da rede do Docker até o proxy (o warp-svc só escuta em 127.0.0.1)
#    script em /usr/local/bin/travus-ponte-warp.sh + unidade travus-ponte-warp.service
sudo systemctl enable --now travus-ponte-warp.service

# 4. o ufw nega o que entra no host, inclusive vindo do Docker
sudo ufw allow from 172.16.0.0/12 to any port 40001 proto tcp comment "ponte do WARP para o worker de boletos"

# 5. a variável que faz o worker usar isso (compartilhado/.env, e recriar o container)
#    BOLETOS_PROXY=socks5://172.18.0.1:40001
```

Conferir, sem gerar boleto (CPF fictício, só leitura):

```bash
sudo docker exec travus-worker-boletos-1 curl -sS -o /dev/null -w '%{http_code}\n' \
  -x socks5h://172.18.0.1:40001 \
  -A 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36' \
  https://www.consorciocanopus.com.br/boletofacil/      # espera-se 200
```

- **Modo proxy, sempre.** Em túnel completo, a VM inteira mudaria de IP — inclusive o worker do
  Newcon, que entra com o IP da VM (seção 8).
- **Sem a variável, o worker sai pelo IP da máquina**, que é o certo para rodar da rede do
  escritório, onde o site responde 200 até para `curl` simples.
- O log da rodada diz por onde o pedido saiu ("Modo navegador, saindo pelo proxy …") e o 403 cita o
  proxy em vigor: é a primeira linha a olhar quando uma rodada parar.
- Peso: o `warp-svc` ocupa ~113 MB numa VM de 2 GB. Se apertar junto com o Chromium, redimensione
  (seção 1).

## 10c. Boletos: copiar a sessão antes de subir o Baileys de versão

Vale para **qualquer** troca de versão do Baileys num serviço de WhatsApp, e valeu na primeira,
a 6.7.24 → 7.3.1 dos boletos. A 7.x migra as sessões Signal de telefone para **LID**, e essa
migração é **de mão única**: se for preciso voltar à versão anterior, as sessões migradas não
servem mais e o número precisa ser pareado de novo — o que só se faz com o aparelho na mão.

Antes de aprovar o deploy, com a versão ainda antiga no ar:

```bash
ssh travus@<ip> 'sudo docker run --rm \
  -v travus_boletos-dados:/dados:ro -v /opt/travus/backups:/saida \
  busybox tar czf /saida/boletos-sessao-$(date +%F-%H%M).tar.gz -C /dados .'
ssh travus@<ip> 'ls -lh /opt/travus/backups/boletos-sessao-*'
```

O arquivo fica junto dos backups do Postgres (fora do git: é credencial de sessão). Para
restaurar, com o serviço parado, descompacte no mesmo volume. Depois do deploy, confira em
**Boletos → Conexões** que o número continua pareado (`status: open` e o número à mostra) antes
de criar qualquer rodada.

## 11. Deploy pelo GitHub (padrão)

Depois do primeiro deploy manual (seções 1 a 5), as versões seguintes vão pelo GitHub:

1. Os PRs entram na `main` (CI verde). O release-please mantém o PR **"chore: versão X.Y.Z"** com o `CHANGELOG.md`.
2. **Você faz o merge do PR de versão** quando quiser lançar. Isso cria a tag `vX.Y.Z` e o release.
3. O workflow **Deploy** compila as imagens da tag e publica no GHCR (job "Imagens da versão").
4. **Na primeira vez, e sempre que surgir um pacote novo**: em https://github.com/joaofelipe93?tab=packages, abra cada `travus-*` → Package settings → Change visibility → **Public**. A VM baixa sem login; as imagens não têm segredos.
5. O job **Produção** fica esperando: em Actions → Deploy → **Review deployments** → marque `producao` → **Approve and deploy**.
6. A VM recusa se houver execução em andamento (tente de novo depois), baixa as imagens, faz backup, migra e sobe. O workflow roda o smoke de produção e confere a versão no `/health`. Se algo falhar depois de começar a troca, volta sozinho para a versão anterior e o job fica vermelho.

Voltar à mão: Actions → **Voltar versão** → Run workflow → digite `VOLTAR` → aprovar. Para uma versão específica: Actions → **Deploy** → Run workflow → `vX.Y.Z` (precisa já ter release).

Configuração (já feita em 17/09/2026; refazer só se trocar de VM ou de chave):

```bash
ssh-keygen -t ed25519 -N "" -C travus-deploy-github-actions -f /tmp/deploy
make configurar-ci VM=travus@<ip> CHAVE=/tmp/deploy.pub     # entrada-ci.sh + chave restrita
gh secret set DEPLOY_SSH_KEY --env producao < /tmp/deploy
ssh-keygen -F <ip> | grep -v '^#' | gh secret set DEPLOY_KNOWN_HOSTS --env producao
gh variable set DEPLOY_HOST --env producao --body <ip>
rm /tmp/deploy /tmp/deploy.pub
```

Para revogar a chave: apague a linha `restrict,command="/opt/travus/bin/entrada-ci.sh" …` do `~/.ssh/authorized_keys` do `travus` na VM.

## Rotina

| Tarefa | Como |
|---|---|
| Publicar | merge do PR de versão → aprovar o job Produção no GitHub (seção 11). Plano B: `make deploy VM=travus@<ip>` |
| Voltar uma versão | workflow **Voltar versão** no GitHub, ou `make deploy-voltar VM=travus@<ip>`. **Migrações não são desfeitas** (backup antes de cada deploy em `backups/antes-do-deploy`) |
| Logs | `ssh -t travus@<ip> 'cd /opt/travus/atual && make logs s=api'` (api, worker-canopus, checkin-whatsapp, traefik, backup…) |
| WhatsApp do notificador | telas `https://app.<domínio>/reservas/conexoes` (conexão, QR, teste, fila) e `/reservas/configuracao` (grupo), só admin |
| Estado | `ssh travus@<ip> 'cd /opt/travus/atual && make ps'` |
| Cópia do backup | `make backup-baixar VM=travus@<ip>` (semanal; vai para `deploy/backups/`, fora do git; tem dados de clientes) |
| Testar a restauração | `ssh -t travus@<ip> 'cd /opt/travus/atual && make restaurar-teste'` (mensal) |
| Atualizações do sistema | as de segurança entram sozinhas. Uma vez por mês: `ssh travus@<ip> 'cat /var/run/reboot-required 2>/dev/null \|\| echo nada pendente'`; se pedir reinício, confira que não há execução em andamento (tela Execuções) e `ssh travus@<ip> sudo reboot` (os containers voltam sozinhos) |
| Backup fora de hora | `ssh -t travus@<ip> 'cd /opt/travus/atual && make backup'` |

Na VM, `make up`, `make prod-local` e `make dev-web` se recusam a rodar: a stack de produção sobe só pelo `publicar.sh`.

### Backup

- `backup` (container `postgres:18.6-alpine`) faz `pg_dump -Fc` todo dia a partir de `BACKUP_HORA` (3 h) em `BACKUP_DIR` (`/opt/travus/backups`), confere o arquivo com `pg_restore -l` e guarda 7 diários, 4 semanais (domingo) e 6 mensais (dia 1). Os PDFs de comprovante estão no banco, então entram no dump.
- `ultimo-ok` e `ultimo-erro` são lidos pelo vigia.
- **Restaurar de verdade** (VM nova ou banco perdido), com a mesma `CHAVE_CRIPTOGRAFIA` no `.env`:
  ```bash
  cd /opt/travus/atual
  P="docker compose -f deploy/docker-compose.yml -f deploy/docker-compose.prod.yml"
  $P stop web api worker-canopus
  $P exec -T postgres sh -c 'pg_restore -U "$POSTGRES_USER" -d "$POSTGRES_DB" --clean --if-exists --no-owner' < travus-AAAA-MM-DD.dump
  $P up -d --wait
  ```
  O `make restaurar-teste` confere que o dump restaura num banco temporário; a restauração por cima do banco em uso ainda não foi ensaiada.

### O que o vigia avisa (e-mail, a cada 5 min, só quando muda; lembrete a cada 12 h)
- banco inacessível; worker sem contato com a API há mais de 10 min;
- execução na fila há mais de 30 min, ou em andamento sem sinal do worker há mais de 5 min;
- **cota em `erro_apos_confirmar`** (clicou em Confirmar sem resultado: conferir no Histórico);
- comprovante que não foi para o Drive depois de 5 tentativas, ou esperando há mais de 1 h;
- backup atrasado (mais de 26 h) ou com erro; disco acima de 80%;
- certificado HTTPS vencendo em menos de 14 dias ou não verificável (com `CERT_RESOLVER=le-teste`, esse alerta é esperado);
- **notificador de check-in** (`VIGIA_CHECKIN=true`): serviço sem resposta ou WhatsApp desconectado/esperando QR há mais de 10 min; conectado sem grupo escolhido; mensagens que desistiram nas últimas 24 h; mensagens paradas há mais de 30 min com o WhatsApp conectado. Antes do passo 1 da seção 9, o alerta "esperando a leitura do QR" é esperado.
- **atendimento** (`VIGIA_ATENDIMENTO=true`): serviço dos bots sem resposta há mais de 10 min; **bot ligado cujo número caiu**, está esperando QR ou ficou sem sessão por causa do teto; respostas que não chegaram a quem escreveu (24 h); fila de respostas parada há mais de 30 min com algum número conectado. Bot desligado não é vigiado. Sem nome, telefone nem texto de conversa no e-mail.

Os e-mails não levam nome de cliente nem de hóspede, só grupo, cota e versão.

### Lance real em produção

`LANCE_REAL_HABILITADO=false` sempre, a não ser com pedido explícito do usuário, na hora: trocar no `.env` da VM, publicar, fazer o lance, voltar para `false` e publicar de novo.
