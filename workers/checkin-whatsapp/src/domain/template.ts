import type { CampoAlterado, Mudanca } from './alteracao.js'
import { isCancelamento, isCheckinRealizado, isUnmapped, type CheckinEvent } from './checkin.js'

/** ISO ou yyyy-mm-dd → dd/mm/aaaa. Qualquer outro formato passa intacto. */
function formatDate(value: string | undefined): string | undefined {
  if (!value) return undefined
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(value)
  if (!match) return value
  const [, year, month, day] = match
  return `${day}/${month}/${year}`
}

/** `booking` → `Booking`. O provedor manda o canal em minúscula. */
function capitalizar(value: string): string {
  return value.charAt(0).toUpperCase() + value.slice(1)
}

/**
 * O bloco de uma reserva (chalé, datas, hóspede…), igual na mensagem avulsa e em cada item do
 * resumo diário. Campo que não veio não aparece.
 */
export function linhasReserva(evt: CheckinEvent): string[] {
  const lines: string[] = []

  if (evt.imovel) lines.push(`🏠 ${evt.imovel}`)

  const checkIn = formatDate(evt.checkIn)
  const checkOut = formatDate(evt.checkOut)
  if (checkIn && checkOut) lines.push(`📅 ${checkIn} → ${checkOut}`)
  else if (checkIn) lines.push(`📅 ${checkIn}`)

  if (evt.hospede) lines.push(`👤 ${evt.hospede}`)

  if (evt.hospedes !== undefined) {
    lines.push(`👥 ${evt.hospedes} ${evt.hospedes === 1 ? 'hóspede' : 'hóspedes'}`)
  }
  if (evt.canal) lines.push(`🌐 ${capitalizar(evt.canal)}`)
  if (evt.telefone) lines.push(`☎️ ${evt.telefone}`)

  return lines
}

export function formatCheckinMessage(evt: CheckinEvent): string {
  // Mesmo webhook, três eventos: o título é o que separa um do outro no grupo.
  const titulo = isCancelamento(evt)
    ? '❌ *Cancelamento de Reserva*'
    : isCheckinRealizado(evt)
      ? '🛎️ *Check-in realizado*'
      : '✅ *Nova Reserva Realizada*'

  const cabecalho = [titulo, '']
  const lines = linhasReserva(evt)

  // Sem o JSON cru anexado, esta linha passa a ser o único sinal no grupo de
  // que chegou um formato desconhecido — o payload continua inteiro no banco.
  if (isUnmapped(evt)) {
    // Só separa do que veio acima se houver algo acima: num payload totalmente
    // desconhecido a lista está vazia e a linha em branco sobraria.
    if (lines.length > 0) lines.push('')
    lines.push(
      '⚠️ _Formato não reconhecido: nenhum campo conhecido foi encontrado._',
      '_O payload está salvo — veja `GET /events`._',
    )
  }

  return [...cabecalho, ...lines].join('\n')
}

export type TipoResumo = 'hoje' | 'amanha' | 'futuras'

/**
 * Resumo diário (issue #17): todas as reservas confirmadas com check-in no dia, numa mensagem
 * só, um bloco por reserva separado por linha em branco. Sem reservas não há resumo (quem
 * chama não envia nada).
 */
export function formatResumo(tipo: 'hoje' | 'amanha', reservas: CheckinEvent[]): string {
  const titulo =
    tipo === 'amanha' ? '✅ *Reservas Confirmadas para Amanhã*' : '✅ *Reservas Confirmadas para Hoje*'
  const blocos = reservas.map((r) => linhasReserva(r).join('\n'))
  return [titulo, ...blocos].join('\n\n')
}

/** `AAAA-MM-DD` → `Qui 03/12`, o cabeçalho de cada dia no resumo das futuras. */
function rotuloDoDia(data: string): string {
  // Meio-dia em UTC e `timeZone: 'UTC'`: a data é só texto, e qualquer conversão para o fuso
  // do processo poderia mostrar o dia anterior.
  const semana = new Intl.DateTimeFormat('pt-BR', {
    weekday: 'short',
    timeZone: 'UTC',
  }).format(new Date(`${data}T12:00:00Z`))
  return `${capitalizar(semana.replace('.', ''))} ${data.slice(8, 10)}/${data.slice(5, 7)}`
}

/**
 * Resumo das reservas futuras (decisão do usuário, 30/11/2026): uma mensagem por dia com os
 * próximos check-ins agrupados por data, para a operação não depender de olhar só a véspera.
 *
 * **Hoje e amanhã ficam fora**: eles têm resumo próprio, e repeti-los aqui mandaria a mesma
 * reserva duas vezes no mesmo dia. Dia sem reserva simplesmente não aparece; sem nenhuma
 * reserva na janela não há mensagem (quem chama não envia nada).
 *
 * `reservas` precisa vir ordenada por data (é o que `reservasConfirmadasEntre` faz).
 */
export function formatResumoFuturas(reservas: CheckinEvent[], dias: number): string {
  const partes = [`📆 *Próximas Reservas — ${dias} dias*`]
  let diaAtual: string | undefined
  for (const reserva of reservas) {
    if (reserva.checkIn !== diaAtual) {
      diaAtual = reserva.checkIn
      // Só vem de `checkin.reservas`, onde check_in é NOT NULL; o tipo é que admite ausência.
      if (diaAtual !== undefined) partes.push(`*${rotuloDoDia(diaAtual)}*`)
    }
    partes.push(linhasReserva(reserva).join('\n'))
  }
  return partes.join('\n\n')
}

const ROTULO_DO_CAMPO: Record<CampoAlterado, string> = {
  entrada: '📅 entrada',
  saida: '📅 saída',
  imovel: '🏠 imóvel',
  hospedes: '👥 hóspedes',
}

/** Valor de uma mudança como ele vai para o grupo (datas em dd/mm/aaaa). */
function valorDaMudanca(campo: CampoAlterado, valor: string | undefined): string {
  if (valor === undefined) return '—'
  return campo === 'entrada' || campo === 'saida' ? (formatDate(valor) ?? valor) : valor
}

/**
 * Alteração de uma reserva que o grupo já conhece: a reserva como ficou, e embaixo o que mudou
 * (decisão do usuário, 30/11/2026). Mostrar o antes e o depois é o ponto — "📅 saída: 06/12 →
 * *08/12*" diz numa linha que a estadia foi estendida.
 */
export function formatAlteracaoMessage(evt: CheckinEvent, mudancas: Mudanca[]): string {
  const linhas = ['🔄 *Alteração de Reserva*', '', ...linhasReserva(evt)]
  if (mudancas.length > 0) {
    linhas.push('', '*O que mudou:*')
    for (const m of mudancas) {
      const de = valorDaMudanca(m.campo, m.de)
      const para = valorDaMudanca(m.campo, m.para)
      linhas.push(`${ROTULO_DO_CAMPO[m.campo]}: ${de} → *${para}*`)
    }
  }
  return linhas.join('\n')
}
