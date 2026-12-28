import { stat } from 'node:fs/promises'
import type { WAMediaUploadFunction, WASocket } from 'baileys'

/**
 * Por que este arquivo existe: **o Baileys 6.7.24 sobe um arquivo vazio**.
 *
 * O `encryptedStream` grava o anexo cifrado num arquivo temporário, chama `.end()` no stream e
 * **retorna sem esperar o flush para o disco**; a linha seguinte do `prepareWAMessageMedia` já
 * abre um `createReadStream` nesse caminho para subir. Medido na VM de produção em 27/12/2026,
 * com um PDF de 56160 bytes: **0 byte** logo depois do retorno, 0 byte ainda depois de um
 * `setImmediate`, e os 56186 bytes só uma volta de timer depois. O CDN do WhatsApp recusa com
 * `EMPTY_FILE_V4 — "Cannot process empty file"` (que ele marca como não-retentável) e nenhum
 * boleto chega ao cliente. Foi o que aconteceu com as cinco mensagens da rodada 3.
 *
 * Nunca apareceu antes porque este é o **primeiro documento** que a plataforma manda: o
 * notificador de check-in só publica texto num grupo, e a mensagem de teste daqui é texto — ela
 * saiu normalmente no mesmo minuto em que os cinco boletos falhavam.
 *
 * O upstream corrigiu exatamente este ponto na 7.x ("Wait for write streams to fully flush to
 * disk", com `await Promise.all(files.map(file => finished(file)))`), mas a 6.7.24 é travada de
 * propósito e compartilhada com os outros dois serviços de WhatsApp (CLAUDE.md da raiz), então
 * subir de versão é outro assunto.
 *
 * A saída fica do nosso lado: o `sendMessage` espalha as opções que passamos **depois** do
 * `upload` dele (`Socket/messages-send.js`, na chamada do `generateWAMessage`), então dá para
 * trocar o uploader por um que espera o arquivo ficar inteiro e só então chama o original
 * (`socket.waUploadToServer`, que o socket expõe).
 *
 * Duas saídas tentadoras foram medidas e **não servem**:
 *
 *  - **entregar o caminho de um arquivo no lugar do Buffer**: aí o arquivo cifrado sai 10 bytes
 *    curto — falta justamente o HMAC, que é escrito depois do laço —, e o cliente recebe um
 *    documento que não abre. É pior que um erro, porque ninguém fica sabendo;
 *  - **esperar o tamanho "estabilizar"**: ele fica estável nesses mesmos 10 bytes a menos por
 *    várias voltas do event loop. Por isso aqui se espera o tamanho **exato**, que é calculável.
 */

/** Bloco do AES-256-CBC e os bytes de HMAC que o Baileys grava no fim do arquivo cifrado. */
const BLOCO_AES = 16
const BYTES_HMAC = 10

/** De quanto em quanto tempo se olha o arquivo, e por quanto tempo no máximo. */
const INTERVALO_MS = 10
const TETO_MS = 5_000

/**
 * O arquivo cifrado não chegou ao tamanho final. Não é falha definitiva: a mensagem continua na
 * fila e a tentativa seguinte refaz tudo, inclusive a cifra.
 */
export class AnexoIncompletoError extends Error {
  constructor(bytes: number, esperados: number) {
    super(`o anexo cifrado parou em ${bytes} de ${esperados} bytes e não subiria inteiro`)
    this.name = 'AnexoIncompletoError'
  }
}

/**
 * Tamanho que o arquivo cifrado terá no disco. O padding do PKCS#7 sempre acrescenta alguma
 * coisa — e um bloco inteiro quando o original já é múltiplo de 16 —, e depois vêm os bytes de
 * HMAC. Um teste confere esta conta contra o que o próprio Baileys grava: se uma versão nova
 * mudar o formato, ele falha em vez de a produção ficar esperando um tamanho que nunca chega.
 */
export function tamanhoCifrado(bytesDoAnexo: number): number {
  return (Math.floor(bytesDoAnexo / BLOCO_AES) + 1) * BLOCO_AES + BYTES_HMAC
}

async function tamanhoNoDisco(caminho: string): Promise<number> {
  try {
    return (await stat(caminho)).size
  } catch {
    // O `createWriteStream` abre o descritor de forma assíncrona: o arquivo pode nem existir
    // ainda, que é o mesmo caso de "ainda não chegou ao tamanho".
    return 0
  }
}

/** Espera o arquivo chegar ao tamanho final, ou desiste com erro em vez de subir pela metade. */
export async function esperarArquivoInteiro(
  caminho: string,
  esperados: number,
  { intervaloMs = INTERVALO_MS, tetoMs = TETO_MS }: { intervaloMs?: number; tetoMs?: number } = {},
): Promise<void> {
  const limite = Date.now() + tetoMs
  for (;;) {
    const bytes = await tamanhoNoDisco(caminho)
    if (bytes >= esperados) return
    if (Date.now() >= limite) throw new AnexoIncompletoError(bytes, esperados)
    await new Promise((pronto) => setTimeout(pronto, intervaloMs))
  }
}

/**
 * O uploader que entra no lugar do que o Baileys monta: espera o flush e repassa ao original.
 *
 * Só o documento é esperado. Se um dia o Baileys subir outra coisa na mesma mensagem (uma
 * miniatura, por exemplo), o tamanho esperado seria o do anexo errado — aí é melhor deixar
 * passar direto do que ficar esperando um tamanho que não é daquele arquivo.
 */
export function uploadComFlush(
  socket: Pick<WASocket, 'waUploadToServer'>,
  bytesDoAnexo: number,
): WAMediaUploadFunction {
  const esperados = tamanhoCifrado(bytesDoAnexo)
  return async (caminho, opcoes) => {
    if (opcoes.mediaType === 'document') await esperarArquivoInteiro(caminho, esperados)
    return socket.waUploadToServer(caminho, opcoes)
  }
}
