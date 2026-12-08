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

/**
 * A mesma data sem o ano: `07/12`. Só os **resumos** usam (decisão do usuário, 07/12/2026): ali
 * a data é sempre hoje, amanhã ou dentro da janela de poucos dias, e o ano é ruído numa mensagem
 * que se lê de relance. A mensagem avulsa e o "o que mudou" da alteração continuam com o ano,
 * porque uma reserva pode ser de qualquer mês — inclusive do ano seguinte.
 */
function formatDateCurta(value: string | undefined): string | undefined {
  const completa = formatDate(value)
  if (!completa) return completa
  const match = /^(\d{2})\/(\d{2})\/\d{4}$/.exec(completa)
  return match ? `${match[1]}/${match[2]}` : completa
}

/** `booking` → `Booking`. O provedor manda o canal em minúscula. */
function capitalizar(value: string): string {
  return value.charAt(0).toUpperCase() + value.slice(1)
}

/** `👥 2 hóspedes`, `👥 1 hóspede`. */
function quantosHospedes(n: number): string {
  return `👥 ${n} ${n === 1 ? 'hóspede' : 'hóspedes'}`
}

/** `· 2 chegadas` para o título do resumo: o total que se bate o olho e já sabe o dia. */
function contagem(n: number): string {
  return `· ${n} ${n === 1 ? 'chegada' : 'chegadas'}`
}

/**
 * O bloco de uma reserva (imóvel, estadia, quem chega), igual na mensagem avulsa e em cada item
 * dos resumos de hoje e de amanhã.
 *
 * São **três linhas**, não uma por campo (decisão do usuário, 07/12/2026: "melhorar a
 * visibilidade das informações destacando cada informação"). A agrupação não é estética — é o
 * que se lê junto:
 *
 *   🏠 *Chalé 03*                                    ← onde (em negrito: é como se acha a reserva)
 *   📅 11/09 → 13/09 · 👥 2 hóspedes                 ← quando e quantos
 *   👤 *Fulano de Tal* · ☎️ 5511900000001 · 🌐 Airbnb  ← quem chega e como falar com ele
 *
 * Antes era uma linha por campo (seis linhas por reserva), o que fazia um resumo de cinco
 * reservas virar uma parede de texto no grupo. Negrito é o único "destaque" que o WhatsApp dá
 * (não há cor), e ele fica reservado ao imóvel e ao nome do hóspede.
 *
 * Campo que não veio não aparece, e linha que ficaria vazia não sai.
 */
export function linhasReserva(
  evt: CheckinEvent,
  opcoes: { datasCurtas?: boolean } = {},
): string[] {
  const data = opcoes.datasCurtas ? formatDateCurta : formatDate
  const linhas: string[] = []

  if (evt.imovel) linhas.push(`🏠 *${evt.imovel}*`)

  const estadia: string[] = []
  const checkIn = data(evt.checkIn)
  const checkOut = data(evt.checkOut)
  // Check-out sozinho não vira linha: sem a entrada ele não diz nada ao grupo.
  if (checkIn && checkOut) estadia.push(`📅 ${checkIn} → ${checkOut}`)
  else if (checkIn) estadia.push(`📅 ${checkIn}`)
  if (evt.hospedes !== undefined) estadia.push(quantosHospedes(evt.hospedes))
  if (estadia.length > 0) linhas.push(estadia.join(' · '))

  const contato: string[] = []
  if (evt.hospede) contato.push(`👤 *${evt.hospede}*`)
  if (evt.telefone) contato.push(`☎️ ${evt.telefone}`)
  if (evt.canal) contato.push(`🌐 ${capitalizar(evt.canal)}`)
  if (contato.length > 0) linhas.push(contato.join(' · '))

  return linhas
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
 * só, um bloco de três linhas por reserva separado por linha em branco. Sem reservas não há
 * resumo (quem chama não envia nada), e aí o título sai sem a contagem.
 *
 * Estes dois resumos são os **operacionais** — quem chega hoje, para onde, com quantas pessoas e
 * que telefone —, então nada é omitido: o que mudou foi a arrumação das linhas.
 */
export function formatResumo(tipo: 'hoje' | 'amanha', reservas: CheckinEvent[]): string {
  const base =
    tipo === 'amanha' ? '✅ *Reservas Confirmadas para Amanhã*' : '✅ *Reservas Confirmadas para Hoje*'
  const titulo = reservas.length > 0 ? `${base} ${contagem(reservas.length)}` : base
  const blocos = reservas.map((r) => linhasReserva(r, { datasCurtas: true }).join('\n'))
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
 * Uma reserva futura em **uma linha**: `🏠 *Chalé 03* · Fulano de Tal · 👥 2`.
 *
 * Fora dela ficam, de propósito, a estadia completa, o canal e o telefone (decisão do usuário,
 * 07/12/2026). O resumo das futuras serve para **planejar** — saber que dia tem chegada, em que
 * imóvel e para quantas pessoas; o telefone e o canal importam no dia, e aí já vêm no resumo de
 * hoje e no de amanhã (e estão sempre na tela de Reservas). A data de entrada não se repete na
 * linha porque ela é o cabeçalho do grupo de dias.
 *
 * O nome do hóspede fica **sem negrito** aqui: num resumo de muitos dias, negrito em tudo não
 * destaca nada, e o que a pessoa procura primeiro é o imóvel.
 */
function linhaDaFutura(evt: CheckinEvent): string {
  const partes: string[] = []
  if (evt.imovel) partes.push(`🏠 *${evt.imovel}*`)
  if (evt.hospede) partes.push(evt.hospede)
  if (evt.hospedes !== undefined) partes.push(`👥 ${evt.hospedes}`)
  // Reserva de `checkin.reservas` sempre tem data, mas imóvel e hóspede são opcionais: uma linha
  // vazia no meio do resumo seria pior que dizer que a reserva está sem detalhes.
  if (partes.length === 0) return '🏠 _reserva sem detalhes_'
  return partes.join(' · ')
}

/**
 * Resumo das reservas futuras (decisão do usuário, 30/11/2026): uma mensagem por dia com os
 * próximos check-ins agrupados por data, para a operação não depender de olhar só a véspera.
 *
 * **Hoje e amanhã ficam fora**: eles têm resumo próprio, e repeti-los aqui mandaria a mesma
 * reserva duas vezes no mesmo dia. Dia sem reserva simplesmente não aparece; sem nenhuma
 * reserva na janela não há mensagem (quem chama não envia nada).
 *
 * As reservas do mesmo dia vêm **coladas**, uma por linha, com a linha em branco separando um
 * dia do outro: é o que faz o bloco de cada dia ser lido como um bloco.
 *
 * `reservas` precisa vir ordenada por data (é o que `reservasConfirmadasEntre` faz).
 */
export function formatResumoFuturas(reservas: CheckinEvent[], dias: number): string {
  const titulo = `📆 *Próximas Reservas — ${dias} dias*`
  if (reservas.length === 0) return titulo

  const blocos: string[] = []
  let diaAtual: string | undefined
  let bloco: string[] = []
  for (const reserva of reservas) {
    if (reserva.checkIn !== diaAtual) {
      if (bloco.length > 0) blocos.push(bloco.join('\n'))
      diaAtual = reserva.checkIn
      // Só vem de `checkin.reservas`, onde check_in é NOT NULL; o tipo é que admite ausência.
      bloco = diaAtual === undefined ? [] : [`*${rotuloDoDia(diaAtual)}*`]
    }
    bloco.push(linhaDaFutura(reserva))
  }
  if (bloco.length > 0) blocos.push(bloco.join('\n'))

  return [`${titulo} ${contagem(reservas.length)}`, ...blocos].join('\n\n')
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
 * (decisão do usuário, 30/11/2026). Mostrar o antes e o depois é o ponto — "📅 saída: 06/12/2026
 * → *08/12/2026*" diz numa linha que a estadia foi estendida.
 *
 * Aqui as datas levam o ano, nas duas partes: uma alteração pode empurrar a reserva para o mês
 * ou o ano seguinte, e é justo esse o caso em que o grupo precisa ver a diferença sem dúvida.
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
