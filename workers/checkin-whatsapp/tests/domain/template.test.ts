import '../helpers/setup.js'
import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import {
  formatAlteracaoMessage,
  formatCheckinMessage,
  formatResumo,
  formatResumoFuturas,
} from '../../src/domain/template.js'
import { mudancasDaReserva, type ReservaGravada } from '../../src/domain/alteracao.js'
import { normalizeCheckin, type CheckinEvent } from '../../src/domain/checkin.js'

function evento(partial: Partial<CheckinEvent> = {}): CheckinEvent {
  return { raw: {}, ...partial }
}

describe('formatCheckinMessage', () => {
  test('monta a mensagem completa na ordem esperada', () => {
    const msg = formatCheckinMessage(
      normalizeCheckin({
        id: 'RES-001',
        guest: { name: 'João Silva' },
        listing: { name: 'Apto 302' },
        check_in: '2026-08-27',
        check_out: '2026-08-30',
        guests: 2,
        channel: 'Airbnb',
        guest_phone: '+55 11 90000 0000',
      }),
    )

    // Três linhas por reserva (decisão do usuário, 07/12/2026): onde, quando/quantos, quem.
    // Negrito só no imóvel e no nome — é o que se procura no grupo.
    const linhas = msg.split('\n')
    assert.equal(linhas[0], '✅ *Nova Reserva Realizada*')
    assert.equal(linhas[1], '')
    assert.equal(linhas[2], '🏠 *Apto 302*')
    assert.equal(linhas[3], '📅 27/08/2026 → 30/08/2026 · 👥 2 hóspedes')
    assert.equal(linhas[4], '👤 *João Silva* · ☎️ +55 11 90000 0000 · 🌐 Airbnb')
    assert.equal(linhas.length, 5, 'nada além disso — o payload cru não vai mais na mensagem')
  })

  test('payload real do provedor: todos os campos pedidos aparecem', () => {
    // Fixture capturada em produção (dados trocados por fictícios).
    const msg = formatCheckinMessage(
      normalizeCheckin({
        guest_name: 'Fulano de Tal',
        guest_email: 'fulano@guest.booking.com',
        guest_phone: '+55 11 90000 1234',
        property_name: 'Chalé 01',
        check_in: '26/10/2026',
        check_out: '28/10/2026',
        nights: '2',
        guests: '2',
        total_price: '420,00',
        channel: 'booking',
        status: 'confirmed',
        cancellation_reason: '',
        booking_uuid: '0a0b0c0d-0000-4000-8000-000000000001',
        property_uuid: '0a0b0c0d-0000-4000-8000-000000000002',
        fnrh_precheckin_link: '',
        _workflow_id: 38,
        _workflow_execution_id: 968,
      }),
    )

    assert.equal(
      msg,
      [
        '✅ *Nova Reserva Realizada*',
        '',
        '🏠 *Chalé 01*',
        '📅 26/10/2026 → 28/10/2026 · 👥 2 hóspedes',
        '👤 *Fulano de Tal* · ☎️ +55 11 90000 1234 · 🌐 Booking',
      ].join('\n'),
    )
  })

  test('não vaza campos que não foram pedidos na mensagem', () => {
    const msg = formatCheckinMessage(
      normalizeCheckin({
        guest_name: 'Fulano',
        guest_email: 'fulano@guest.booking.com',
        total_price: '420,00',
        booking_uuid: '0a0b0c0d-0000-4000-8000-000000000001',
        property_uuid: '0a0b0c0d-0000-4000-8000-000000000002',
      }),
    )

    // E-mail, valor e UUIDs ficam no banco, não no grupo.
    assert.doesNotMatch(msg, /guest\.booking\.com/)
    assert.doesNotMatch(msg, /420/)
    assert.doesNotMatch(msg, /0a0b0c0d-0000-4000-8000-000000000001/)
    assert.doesNotMatch(msg, /0a0b0c0d-0000-4000-8000-000000000002/)
  })

  test('cancelamento (issue #9) troca o título e mantém os campos', () => {
    const msg = formatCheckinMessage(
      normalizeCheckin({
        guest_name: 'Fulano de Tal',
        guest_phone: '+55 11 90000 1234',
        property_name: 'Chalé 01',
        check_in: '26/10/2026',
        check_out: '28/10/2026',
        guests: '2',
        channel: 'booking',
        status: 'cancelled',
        cancellation_reason: 'Cancelado pelo hóspede',
        booking_uuid: '0a0b0c0d-0000-4000-8000-000000000001',
      }),
    )

    assert.equal(
      msg,
      [
        '❌ *Cancelamento de Reserva*',
        '',
        '🏠 *Chalé 01*',
        '📅 26/10/2026 → 28/10/2026 · 👥 2 hóspedes',
        '👤 *Fulano de Tal* · ☎️ +55 11 90000 1234 · 🌐 Booking',
      ].join('\n'),
    )
  })

  test('grafias de cancelamento e o motivo isolado', () => {
    const comStatus = (status: string) =>
      formatCheckinMessage(normalizeCheckin({ guest_name: 'Ana', status }))

    for (const s of ['cancelled', 'canceled', 'Cancelado', 'CANCELADA', ' cancelled ']) {
      assert.match(comStatus(s), /❌ \*Cancelamento de Reserva\*/, `status: ${s}`)
    }
    for (const s of ['confirmed', 'pending', '']) {
      assert.match(comStatus(s), /✅ \*Nova Reserva Realizada\*/, `status: ${s}`)
    }

    // Motivo preenchido basta, mesmo com status que não conhecemos.
    assert.match(
      formatCheckinMessage(
        normalizeCheckin({ guest_name: 'Ana', status: 'xpto', cancellation_reason: 'No-show' }),
      ),
      /❌ \*Cancelamento de Reserva\*/,
    )
    // `cancellation_reason` vazio não pode virar cancelamento.
    assert.match(
      formatCheckinMessage(
        normalizeCheckin({ guest_name: 'Ana', status: 'confirmed', cancellation_reason: '' }),
      ),
      /✅ \*Nova Reserva Realizada\*/,
    )
  })

  test('o motivo do cancelamento não vai para o grupo', () => {
    const msg = formatCheckinMessage(
      normalizeCheckin({ guest_name: 'Ana', status: 'cancelled', cancellation_reason: 'Motivo sigiloso' }),
    )
    assert.doesNotMatch(msg, /Motivo sigiloso/)
  })

  test('canal em minúscula sai capitalizado', () => {
    assert.match(formatCheckinMessage(normalizeCheckin({ channel: 'booking' })), /🌐 Booking/)
    assert.match(formatCheckinMessage(normalizeCheckin({ channel: 'Airbnb' })), /🌐 Airbnb/)
  })

  test('converte yyyy-mm-dd para dd/mm/aaaa', () => {
    const msg = formatCheckinMessage(evento({ checkIn: '2026-08-27' }))
    assert.match(msg, /📅 27\/08\/2026/)
  })

  test('aceita ISO completo, usando só a data', () => {
    const msg = formatCheckinMessage(evento({ checkIn: '2026-08-27T14:30:00.000Z' }))
    assert.match(msg, /📅 27\/08\/2026/)
  })

  test('deixa passar formato desconhecido sem tentar converter', () => {
    const msg = formatCheckinMessage(evento({ checkIn: 'sexta-feira à tarde' }))
    assert.match(msg, /📅 sexta-feira à tarde/)
  })

  test('sem check-out, mostra apenas a data de entrada', () => {
    const msg = formatCheckinMessage(evento({ checkIn: '2026-08-27' }))
    assert.match(msg, /📅 27\/08\/2026$/m)
    assert.doesNotMatch(msg, /→/)
  })

  test('check-out sozinho não gera linha de data', () => {
    // Documenta o comportamento atual: a data de saída só aparece acompanhada
    // da entrada. Um check-out isolado não faz sentido para o grupo.
    const msg = formatCheckinMessage(evento({ checkOut: '2026-08-30' }))
    assert.doesNotMatch(msg, /📅/)
  })

  test('concorda o plural de hóspede', () => {
    assert.match(formatCheckinMessage(evento({ hospedes: 1 })), /👥 1 hóspede$/m)
    assert.match(formatCheckinMessage(evento({ hospedes: 2 })), /👥 2 hóspedes$/m)
    assert.match(formatCheckinMessage(evento({ hospedes: 0 })), /👥 0 hóspedes$/m)
  })

  test('omite as linhas dos campos ausentes', () => {
    const msg = formatCheckinMessage(evento({ hospede: 'Ana' }))
    assert.match(msg, /👤 \*Ana\*/)
    for (const emoji of ['🏠', '📅', '👥', '🔖', '🌐']) {
      assert.equal(msg.includes(emoji), false, `não deveria conter ${emoji}`)
    }
  })

  test('avisa quando o formato não foi reconhecido', () => {
    const msg = formatCheckinMessage(normalizeCheckin({ foo: 'bar' }))
    assert.match(msg, /⚠️ _Formato não reconhecido/)
    assert.match(msg, /GET \/events/)
  })

  test('o aviso de formato desconhecido não deixa linha em branco sobrando', () => {
    const linhas = formatCheckinMessage(normalizeCheckin({ foo: 'bar' })).split('\n')
    // cabeçalho, separador, aviso, ponteiro para /events — nada a mais.
    assert.equal(linhas.length, 4)
    assert.equal(linhas[2]?.startsWith('⚠️'), true)
  })

  test('não avisa quando algum campo-âncora foi reconhecido', () => {
    const msg = formatCheckinMessage(normalizeCheckin({ guest_name: 'Ana' }))
    assert.doesNotMatch(msg, /não reconhecido/)
  })

  test('o payload cru não vai mais anexado na mensagem', () => {
    const msg = formatCheckinMessage(normalizeCheckin({ id: 'RES-9', nested: { a: 1 } }))
    assert.doesNotMatch(msg, /_payload:_/)
    assert.doesNotMatch(msg, /```/)
    assert.doesNotMatch(msg, /RES-9/)
  })

  test('payload gigante não infla a mensagem', () => {
    const raw = { itens: Array.from({ length: 500 }, (_, i) => `item-${i}`) }
    const msg = formatCheckinMessage(normalizeCheckin(raw))
    // Antes o JSON cru ia junto e precisava ser truncado em 1500 caracteres;
    // agora o tamanho não depende mais do payload.
    assert.ok(JSON.stringify(raw).length > 1500)
    assert.ok(msg.length < 300, `mensagem ficou com ${msg.length} caracteres`)
    assert.doesNotMatch(msg, /truncado/)
  })

  test('payload null vira mensagem, não exceção', () => {
    const msg = formatCheckinMessage(normalizeCheckin(null))
    assert.match(msg, /✅ \*Nova Reserva Realizada\*/)
  })

  test('raw undefined vira mensagem, não exceção', () => {
    // Antes isto estourava: JSON.stringify(undefined) devolve undefined e a
    // truncagem quebrava em `text.length`. Sem o bloco de payload, não há mais
    // como chegar lá.
    const msg = formatCheckinMessage({ raw: undefined })
    assert.match(msg, /✅ \*Nova Reserva Realizada\*/)
  })
})

describe('formatResumo', () => {
  // Formato da issue #17, rearrumado em 07/12/2026: um título **com a contagem** e um bloco de
  // três linhas por reserva, separados por linha em branco. Datas sem o ano (é hoje ou amanhã).
  const reservas: CheckinEvent[] = [
    evento({
      imovel: 'Chalé 03',
      checkIn: '2026-09-11',
      checkOut: '2026-09-13',
      hospede: 'Fulano de Tal',
      hospedes: 2,
      canal: 'airbnb',
      telefone: '5511900000001',
    }),
    evento({
      imovel: 'Chalé 02',
      checkIn: '2026-09-11',
      checkOut: '2026-09-14',
      hospede: 'Beltrana Souza',
      hospedes: 1,
      canal: 'booking',
      telefone: '5511900000002',
    }),
  ]

  test('para amanhã', () => {
    assert.equal(
      formatResumo('amanha', reservas),
      [
        '✅ *Reservas Confirmadas para Amanhã* · 2 chegadas',
        '',
        '🏠 *Chalé 03*',
        '📅 11/09 → 13/09 · 👥 2 hóspedes',
        '👤 *Fulano de Tal* · ☎️ 5511900000001 · 🌐 Airbnb',
        '',
        '🏠 *Chalé 02*',
        '📅 11/09 → 14/09 · 👥 1 hóspede',
        '👤 *Beltrana Souza* · ☎️ 5511900000002 · 🌐 Booking',
      ].join('\n'),
    )
  })

  test('para hoje muda só o título', () => {
    const [titulo, ...resto] = formatResumo('hoje', reservas).split('\n')
    assert.equal(titulo, '✅ *Reservas Confirmadas para Hoje* · 2 chegadas')
    assert.deepEqual(resto, formatResumo('amanha', reservas).split('\n').slice(1))
  })

  test('uma reserva só: a contagem concorda', () => {
    assert.match(formatResumo('hoje', [reservas[0]!]), /^✅ .+ · 1 chegada$/m)
  })

  test('sem reservas o título sai sem contagem (e quem chama não envia)', () => {
    assert.equal(formatResumo('hoje', []), '✅ *Reservas Confirmadas para Hoje*')
  })

  test('nada é omitido: telefone e canal continuam no resumo operacional', () => {
    const msg = formatResumo('hoje', reservas)
    assert.match(msg, /☎️ 5511900000001/)
    assert.match(msg, /🌐 Airbnb/)
  })

  test('três linhas por reserva, e não uma por campo', () => {
    // O que motivou a mudança: seis linhas por reserva viravam parede de texto no grupo.
    const linhas = formatResumo('hoje', reservas).split('\n')
    // título, separador, 3 linhas da primeira, separador, 3 linhas da segunda
    assert.equal(linhas.length, 1 + 1 + 3 + 1 + 3)
  })
})

describe('formatResumoFuturas', () => {
  // Decisão do usuário (30/11/2026): as reservas futuras saem todo dia, agrupadas por data, e
  // hoje/amanhã ficam de fora porque já têm resumo próprio. 2026-12-03 é uma quinta-feira.
  const reservas: CheckinEvent[] = [
    evento({
      imovel: 'Chalé 02',
      checkIn: '2026-12-03',
      checkOut: '2026-12-06',
      hospede: 'Fulano de Tal',
      hospedes: 2,
      canal: 'booking',
    }),
    evento({
      imovel: 'Chalé 05',
      checkIn: '2026-12-03',
      checkOut: '2026-12-05',
      hospede: 'Beltrana Souza',
      hospedes: 1,
    }),
    evento({
      imovel: 'Chalé 01',
      checkIn: '2026-12-06',
      checkOut: '2026-12-08',
      hospede: 'Terceira Pessoa',
      hospedes: 4,
    }),
  ]

  test('um cabeçalho por dia e uma linha por reserva', () => {
    // Enxugado em 07/12/2026 (decisão do usuário): este resumo é para **planejar**, então cada
    // reserva vira uma linha — imóvel, hóspede e quantas pessoas. As do mesmo dia vêm coladas,
    // e a linha em branco separa um dia do outro.
    assert.equal(
      formatResumoFuturas(reservas, 7),
      [
        '📆 *Próximas Reservas — 7 dias* · 3 chegadas',
        '',
        '*Qui 03/12*',
        '🏠 *Chalé 02* · Fulano de Tal · 👥 2',
        '🏠 *Chalé 05* · Beltrana Souza · 👥 1',
        '',
        '*Dom 06/12*',
        '🏠 *Chalé 01* · Terceira Pessoa · 👥 4',
      ].join('\n'),
    )
  })

  test('a estadia, o canal e o telefone ficam fora: eles importam no dia', () => {
    const msg = formatResumoFuturas(reservas, 7)
    assert.doesNotMatch(msg, /📅/)
    assert.doesNotMatch(msg, /🌐/)
    assert.doesNotMatch(msg, /☎️/)
    assert.doesNotMatch(msg, /Booking/)
  })

  test('cada reserva ocupa exatamente uma linha, por mais que sejam', () => {
    // É a invariante que faz o resumo caber no grupo: antes eram seis linhas por reserva.
    const muitas = [
      ...reservas,
      evento({ imovel: 'Chalé 09', checkIn: '2026-12-08', hospede: 'Quarta Pessoa', hospedes: 2 }),
      evento({ imovel: 'Chalé 10', checkIn: '2026-12-08', hospede: 'Quinta Pessoa', hospedes: 5 }),
    ]
    const msg = formatResumoFuturas(muitas, 7)
    const linhasDeReserva = msg.split('\n').filter((l) => l.startsWith('🏠'))
    assert.equal(linhasDeReserva.length, muitas.length, msg)
    // Três dias distintos, cada um com seu cabeçalho.
    assert.equal(msg.split('\n').filter((l) => /^\*[A-Z]/.test(l)).length, 3, msg)
  })

  test('reserva sem imóvel nem hóspede não deixa linha vazia', () => {
    const msg = formatResumoFuturas([evento({ checkIn: '2026-12-03' })], 7)
    assert.equal(msg, ['📆 *Próximas Reservas — 7 dias* · 1 chegada', '', '*Qui 03/12*', '🏠 _reserva sem detalhes_'].join('\n'))
  })

  test('a janela configurada aparece no título', () => {
    assert.match(formatResumoFuturas(reservas, 15), /^📆 \*Próximas Reservas — 15 dias\*/)
  })

  test('sem reservas sobra só o título (quem chama não envia)', () => {
    assert.equal(formatResumoFuturas([], 7), '📆 *Próximas Reservas — 7 dias*')
  })
})

describe('formatAlteracaoMessage', () => {
  const gravada: ReservaGravada = {
    status: 'confirmada',
    checkIn: '2026-12-03',
    checkOut: '2026-12-06',
    imovel: 'Chalé 02',
    hospedes: 2,
  }

  function alteracao(partial: Partial<CheckinEvent>): string {
    const evt = evento({ imovel: 'Chalé 02', hospede: 'Fulano de Tal', hospedes: 2, ...partial })
    return formatAlteracaoMessage(evt, mudancasDaReserva(gravada, evt))
  }

  test('estadia estendida: a reserva como ficou e o que mudou', () => {
    assert.equal(
      alteracao({ checkIn: '2026-12-03', checkOut: '2026-12-08' }),
      [
        '🔄 *Alteração de Reserva*',
        '',
        '🏠 *Chalé 02*',
        // Aqui as datas levam o ano: uma alteração pode empurrar a reserva para outro mês ou ano.
        '📅 03/12/2026 → 08/12/2026 · 👥 2 hóspedes',
        '👤 *Fulano de Tal*',
        '',
        '*O que mudou:*',
        '📅 saída: 06/12/2026 → *08/12/2026*',
      ].join('\n'),
    )
  })

  test('várias mudanças, uma linha cada, com as datas em dd/mm/aaaa', () => {
    const linhas = alteracao({
      checkIn: '2026-12-10',
      checkOut: '2026-12-14',
      imovel: 'Chalé 07',
      hospedes: 4,
    }).split('\n')
    assert.deepEqual(linhas.slice(-4), [
      '📅 entrada: 03/12/2026 → *10/12/2026*',
      '📅 saída: 06/12/2026 → *14/12/2026*',
      '🏠 imóvel: Chalé 02 → *Chalé 07*',
      '👥 hóspedes: 2 → *4*',
    ])
  })

  test('campo que não tinha valor gravado mostra travessão no "de"', () => {
    const evt = evento({ checkIn: '2026-12-03', checkOut: '2026-12-06' })
    const msg = formatAlteracaoMessage(
      evt,
      mudancasDaReserva({ status: 'confirmada', checkIn: '2026-12-03' }, evt),
    )
    assert.match(msg, /📅 saída: — → \*06\/12\/2026\*/)
  })
})
