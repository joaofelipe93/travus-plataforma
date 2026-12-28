import './helpers/setup.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { escolherDestino, jidDe, mascarar } from '../src/whatsapp/sender.js'

test('jid individual, não de grupo', () => {
  // O destino aqui é o privado de um cliente: @s.whatsapp.net, nunca @g.us (que é o do
  // notificador de check-in).
  assert.equal(jidDe('5511900000000'), '5511900000000@s.whatsapp.net')
  assert.equal(jidDe('+55 (11) 90000-0000'), '5511900000000@s.whatsapp.net')
})

test('telefone em log sai mascarado', () => {
  // Telefone é dado de cliente e o log vai para o container e para a tela.
  assert.equal(mascarar('5511900000000'), '5511***00')
  assert.equal(mascarar('123'), '***')
})

test('manda para o endereço que o WhatsApp devolve, não para o montado', () => {
  // Desde o Baileys 7 o WhatsApp responde com LID (endereço que não expõe o telefone). Mandar
  // para o que ele devolve é o caminho que a biblioteca espera; foi a falta disso, do lado do
  // Baileys 6.7.24, que deixou cinco boletos sem sair em 27/12/2026 com `bad-request`.
  assert.equal(
    escolherDestino([{ jid: '123456789012345@lid', exists: true }], '5511900000000'),
    '123456789012345@lid',
  )
})

test('sem endereço na resposta, cai no montado pelo telefone', () => {
  assert.equal(
    escolherDestino([{ exists: true }], '5511900000000'),
    '5511900000000@s.whatsapp.net',
  )
})

test('número sem WhatsApp não vira destino', () => {
  // Devolver um destino aqui faria a mensagem "sair" sem erro e ninguém receber o boleto
  // (regra 3: é falha definitiva, não tentativa).
  assert.equal(escolherDestino([{ jid: '5511900000000@s.whatsapp.net', exists: false }], '5511900000000'), undefined)
  assert.equal(escolherDestino([], '5511900000000'), undefined)
  assert.equal(escolherDestino(undefined, '5511900000000'), undefined)
})
