import './helpers/setup.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { Boom } from '@hapi/boom'
import { descreverErro } from '../src/erro.js'

/**
 * O que estes testes guardam é a **lição de 27/12/2026**: o `ultimo_erro` dizia só
 * `bad-request`, e descobrir qual passo o servidor tinha recusado custou duas rodadas reais.
 */

test('erro do servidor leva o código e o passo que falhou', () => {
  // Imita o que o Baileys faz: `assertNodeErrorFree` lança Boom com o texto do nó <error> e o
  // código no `data`.
  function refreshMediaConn() {
    throw new Boom('bad-request', { data: 400 })
  }
  try {
    refreshMediaConn()
    assert.fail('devia ter lançado')
  } catch (err) {
    const texto = descreverErro(err)
    assert.match(texto, /^bad-request/)
    assert.match(texto, /codigo 400/)
    // O passo é o que faltava: sem isto, "bad-request" não diz nada a ninguém.
    assert.match(texto, /refreshMediaConn/)
  }
})

test('nó do servidor no data não vaza: telefone de cliente não entra em log', () => {
  // No Baileys o `data` às vezes é o nó inteiro, com o jid do destinatário dentro.
  const err = new Boom('Stream Errored', {
    data: { tag: 'error', attrs: { from: '5511999999999@s.whatsapp.net' } },
  })
  const texto = descreverErro(err)
  assert.ok(!texto.includes('5511999999999'), 'o jid do cliente vazou no diagnóstico')
  assert.match(texto, /dados: object/)
})

test('erro comum (sem Boom) continua legível', () => {
  const texto = descreverErro(new Error('deu ruim'))
  assert.match(texto, /^deu ruim/)
  assert.ok(!texto.includes('http '), 'não inventa código http em erro que não é Boom')
})

test('o que não é Error não derruba o diagnóstico', () => {
  assert.equal(descreverErro('texto solto'), 'texto solto')
  assert.equal(descreverErro(undefined), 'undefined')
})

test('quadros do próprio Node ficam de fora do rastro', () => {
  const err = new Error('x')
  err.stack = [
    'Error: x',
    '    at process.processTicksAndRejections (node:internal/process/task_queues:104:5)',
    '    at Object.upload (/app/node_modules/baileys/lib/Utils/messages-media.js:511:30)',
  ].join('\n')
  const texto = descreverErro(err)
  assert.ok(!texto.includes('node:internal'), 'quadro interno do Node não ajuda ninguém')
  assert.match(texto, /messages-media\.js:511/)
})

test('o diagnóstico cabe numa linha', () => {
  const err = new Error('e'.repeat(1000))
  assert.ok(descreverErro(err).length <= 400)
})
