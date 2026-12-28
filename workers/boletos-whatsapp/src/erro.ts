/**
 * Descrição de um erro de envio em **uma linha**, para quem vai consertar.
 *
 * Por que isto existe: em 27/12/2026 todo envio de boleto falhou com `bad-request` e o
 * `ultimo_erro` da fila guardava exatamente isso — `bad-request`, mais nada. Essa string não
 * existe no código nem no Baileys: é o `text` de um nó `<error>` devolvido pelo servidor do
 * WhatsApp, e **toda** query do Baileys passa pela mesma checagem (`assertNodeErrorFree`). Ou
 * seja, o erro dizia que o servidor recusou alguma coisa, sem dizer **qual**, e descobrir isso
 * custou duas rodadas de verdade e um deploy. O rastro da pilha responde em uma linha.
 *
 * O que NÃO entra aqui, de propósito: o `data` do Boom quando não é primitivo. No Baileys ele
 * às vezes é o nó inteiro do servidor, que traz o jid do destinatário — telefone de cliente não
 * entra em log (regra 5 deste serviço).
 */

/** Teto do que vai para o banco e para a tela: é uma linha de diagnóstico, não um relatório. */
const MAX = 400

type ComBoom = {
  isBoom?: boolean
  output?: { statusCode?: number }
  data?: unknown
}

function codigos(err: Error): string {
  const b = err as Error & ComBoom
  if (!b.isBoom) return ''
  const partes: string[] = []
  if (typeof b.output?.statusCode === 'number') partes.push(`http ${b.output.statusCode}`)
  if (typeof b.data === 'number' || typeof b.data === 'string') partes.push(`codigo ${b.data}`)
  else if (b.data !== undefined && b.data !== null) partes.push(`dados: ${typeof b.data}`)
  return partes.length > 0 ? ` [${partes.join(', ')}]` : ''
}

/**
 * Os primeiros passos do rastro, só pasta/arquivo e linha — é o que diz qual etapa falhou
 * (`refreshMediaConn`, `assertSessions`, `onWhatsApp`…). Quadros do próprio Node ficam de fora:
 * `node:internal/...` nunca é a resposta.
 */
function onde(err: Error, quantos = 3): string {
  const passos: string[] = []
  for (const linha of (err.stack ?? '').split('\n').slice(1)) {
    const achado = /at\s+(?:async\s+)?(?:([^\s(]+)\s+\()?([^\s()]+):(\d+):\d+\)?/.exec(linha)
    if (!achado) continue
    const [, funcao, arquivo, numero] = achado
    if (!arquivo || arquivo.startsWith('node:')) continue
    const curto = arquivo.split('/').slice(-2).join('/')
    passos.push(funcao ? `${funcao} (${curto}:${numero})` : `${curto}:${numero}`)
    if (passos.length >= quantos) break
  }
  return passos.length > 0 ? ` · ${passos.join(' ← ')}` : ''
}

export function descreverErro(err: unknown): string {
  if (!(err instanceof Error)) return String(err).slice(0, MAX)
  return `${err.message}${codigos(err)}${onde(err)}`.slice(0, MAX)
}
