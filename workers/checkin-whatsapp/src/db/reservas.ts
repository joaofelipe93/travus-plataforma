import type { ReservaGravada } from '../domain/alteracao.js'
import type { CheckinEvent } from '../domain/checkin.js'
import type { TipoResumo } from '../domain/template.js'
import { pool, type Executor } from './index.js'

export type StatusReserva = 'confirmada' | 'cancelada'

export type ReservaAplicada = {
  /** Status antes deste evento; null se a reserva é nova. */
  statusAnterior: StatusReserva | null
  /**
   * A reserva como estava gravada antes deste evento; null se ela é nova. É com ela que se
   * descobre o que o evento mudou (`mudancasDaReserva`) — depois do upsert não há mais como.
   */
  anterior: ReservaGravada | null
  /** False quando um evento mais novo da mesma reserva já tinha sido aplicado. */
  aplicada: boolean
}

/** Colunas da reserva que a comparação de alteração usa, como texto (nunca `Date` local). */
const COLUNAS_GRAVADA = `status, check_in::text AS check_in, check_out::text AS check_out, imovel, hospedes`

type LinhaGravada = {
  status: StatusReserva
  check_in: string
  check_out: string | null
  imovel: string | null
  hospedes: number | null
}

function paraGravada(linha: LinhaGravada): ReservaGravada {
  return {
    status: linha.status,
    checkIn: linha.check_in,
    checkOut: linha.check_out ?? undefined,
    imovel: linha.imovel ?? undefined,
    hospedes: linha.hospedes ?? undefined,
  }
}

/**
 * A reserva gravada, ou null se o id nunca foi visto. O webhook lê antes de inserir o evento:
 * é o que diz se o payload que chegou é uma ALTERAÇÃO (e por isso precisa de chave de
 * deduplicação própria) ou o mesmo de sempre.
 */
export async function reservaGravada(reservaId: string): Promise<ReservaGravada | null> {
  const { rows } = await pool.query<LinhaGravada>(
    `SELECT ${COLUNAS_GRAVADA} FROM checkin.reservas WHERE reserva_id = $1`,
    [reservaId],
  )
  return rows[0] ? paraGravada(rows[0]) : null
}

/**
 * Grava a situação da reserva vinda de um evento. Um evento mais antigo que o último aplicado
 * (reprocessamento fora de ordem) não sobrescreve: o cancelamento não volta a ser confirmação.
 */
export async function aplicarReserva(
  db: Executor,
  input: {
    reservaId: string
    status: StatusReserva
    checkIn: string
    checkOut?: string
    evt: CheckinEvent
    eventId: number
  },
): Promise<ReservaAplicada> {
  const anterior = await db.query<LinhaGravada>(
    `SELECT ${COLUNAS_GRAVADA} FROM checkin.reservas WHERE reserva_id = $1`,
    [input.reservaId],
  )
  const { rowCount } = await db.query(
    `INSERT INTO checkin.reservas
       (reserva_id, status, check_in, check_out, imovel, hospede, hospedes, canal, telefone, ultimo_evento_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
     ON CONFLICT (reserva_id) DO UPDATE
       -- Situação e data vêm sempre do evento novo; o RESTO é coalesce de propósito: um evento
       -- mais enxuto que o anterior (o PMS manda payloads diferentes por automação) não pode
       -- apagar check-out, telefone, canal nem hóspede já gravados. O preço é que o provedor não
       -- consegue esvaziar um campo mandando-o vazio — trocar um valor por outro funciona.
       SET status = excluded.status, check_in = excluded.check_in,
           check_out = coalesce(excluded.check_out, checkin.reservas.check_out),
           imovel = coalesce(excluded.imovel, checkin.reservas.imovel),
           hospede = coalesce(excluded.hospede, checkin.reservas.hospede),
           hospedes = coalesce(excluded.hospedes, checkin.reservas.hospedes),
           canal = coalesce(excluded.canal, checkin.reservas.canal),
           telefone = coalesce(excluded.telefone, checkin.reservas.telefone),
           ultimo_evento_id = excluded.ultimo_evento_id, atualizada_em = now()
       WHERE checkin.reservas.ultimo_evento_id < excluded.ultimo_evento_id`,
    [
      input.reservaId,
      input.status,
      input.checkIn,
      input.checkOut ?? null,
      input.evt.imovel ?? null,
      input.evt.hospede ?? null,
      input.evt.hospedes === undefined ? null : Math.trunc(input.evt.hospedes),
      input.evt.canal ?? null,
      input.evt.telefone ?? null,
      input.eventId,
    ],
  )
  const linhaAnterior = anterior.rows[0]
  return {
    statusAnterior: linhaAnterior?.status ?? null,
    anterior: linhaAnterior ? paraGravada(linhaAnterior) : null,
    aplicada: (rowCount ?? 0) > 0,
  }
}

/**
 * True se algum resumo (de hoje ou da véspera) já foi montado para este dia de check-in.
 *
 * `tipo` filtrado de propósito: em `futuras` a coluna `data` é o dia em que o resumo SAIU, não
 * um dia de check-in (ver a migração 00028). Sem o filtro, o resumo de futuras de hoje faria
 * toda reserva com check-in hoje parecer atrasada e virar mensagem avulsa.
 */
export async function resumoJaMontado(db: Executor, data: string): Promise<boolean> {
  const { rowCount } = await db.query(
    `SELECT 1 FROM checkin.resumos WHERE data = $1 AND tipo IN ('hoje', 'amanha') LIMIT 1`,
    [data],
  )
  return (rowCount ?? 0) > 0
}

type LinhaReserva = {
  imovel: string | null
  hospede: string | null
  hospedes: number | null
  canal: string | null
  telefone: string | null
  check_in: string
  check_out: string | null
}

// Datas como texto: o pg converteria `date` num Date no fuso do processo.
const COLUNAS_RESERVA = `imovel, hospede, hospedes, canal, telefone,
            check_in::text AS check_in, check_out::text AS check_out`

function paraEvento(r: LinhaReserva): CheckinEvent {
  return {
    imovel: r.imovel ?? undefined,
    hospede: r.hospede ?? undefined,
    hospedes: r.hospedes ?? undefined,
    canal: r.canal ?? undefined,
    telefone: r.telefone ?? undefined,
    checkIn: r.check_in,
    checkOut: r.check_out ?? undefined,
    raw: {},
  }
}

/** Reservas confirmadas com check-in no dia, em ordem de chalé e hóspede, prontas para o texto. */
export async function reservasConfirmadasPara(db: Executor, data: string): Promise<CheckinEvent[]> {
  const { rows } = await db.query<LinhaReserva>(
    `SELECT ${COLUNAS_RESERVA}
     FROM checkin.reservas
     WHERE status = 'confirmada' AND check_in = $1
     ORDER BY imovel NULLS LAST, hospede NULLS LAST, id`,
    [data],
  )
  return rows.map(paraEvento)
}

/**
 * Reservas confirmadas com check-in entre duas datas (inclusive), **em ordem de dia** e, dentro
 * do dia, de chalé e hóspede: é o resumo das futuras, que agrupa por data na mensagem.
 */
export async function reservasConfirmadasEntre(
  db: Executor,
  de: string,
  ate: string,
): Promise<CheckinEvent[]> {
  const { rows } = await db.query<LinhaReserva>(
    `SELECT ${COLUNAS_RESERVA}
     FROM checkin.reservas
     WHERE status = 'confirmada' AND check_in >= $1 AND check_in <= $2
     ORDER BY check_in, imovel NULLS LAST, hospede NULLS LAST, id`,
    [de, ate],
  )
  return rows.map(paraEvento)
}

/** Registra o resumo; null se ele já existia (outro ciclo montou antes). */
export async function registrarResumo(
  db: Executor,
  tipo: TipoResumo,
  data: string,
  reservas: number,
): Promise<number | null> {
  const { rows } = await db.query<{ id: number }>(
    `INSERT INTO checkin.resumos (tipo, data, reservas) VALUES ($1, $2, $3)
     ON CONFLICT (tipo, data) DO NOTHING
     RETURNING id`,
    [tipo, data, reservas],
  )
  return rows[0]?.id ?? null
}

export async function resumoExiste(tipo: TipoResumo, data: string): Promise<boolean> {
  const { rowCount } = await pool.query(
    `SELECT 1 FROM checkin.resumos WHERE tipo = $1 AND data = $2`,
    [tipo, data],
  )
  return (rowCount ?? 0) > 0
}

/** Quantas reservas já estão na tabela (vazia = preencher com os eventos antigos). */
export async function contaReservas(): Promise<number> {
  const { rows } = await pool.query<{ n: number }>(`SELECT count(*) AS n FROM checkin.reservas`)
  return rows[0]?.n ?? 0
}
