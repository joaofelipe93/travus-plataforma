import '../helpers/setup.js'
import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import {
  impressaoDasMudancas,
  mudancasDaReserva,
  type ReservaGravada,
} from '../../src/domain/alteracao.js'
import { normalizeCheckin, type CheckinEvent } from '../../src/domain/checkin.js'

/** A reserva como o grupo já a conhece. */
const GRAVADA: ReservaGravada = {
  status: 'confirmada',
  checkIn: '2026-12-03',
  checkOut: '2026-12-06',
  imovel: 'Chalé 01',
  hospedes: 2,
}

function evento(partial: Partial<CheckinEvent> = {}): CheckinEvent {
  return { raw: {}, ...partial }
}

describe('mudancasDaReserva', () => {
  test('payload igual ao gravado não é mudança', () => {
    assert.deepEqual(
      mudancasDaReserva(
        GRAVADA,
        evento({ checkIn: '2026-12-03', checkOut: '2026-12-06', imovel: 'Chalé 01', hospedes: 2 }),
      ),
      [],
    )
  })

  test('estadia estendida: só a saída', () => {
    assert.deepEqual(
      mudancasDaReserva(
        GRAVADA,
        evento({ checkIn: '2026-12-03', checkOut: '2026-12-08', imovel: 'Chalé 01', hospedes: 2 }),
      ),
      [{ campo: 'saida', de: '2026-12-06', para: '2026-12-08' }],
    )
  })

  test('reserva remarcada: entrada e saída', () => {
    assert.deepEqual(
      mudancasDaReserva(GRAVADA, evento({ checkIn: '2026-12-10', checkOut: '2026-12-13' })),
      [
        { campo: 'entrada', de: '2026-12-03', para: '2026-12-10' },
        { campo: 'saida', de: '2026-12-06', para: '2026-12-13' },
      ],
    )
  })

  test('troca de chalé e de nº de hóspedes', () => {
    assert.deepEqual(
      mudancasDaReserva(GRAVADA, evento({ checkIn: '2026-12-03', imovel: 'Chalé 07', hospedes: 4 })),
      [
        { campo: 'imovel', de: 'Chalé 01', para: 'Chalé 07' },
        { campo: 'hospedes', de: '2', para: '4' },
      ],
    )
  })

  test('aceita a data no formato do provedor (dd/mm/aaaa)', () => {
    assert.deepEqual(
      mudancasDaReserva(GRAVADA, normalizeCheckin({ check_in: '03/12/2026', check_out: '08/12/2026' })),
      [{ campo: 'saida', de: '2026-12-06', para: '2026-12-08' }],
    )
  })

  test('campo que o evento não trouxe NÃO é mudança', () => {
    // Espelha o `coalesce` do upsert: payload mais enxuto (outra automação do PMS) não apaga o
    // que está gravado, então também não pode parecer que apagou.
    assert.deepEqual(mudancasDaReserva(GRAVADA, evento({ checkIn: '2026-12-03' })), [])
  })

  test('data ilegível não é mudança', () => {
    assert.deepEqual(
      mudancasDaReserva(GRAVADA, evento({ checkIn: '2026-12-03', checkOut: '31/02/2026' })),
      [],
    )
  })

  test('telefone, canal e nome do hóspede não disparam nada', () => {
    // Decisão do usuário (30/11/2026): correção de cadastro no PMS não vira mensagem no grupo.
    assert.deepEqual(
      mudancasDaReserva(
        GRAVADA,
        evento({
          checkIn: '2026-12-03',
          checkOut: '2026-12-06',
          imovel: 'Chalé 01',
          hospedes: 2,
          hospede: 'Outro Nome',
          telefone: '5511900009999',
          canal: 'booking',
        }),
      ),
      [],
    )
  })

  test('campo sem valor gravado aparece sem o "de"', () => {
    assert.deepEqual(
      mudancasDaReserva(
        { status: 'confirmada', checkIn: '2026-12-03' },
        evento({ checkIn: '2026-12-03', checkOut: '2026-12-06', hospedes: 3 }),
      ),
      [
        { campo: 'saida', de: undefined, para: '2026-12-06' },
        { campo: 'hospedes', de: undefined, para: '3' },
      ],
    )
  })

  test('nº de hóspedes fracionado é truncado antes de comparar', () => {
    // O provedor manda números como texto; `2` gravado e `2.0` recebido não é mudança.
    assert.deepEqual(
      mudancasDaReserva(GRAVADA, evento({ checkIn: '2026-12-03', hospedes: 2.4 })),
      [],
    )
  })
})

describe('impressaoDasMudancas', () => {
  test('leva o antes e o depois: ida e volta têm impressões diferentes', () => {
    // É o que impede que A→B→A perca a volta na deduplicação do webhook.
    const ida = mudancasDaReserva(GRAVADA, evento({ checkIn: '2026-12-03', checkOut: '2026-12-08' }))
    const volta = mudancasDaReserva(
      { ...GRAVADA, checkOut: '2026-12-08' },
      evento({ checkIn: '2026-12-03', checkOut: '2026-12-06' }),
    )
    assert.notEqual(impressaoDasMudancas(ida), impressaoDasMudancas(volta))
  })

  test('mesma alteração, mesma impressão', () => {
    const uma = mudancasDaReserva(GRAVADA, evento({ checkIn: '2026-12-03', checkOut: '2026-12-08' }))
    const outra = mudancasDaReserva(GRAVADA, normalizeCheckin({ check_in: '03/12/2026', check_out: '08/12/2026' }))
    assert.equal(impressaoDasMudancas(uma), impressaoDasMudancas(outra))
  })
})
