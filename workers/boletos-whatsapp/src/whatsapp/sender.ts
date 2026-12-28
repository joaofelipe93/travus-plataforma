import { getSocket, isConnected } from './client.js'

export class NaoConectadoError extends Error {
  constructor() {
    super('WhatsApp não está conectado')
    this.name = 'NaoConectadoError'
  }
}

/** Número sem WhatsApp: não adianta tentar de novo, é falha definitiva. */
export class SemWhatsappError extends Error {
  constructor(telefone: string) {
    super(`o número ${mascarar(telefone)} não tem WhatsApp`)
    this.name = 'SemWhatsappError'
  }
}

/** Telefone em log sai mascarado: é dado de cliente. */
export function mascarar(telefone: string): string {
  const d = telefone.replace(/\D/g, '')
  return d.length <= 6 ? '***' : `${d.slice(0, 4)}***${d.slice(-2)}`
}

/**
 * O endereço montado a partir do telefone. É a **reserva**: desde o Baileys 7 quem manda é o
 * endereço que o próprio WhatsApp devolve no `onWhatsApp`, que pode ser um LID (ver
 * `destinoNoWhatsapp`).
 */
export function jidDe(telefone: string): string {
  return `${telefone.replace(/\D/g, '')}@s.whatsapp.net`
}

/**
 * Confere se o número existe no WhatsApp e **devolve o endereço para onde mandar**. Vale a
 * chamada por dois motivos:
 *
 * - sem ela, uma mensagem para um número errado "sai" sem erro e ninguém recebe nada — o cliente
 *   fica sem o boleto sem ninguém saber;
 * - o WhatsApp migrou para **LID** (um endereço que não expõe o telefone) e é aqui que ele diz
 *   qual é o do contato. Mandar para o endereço que ele devolve é o caminho que o Baileys 7
 *   espera; `jidDe` fica como reserva para quando a resposta não traz o endereço.
 *
 * O resultado é guardado por execução: a lista de clientes repete pouco, mas a rodada de
 * cobrança repete os mesmos números da rodada de envio.
 */
const cacheDeDestino = new Map<string, string | null>()

/**
 * A escolha em si, separada para ser testável sem dublar o socket (regra 6): o endereço que o
 * WhatsApp devolveu, ou o montado a partir do telefone quando a resposta não traz endereço.
 */
export function escolherDestino(
  resultado: { jid?: string; exists?: boolean }[] | undefined,
  digitos: string,
): string | undefined {
  const achado = Array.isArray(resultado) ? resultado.find((r) => r?.exists) : undefined
  if (!achado) return undefined
  return achado.jid ?? jidDe(digitos)
}

export async function destinoNoWhatsapp(telefone: string): Promise<string | undefined> {
  if (!isConnected()) throw new NaoConectadoError()
  const digitos = telefone.replace(/\D/g, '')
  const guardado = cacheDeDestino.get(digitos)
  if (guardado !== undefined) return guardado ?? undefined
  const destino = escolherDestino(await getSocket().onWhatsApp(digitos), digitos)
  cacheDeDestino.set(digitos, destino ?? null)
  return destino
}

/** Esquece o que foi conferido (usado nos testes e ao reiniciar a sessão). */
export function limparCacheDeDestino(): void {
  cacheDeDestino.clear()
}

export async function enviarTexto(telefone: string, texto: string): Promise<string | undefined> {
  if (!isConnected()) throw new NaoConectadoError()
  const destino = await destinoNoWhatsapp(telefone)
  if (destino === undefined) throw new SemWhatsappError(telefone)
  const r = await getSocket().sendMessage(destino, { text: texto })
  return r?.key?.id ?? undefined
}

/**
 * Manda o boleto como documento, com o texto na legenda. Uma mensagem só: o cliente recebe o
 * PDF e a explicação juntos, e não dá para o anexo chegar sem o texto (ou o contrário).
 */
export async function enviarDocumento(
  telefone: string,
  texto: string,
  anexo: Buffer,
  nome: string,
): Promise<string | undefined> {
  if (!isConnected()) throw new NaoConectadoError()
  const destino = await destinoNoWhatsapp(telefone)
  if (destino === undefined) throw new SemWhatsappError(telefone)
  const r = await getSocket().sendMessage(destino, {
    document: anexo,
    mimetype: 'application/pdf',
    fileName: nome,
    caption: texto,
  })
  return r?.key?.id ?? undefined
}
