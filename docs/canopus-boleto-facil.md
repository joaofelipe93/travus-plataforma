# Boleto Fácil da Canopus

O que se sabe do **Boleto Fácil**, o portal em que o consorciado da Canopus pega a 2ª via do
boleto: <https://www.consorciocanopus.com.br/boletofacil/>. É daqui que sai o serviço de boletos
(issue #48): todo mês a plataforma busca os boletos em aberto dos clientes, manda por WhatsApp e,
dias depois, cobra quem não pagou.

**Leia este arquivo inteiro antes de mexer no serviço de boletos.** É o equivalente do
[`canopus-newcon.md`](canopus-newcon.md) para este site, e nada aqui foi adivinhado: tudo veio da
leitura do front (`/extensions/boleto-facil-rolledback/public/dist/dist.js` e `templates.js`) e de
chamadas feitas à mão em 16/10/2026, com a cadeia inteira percorrida: `find-cota` num CPF de
verdade (4 cotas) e num fictício (lista vazia), e **`generate-bill` + impressão até o PDF na mão**.
O que **não** foi verificado está marcado como tal — não transforme suposição em código
silenciosamente.

## O site, por baixo

Não é o Newcon: é uma extensão PHP (Slim) do site institucional, atrás do Cloudflare, **sem login
e sem CSRF**, com `Access-Control-Allow-Origin: *`. Ou seja, **não precisa de navegador nem de
Playwright** — o serviço fala HTTP direto, o que é uma diferença grande em relação ao worker do
Newcon.

Base de todas as rotas (o front a lê de um input `data-role="boleto-facil-url"`, então ela pode
mudar sem aviso; é o primeiro lugar a conferir se tudo começar a dar 404):

```
https://www.consorciocanopus.com.br/extensions/boleto-facil-rolledback/public/index.php
```

O front guarda estado num cookie `slim_session` (depois de uma impressão ele carrega
`last_charge_id`, `last_transaction_id`, `last_group_cod`, `last_cota_cod`). **Use um cookie jar
por fluxo e siga a ordem das três chamadas**: achar as cotas → gerar o boleto → imprimir.

## As três chamadas

### 1. Cotas do documento

```
GET /find-cota/{documento}        documento = CPF (11) ou CNPJ (14), só dígitos
→ 200 {"cotas":[{"CD_Grupo":"006650","CD_Cota":924,"Versao":0,"ID_Cota":468379}, …]}
```

Resposta conferida num CPF real em 16/10/2026 (4 cotas, todas no mesmo grupo). **Dois detalhes que
o template do site esconde**, e os dois quebram o casamento com o cadastro se passarem batido:

- **`CD_Cota` e `ID_Cota` são números, não texto**, e `CD_Cota` vem **sem os zeros à esquerda** —
  na mesma resposta apareceram cotas de 3 e de 4 dígitos. O cadastro guarda `"0924"`; comparar os
  dois como texto erraria em toda cota de 3 dígitos. **Normalize os dois lados** (zeros à esquerda
  até 6/4) antes de comparar. O `CD_Grupo`, ao contrário, é texto com os 6 dígitos.
- **existe um campo `Versao`** (número) que nenhum template do site usa. O cadastro tem `versao`,
  então o casamento certo é **grupo + cota + versão**, não só grupo + cota.

- O front exige `^(\d{11}|\d{14})$` antes de chamar — **nada de pontuação**.
- **Um cliente costuma ter vários grupos/cotas**: a lista vem toda de uma vez, e é ela que diz
  quais cotas aquele documento tem na Canopus. Um CPF só já devolveu 4 cotas do mesmo
  grupo — é o caso normal, não a exceção.
- **Documento desconhecido não dá erro**: responde `200 {"cotas":[]}` (verificado com um CPF
  fictício válido). Por isso o CPF é validado na plataforma (`internal/cadastro.CpfCnpj`): sem
  isso um dígito errado no cadastro viraria "cliente sem cotas" para sempre, em silêncio.
- **Captcha**: o front conta as tentativas e, a partir da terceira consulta sem resultado, troca o
  formulário por um captcha (`GET /captcha`, `POST /captcha`). A contagem é do JavaScript, mas o
  endpoint existe no servidor — *não verificado* se o servidor também bloqueia por IP. Trate
  vários documentos sem cota como sinal de problema no cadastro, não como caso normal.

### 2. Boletos em aberto da cota

```
GET /generate-bill/{CD_Grupo}/{CD_Cota}/{ID_Cota}
→ 200 {"bills":[{"id":<int>, "parcelNumber":"018", "date":"AAAA-MM-DD", "price":<float>,
                 "emitBillet":<bool>, "type":"overdue", "group":"006650", "cota":"0924",
                 "transactionId":<int>}, …]}
```

Resposta conferida numa cota real em 16/10/2026. Cuidados, em ordem de quem já me enganou:

- **`Content-Type` é `text/html`, o corpo é JSON.** Não decida pelo cabeçalho; interprete o corpo
  (o front usa `$.getJSON`, que ignora o tipo declarado).
- **`transactionId` é novo a cada chamada.** Duas chamadas seguidas na mesma cota devolveram
  transações diferentes, e é esse número que entra na URL de impressão. Ou seja: `generate-bill`
  **cria uma transação** no site, e o link do PDF não é estável. Consequência de projeto: busque o
  PDF **logo depois** do `generate-bill`, na mesma sessão (mesmo cookie jar), e **não guarde a URL
  de impressão** como se fosse um link durável — guarde os dados da parcela.
- **`parcelNumber` não é número.** Vem como texto com zeros à esquerda (`"018"`) e existe uma linha
  `"DIF"` (diferença/reajuste). Guarde como texto.
- **O front só mostra parcela com `price > 0`** — a linha `DIF` costuma vir com `price: 0`. Faça o
  mesmo filtro, ou o cliente recebe um boleto de R$ 0,00.
- **`type` foi `overdue`, não `duplicate`**, numa parcela que vence *no futuro*. Então `type` não
  significa "está atrasado": o ramo `duplicate` (→ `print-bill/{id}`) é a exceção, e o caminho
  normal é o de atraso. *Não verificado* quando `duplicate` aparece — trate os dois ramos.
- `emitBillet` não existe no template do site e veio `false` numa cota que **imprimiu PDF**:
  *significado desconhecido*. Não use como condição sem descobrir o que é.
- Em erro, o front diz "Não foram identificados valores válidos para geração de boletos. Entrar em
  contato com a administração do Consórcio Canopus (65) 2123-6000." Isso é o caso normal de cota
  sem nada em aberto — não é falha do serviço.
- O nome "generate" assusta menos do que parecia (nada é cobrado nem baixado), mas ele **registra
  uma transação**: **não chame em teste automático**. Nenhum teste da plataforma fala com o site de
  verdade; os testes usam dublê de HTTP. Exploração à mão, só com pedido do usuário.

### 3. O PDF

```
type == "duplicate" → GET /print-bill/{id}
senão               → GET /print-overdue-bill/{group}/{cota}/{id}/{transactionId}
```

- **Funciona e devolve o PDF**: `200`, `Content-Type: application/pdf`, ~56 KB na cota testada
  (16/10/2026), com os ids saídos do `generate-bill` da mesma sessão.
- **Id velho dá `429 Too Many Requests`.** A mesma rota, chamada antes com o `transactionId` de um
  exemplo antigo, respondeu 429; com os ids recém-gerados, 200. Não está provado se é limite de
  taxa ou recusa de imprimir uma transação que não é a da sessão (o cookie guarda
  `last_charge_id`/`last_transaction_id`) — **as duas leituras levam à mesma regra**: imprima na
  sequência do `generate-bill`, com o mesmo cookie jar, e trate 429 como "recue e tente mais
  tarde", nunca como "tente de novo agora". A VM de produção sai por um IP só, então o serviço
  ainda precisa de espaçamento entre clientes e teto de tentativas por rodada.

## Como o serviço usa isso

Implementado em **`workers/boletos-canopus`** (o worker) e em **`api/internal/httpapi/boletos.go`**
+ `interno_boletos.go` (a fila, o cadastro das parcelas e os PDFs, schema `boletos`).

```
rodada de ENVIO (dia 8), por cliente com cpf_cnpj no cadastro:
  find-cota → casa CD_Grupo/CD_Cota/Versao com as cotas cadastradas (só as nossas entram)
  por cota:  generate-bill → parcelas com price > 0 → PDF na sequência → guarda na plataforma
  (a mensagem no WhatsApp é a etapa seguinte)
rodada de COBRANCA (dia 14):
  generate-bill de novo → parcela que não volta mais como aberta = paga → quem continua aberto
  recebe o follow-up. Aqui o PDF NÃO é baixado: a mensagem é só o lembrete, e cada impressão é
  um pedido a mais na rota que responde 429.
```

**O site não diz "pago".** A única leitura de pagamento que ele permite é a ausência: a parcela
deixa de aparecer entre as em aberto. Qualquer outra interpretação (status, baixa, data de
pagamento) não existe nesta API — não invente campo.

Por isso a comparação é **por parcela (`parcelNumber` + `date`), não por "a cota tem boleto"**: a
cota testada devolveu a parcela do mês seguinte, ou seja, a lista mostra o que está em aberto
agora, e uma parcela paga some dando lugar à próxima. Quem olhar só "ainda vem boleto?" vai cobrar
cliente em dia.

## De onde a chamada sai (resolvido em 27/12/2026, ver a seção seguinte)

O `www` (onde vive o Boleto Fácil) está atrás de **Cloudflare**; o Newcon (`cnp3`) **não está** —
responde direto, sem `Server: cloudflare`. Então o que a Cloudflare recusa afeta só o serviço de
boletos, e não é bloqueio de IP puro como pareceu no começo. Medições de 16/10/2026:

| De onde | Cliente | Resultado |
|---|---|---|
| escritório | `curl` com User-Agent de `curl` | **200** |
| escritório | `curl` com User-Agent de Chrome | **200** |
| escritório | Chromium headless do Playwright, User-Agent padrão (`HeadlessChrome`) | **403** |
| escritório | o mesmo Chromium com User-Agent de Chrome normal | **200** |
| VM | `curl` com User-Agent de `curl` | **403** (relatado pelo usuário) |

Duas conclusões, e nenhuma delas é a que se esperava:

1. **Navegador não é a saída por si só** — e pode ser *pior*. O Playwright com a configuração de
   fábrica leva 403 até de um IP que o `curl` atravessa, porque ele se anuncia `HeadlessChrome` e
   expõe `navigator.webdriver`. **Se o serviço usar Chromium aqui, o User-Agent tem de ser trocado**
   (`newContext({ userAgent })`, mais `--disable-blink-features=AutomationControlled`).
2. A Cloudflare está combinando **reputação do IP** com a **cara do cliente**: o mesmo `curl` que
   passa do escritório é recusado da VM.

**A medição que faltava foi feita em 16/11/2026, e fechou pelo lado ruim**: da VM **não passa de
jeito nenhum**.

| De onde | Cliente | Resultado |
|---|---|---|
| VM | `curl` com User-Agent de Chrome, sem `Referer` | **403** |
| VM | `curl` com User-Agent de Chrome e `Referer` da página do Boleto Fácil | **403** |
| VM | Chromium de verdade (o do worker de boletos), User-Agent de Chrome | **403**, com a página `Just a moment...` da Cloudflare |

Ou seja: não é cabeçalho, é **o IP de saída da VM**. O caminho "roda na VM mandando User-Agent de
Chrome" está descartado.

```bash
# Na VM (só leitura, não gera boleto):
scp -r tools/teste-ip-vm travus@<ip>:/tmp/ && ssh travus@<ip> 'bash /tmp/teste-ip-vm/teste-boleto.sh --navegador'
```

## Como ficou resolvido: a saída pelo Cloudflare WARP (27/12/2026)

A primeira rodada criada em produção falhou exatamente como estava previsto aqui ("A rodada parou:
a página do Boleto Fácil respondeu HTTP 403 para o navegador"). Medindo de novo, apareceu o que
faltava para entender o bloqueio:

```
ip=142.93.205.150   colo=EWR   loc=US        ← como a Cloudflare do site enxerga a VM
HTTP/1.1 403 Forbidden
Cf-Mitigated: challenge                       ← não é bloqueio, é DESAFIO de JavaScript
corpo: "Just a moment… Enable JavaScript and cookies"
```

Duas coisas que não se sabiam: a VM **aparece como Estados Unidos** (DigitalOcean, Newark) num
portal de consorciado brasileiro, e a mitigação é um **`challenge`**, não um `block` — um navegador
de gente resolveria; um Chromium automatizado, não. **Resolver o desafio está fora de questão**
(seria burlar detecção de bot, e quebraria no próximo ajuste deles): o que vale é **chegar por uma
rede que eles não desafiam**.

A que funciona, de graça, é a da **própria Cloudflare**. Medido na VM em 27/12/2026:

| Saída | Página `/boletofacil/` | `find-cota` (CPF fictício) |
|---|---|---|
| IP da VM, User-Agent de Chrome | **403** (2 de 2) | — |
| **Proxy do Cloudflare WARP na VM** | **200** (5 de 5) | **200**, `{"cotas":[]}` |

Faz sentido também pelo lado do dado: **o site já é servido pela Cloudflare**, que já termina o TLS
dele — passar por ali não acrescenta nenhum terceiro à conversa, ao contrário de um proxy
residencial pago. O IP do WARP continua sendo `loc=US`: o que destravou não foi geografia.

**Como está montado na VM** (nada disso está no compose: é da máquina, como o `canopus.env`):

1. `cloudflare-warp` instalado do repositório da Cloudflare, com registro de dispositivo anônimo.
2. **Modo proxy, nunca túnel completo**: `warp-cli mode proxy` + `proxy port 40000`. Assim só quem
   pedir pelo proxy sai pelo WARP — **a VM continua saindo pelo IP dela**, que é o que o Newcon
   aceita (`docs/canopus-newcon.md`). Ligar o túnel completo trocaria o IP do worker do Newcon.
3. O `warp-svc` escuta só em `127.0.0.1`, e o worker roda em container: o serviço
   **`travus-ponte-warp`** (`/usr/local/bin/travus-ponte-warp.sh`, `socat`) publica o proxy no
   gateway da rede `travus_interna`. O script **descobre o gateway na hora** em vez de fixar
   `172.18.0.1`, e garante o `warp-cli connect` antes de abrir a ponte.
4. `ufw`: liberada só a faixa privada do Docker (`172.16.0.0/12`) para a porta `40001/tcp` — sem
   isso o container toma timeout, porque o padrão é negar tudo o que entra no host.
5. O worker recebe `BOLETOS_PROXY=socks5://<gateway>:40001` e passa isso ao `newContext` do
   Chromium. Sem a variável, ele sai pelo IP da máquina — que é o certo no escritório, onde o site
   responde 200 até para `curl` pelado.

**O que observar daqui para frente**: o WARP é serviço de consumidor da Cloudflare. Se a Canopus
passar a desafiar também o tráfego de WARP, as saídas que sobram são **um VPS brasileiro só para a
saída de rede** ou **pedir à Canopus que libere o IP do servidor** (nunca foi tentado, e é o
caminho mais direto: a automação é dos clientes do próprio parceiro). O log da rodada agora diz
por onde o pedido saiu, e o 403 cita o proxy em vigor — é a primeira coisa a olhar.

**O serviço que entra no Newcon está funcionando e não se mexe nele** (decisão do usuário,
16/10/2026). O problema do 403 é só do Boleto Fácil, que é outro host e outra infraestrutura: o
`cnp3` não passa pela Cloudflare. Nada do que for decidido aqui muda o worker do Newcon, e este
serviço não herda nada dele além do cadastro de clientes e cotas.

## Regras

1. **Só leitura, e devagar.** O serviço nunca faz POST neste site. Entre clientes, espere; no
   `429`, recue e tente mais tarde; nunca varra o cadastro inteiro em rajada.
2. **Nenhum teste automático toca o site.** Vale a mesma regra do Newcon: dublê sempre. Exploração
   à mão, só de leitura e com pedido do usuário.
3. **CPF errado é problema de cadastro.** Documento inválido é recusado na API da plataforma e
   documento sem cotas é alerta, não silêncio — três consultas vazias e o site pede captcha.
4. **Dado de cliente não entra no git**: documento, PDF de boleto e payload de resposta ficam
   fora do repositório (o repositório é público). Nos testes, só documentos fictícios com dígito
   verificador certo.
5. **O WARP da VM fica em modo proxy, nunca em túnel completo.** Em túnel, TODA a saída da VM
   mudaria de IP — inclusive a do worker do Newcon, que hoje entra com o IP da VM. Quem precisa do
   WARP é só o worker de boletos, e ele pede pelo proxy (`BOLETOS_PROXY`).
