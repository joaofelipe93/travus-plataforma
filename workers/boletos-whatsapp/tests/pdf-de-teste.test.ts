import './helpers/setup.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { NOME_PDF_DE_TESTE, pdfDeTeste } from '../src/pdf-de-teste.js'

test('o PDF de teste é um PDF de verdade, com a xref apontando certo', () => {
  const pdf = pdfDeTeste(new Date('2026-12-28T01:00:00Z'))
  const texto = pdf.toString('latin1')
  assert.ok(texto.startsWith('%PDF-1.4'), 'cabeçalho de PDF')
  assert.ok(texto.trimEnd().endsWith('%%EOF'), 'fim de PDF')

  // A tabela xref é o que faz o leitor do celular abrir o arquivo: o `startxref` precisa apontar
  // para o byte onde a tabela realmente começa.
  const inicio = Number(/startxref\n(\d+)/.exec(texto)![1])
  assert.equal(texto.slice(inicio, inicio + 4), 'xref', 'startxref não aponta para a tabela')

  // E cada deslocamento da tabela precisa cair no começo do objeto correspondente.
  // Pula 'xref' e '0 N', e também a entrada livre (0000000000 65535 f): os objetos vêm depois.
  const linhas = texto.slice(inicio).split('\n').slice(3, 8)
  linhas.forEach((linha, i) => {
    const d = Number(linha.slice(0, 10))
    assert.equal(texto.slice(d, d + `${i + 1} 0 obj`.length), `${i + 1} 0 obj`, `objeto ${i + 1}`)
  })
})

test('o anexo de teste não se passa por boleto', () => {
  // Quem recebe não pode confundir com cobrança.
  assert.ok(!NOME_PDF_DE_TESTE.includes('boleto'))
  assert.match(NOME_PDF_DE_TESTE, /teste/)
  assert.match(pdfDeTeste().toString('latin1'), /teste de envio de anexo/)
})

test('não vai dado de cliente dentro do PDF', () => {
  // O conteúdo é fixo: nenhuma amostra de boleto de verdade entra aqui.
  const texto = pdfDeTeste().toString('latin1')
  assert.ok(!/\d{11}/.test(texto.replace(/\d{10} \d{5} [fn]/g, '')), 'parece ter documento dentro')
})
