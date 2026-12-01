import { createHash } from 'node:crypto'
import type { FastifyInstance } from 'fastify'
import { grupoDestino } from '../db/configuracao.js'
import { eventoProcessado, insertEvent } from '../db/events.js'
import { reservaGravada } from '../db/reservas.js'
import { impressaoDasMudancas, mudancasDaReserva } from '../domain/alteracao.js'
import { normalizeCheckin, isCheckinRealizado, isUnmapped, type CheckinEvent } from '../domain/checkin.js'
import { lerData } from '../domain/datas.js'
import { idReserva } from '../domain/reserva-id.js'
import { tratarEvento } from '../resumos/evento.js'
import { requireToken } from './auth.js'

const SOURCE = 'nova-reserva'

/**
 * Sufixo de status para a chave de deduplicação.
 *
 * O cancelamento chega com o MESMO id da reserva original. Sem isto, a segunda
 * mensagem seria descartada como duplicata e o grupo nunca saberia do
 * cancelamento. `confirmed` (e a ausência de status) não recebem sufixo, para
 * não invalidar as chaves já gravadas das reservas existentes.
 */
function statusSuffix(payload: unknown): string {
  if (payload === null || typeof payload !== 'object') return ''
  const status = (payload as Record<string, unknown>)['status']
  if (typeof status !== 'string') return ''
  const normalizado = status.trim().toLowerCase()
  if (normalizado === '' || normalizado === 'confirmed') return ''
  return `:${normalizado}`
}

/**
 * Sufixo de alteração: a reserva já está gravada e este payload muda algo operacional (data,
 * chalé, nº de hóspedes).
 *
 * A alteração chega com o MESMO id e o MESMO `status: confirmed` da reserva original, então sem
 * isto ela casava com a chave da original e era descartada como duplicata — o grupo não sabia
 * da troca de data e `checkin.reservas` ficava com a data velha (decisão do usuário,
 * 30/11/2026).
 *
 * **Payload que não muda nada continua com a chave nua**, e é isso que mantém intactas tanto a
 * deduplicação do reenvio idêntico do provedor quanto as chaves das reservas já gravadas em
 * produção. O hash leva o antes e o depois (ver `impressaoDasMudancas`).
 */
async function sufixoAlteracao(reservaId: string, evt: CheckinEvent): Promise<string> {
  // Sem data de check-in legível o evento nem chega a ser reserva (vai avulsa): deixar a chave
  // como era mantém esse caminho exatamente como estava.
  if (lerData(evt.checkIn) === undefined) return ''
  const gravada = await reservaGravada(reservaId)
  // Reserva cancelada que volta confirmada não é alteração: é reativação, e o caminho dela
  // (`statusAnterior !== 'confirmada'`, em `tratarEvento`) não mudou nesta versão.
  if (gravada === null || gravada.status !== 'confirmada') return ''
  const mudancas = mudancasDaReserva(gravada, evt)
  if (mudancas.length === 0) return ''
  const digest = createHash('sha256').update(impressaoDasMudancas(mudancas)).digest('hex')
  return `:alt:${digest.slice(0, 12)}`
}

async function resolveDedupeKey(
  payload: unknown,
  rawJson: string,
  evt: CheckinEvent,
): Promise<string> {
  if (payload !== null && typeof payload === 'object') {
    const id = idReserva(payload)
    if (id !== undefined) {
      // O check-in efetuado é um evento à parte da reserva, com o MESMO id. Sem um sufixo
      // próprio, um check-in cujo payload repete `status: confirmed` seria descartado como
      // duplicata da reserva e o grupo nunca saberia da chegada.
      if (isCheckinRealizado(evt)) return `${SOURCE}:${id}:checkin`
      const sufixo = statusSuffix(payload)
      return `${SOURCE}:${id}${sufixo !== '' ? sufixo : await sufixoAlteracao(id, evt)}`
    }
  }
  // O hash já cobre o corpo inteiro, status incluso — não precisa de sufixo.
  return `${SOURCE}:sha256:${createHash('sha256').update(rawJson).digest('hex')}`
}

export async function webhookRoutes(app: FastifyInstance) {
  app.post(
    '/webhooks/nova-reserva',
    { preHandler: requireToken },
    async (req, reply) => {
      const payload = req.body ?? {}
      const rawJson = JSON.stringify(payload)

      // Responder rápido é o ponto: o provedor não deve esperar o WhatsApp.
      const evt = normalizeCheckin(payload)
      const dedupeKey = await resolveDedupeKey(payload, rawJson, evt)
      const event = await insertEvent({ dedupeKey, source: SOURCE, rawPayload: rawJson })

      // Um evento já visto só é ignorado se de fato foi tratado (virou mensagem ou entrou na
      // reserva do resumo). Eventos gravados antes do grupo existir (`stored_no_target`)
      // ficariam presos como duplicados para sempre — aqui eles são recuperados no reenvio.
      if (event.isDuplicate && (await eventoProcessado(event.id))) {
        req.log.info({ dedupeKey, eventId: event.id }, 'evento duplicado, ignorado')
        return reply.code(200).send({ status: 'duplicate', eventId: event.id })
      }

      const resultado = await tratarEvento({
        eventId: event.id,
        reservaId: idReserva(payload),
        evt,
        destino: await grupoDestino(),
      })

      // Nenhum campo reconhecido significa mensagem crua no grupo — o sinal de
      // que `domain/checkin.ts` precisa ser ajustado ao payload real.
      if (isUnmapped(evt)) {
        req.log.warn(
          { eventId: event.id, dedupeKey, campos: Object.keys(payload as object) },
          'payload sem campos reconhecidos — ajuste normalizeCheckin (veja GET /events)',
        )
      }

      if (resultado.acao === 'sem_destino') {
        // O evento fica gravado; sem destino não há o que enfileirar.
        req.log.error(
          { eventId: event.id, motivo: resultado.motivo },
          'nenhum grupo do WhatsApp escolhido — evento salvo sem envio',
        )
        return reply.code(200).send({
          status: 'stored_no_target',
          eventId: event.id,
          hint: 'escolha o grupo na tela WhatsApp da plataforma',
        })
      }

      // Outra automação do PMS na mesma URL: sem id e sem data não há reserva para anunciar.
      // Fica no evento (GET /events) para auditoria; o grupo não recebe nada.
      if (resultado.acao === 'ignorado') {
        req.log.warn(
          { eventId: event.id, dedupeKey, motivo: resultado.motivo, campos: Object.keys(payload as object) },
          'evento não é reserva — guardado sem avisar o grupo',
        )
        return reply.code(200).send({ status: 'ignored', eventId: event.id, motivo: resultado.motivo })
      }

      if (resultado.acao === 'checkin') {
        req.log.info(
          { eventId: event.id, outboxId: resultado.outboxId, dedupeKey },
          'check-in efetuado avisado no grupo',
        )
        return reply.code(200).send({ status: 'checkin', eventId: event.id, outboxId: resultado.outboxId })
      }

      if (resultado.acao === 'alteracao') {
        req.log.info(
          { eventId: event.id, outboxId: resultado.outboxId, dedupeKey },
          'alteração de reserva avisada no grupo',
        )
        return reply.code(200).send({ status: 'updated', eventId: event.id, outboxId: resultado.outboxId })
      }

      if (resultado.acao === 'resumo') {
        req.log.info(
          { eventId: event.id, dedupeKey, motivo: resultado.motivo },
          'reserva guardada para o resumo diário',
        )
        return reply.code(200).send({ status: 'scheduled', eventId: event.id })
      }

      req.log.info(
        { eventId: event.id, outboxId: resultado.outboxId, dedupeKey, motivo: resultado.motivo, bytes: rawJson.length },
        'evento enfileirado',
      )
      return reply.code(200).send({ status: 'queued', eventId: event.id, outboxId: resultado.outboxId })
    },
  )
}
