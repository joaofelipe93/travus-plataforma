/**
 * O que mudou numa reserva que o grupo já conhece (decisão do usuário, 30/11/2026).
 *
 * O PMS manda a alteração no MESMO webhook, com o MESMO id e o MESMO `status: confirmed` da
 * reserva original — então até aqui ela caía na deduplicação, o grupo nunca sabia da troca de
 * data e `checkin.reservas` ficava com a data velha (estragando também o resumo do dia).
 *
 * **Só estes quatro campos disparam aviso**: entrada, saída, imóvel e nº de hóspedes — o que
 * muda a operação. Nome do hóspede, telefone e canal mudam por correção no cadastro do PMS e
 * virariam barulho no grupo.
 */

import type { CheckinEvent } from './checkin.js'
import { lerData } from './datas.js'

/** A reserva como está gravada em `checkin.reservas` (só os campos que podem disparar aviso). */
export type ReservaGravada = {
  status: 'confirmada' | 'cancelada'
  checkIn: string
  checkOut?: string
  imovel?: string
  hospedes?: number
}

export type CampoAlterado = 'entrada' | 'saida' | 'imovel' | 'hospedes'

export type Mudanca = {
  campo: CampoAlterado
  /** Como estava. Ausente quando o campo não tinha valor gravado. */
  de?: string
  /** Como ficou. Datas em `AAAA-MM-DD`; quem formata para o grupo é o `template`. */
  para: string
}

/**
 * Compara a reserva gravada com o evento que acabou de chegar.
 *
 * **Campo que o evento não trouxe não é mudança.** Isso espelha o `coalesce` do upsert de
 * `aplicarReserva`: o PMS manda payloads de tamanhos diferentes por automação, e um evento mais
 * enxuto não apaga o que já estava gravado — logo também não pode parecer que apagou. O preço
 * é o mesmo do upsert: o provedor não consegue esvaziar um campo mandando-o vazio.
 */
export function mudancasDaReserva(gravada: ReservaGravada, evt: CheckinEvent): Mudanca[] {
  const mudancas: Mudanca[] = []

  const entrada = lerData(evt.checkIn)
  if (entrada !== undefined && entrada !== gravada.checkIn) {
    mudancas.push({ campo: 'entrada', de: gravada.checkIn, para: entrada })
  }

  const saida = lerData(evt.checkOut)
  if (saida !== undefined && saida !== gravada.checkOut) {
    mudancas.push({ campo: 'saida', de: gravada.checkOut, para: saida })
  }

  if (evt.imovel !== undefined && evt.imovel !== gravada.imovel) {
    mudancas.push({ campo: 'imovel', de: gravada.imovel, para: evt.imovel })
  }

  if (evt.hospedes !== undefined) {
    const hospedes = Math.trunc(evt.hospedes)
    if (hospedes !== gravada.hospedes) {
      mudancas.push({
        campo: 'hospedes',
        de: gravada.hospedes === undefined ? undefined : String(gravada.hospedes),
        para: String(hospedes),
      })
    }
  }

  return mudancas
}

/**
 * Impressão das mudanças, para a chave de deduplicação do webhook.
 *
 * Leva o **antes e o depois** de propósito: duas alterações que se alternam (A→B e depois B→A)
 * precisam de chaves diferentes, senão a volta ao valor antigo cairia como duplicata da ida.
 */
export function impressaoDasMudancas(mudancas: Mudanca[]): string {
  return mudancas.map((m) => `${m.campo}:${m.de ?? ''}>${m.para}`).join('|')
}
