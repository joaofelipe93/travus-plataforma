import './helpers/setup.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { encryptedStream } from 'baileys'
import type { WAMediaUploadFunction } from 'baileys'
import {
  AnexoIncompletoError,
  esperarArquivoInteiro,
  tamanhoCifrado,
  uploadComFlush,
} from '../src/whatsapp/upload-do-anexo.js'

/**
 * **Nada aqui fala com o WhatsApp.** O `encryptedStream` do Baileys é só cifra e disco (é o que
 * monta o arquivo temporário antes do upload), e o uploader é um dublê que registra o que viu.
 */

const dir = mkdtempSync(join(tmpdir(), 'anexo-teste-'))
test.after(() => rmSync(dir, { recursive: true, force: true }))

const esperar = (ms: number) => new Promise((pronto) => setTimeout(pronto, ms))

/** Tamanho do arquivo quando ele para de crescer — sem usar a conta que está sendo testada. */
async function tamanhoFinal(caminho: string): Promise<number> {
  let anterior = -1
  let parado = 0
  for (let i = 0; i < 200 && parado < 3; i += 1) {
    await esperar(20)
    const agora = existsSync(caminho) ? statSync(caminho).size : 0
    parado = agora === anterior ? parado + 1 : 0
    anterior = agora
  }
  return anterior
}

test('a conta do tamanho cifrado bate com o que o Baileys grava', async () => {
  // Se uma versão nova mudar o padding ou os bytes de HMAC, é aqui que se descobre — e não em
  // produção, esperando para sempre um tamanho que nunca chega.
  for (const bytes of [1, 15, 16, 17, 1000, 56160, 56315]) {
    const { encFilePath } = await encryptedStream(Buffer.alloc(bytes, 0x41), 'document', {})
    try {
      assert.equal(
        await tamanhoFinal(encFilePath),
        tamanhoCifrado(bytes),
        `a conta errou para um anexo de ${bytes} bytes`,
      )
    } finally {
      rmSync(encFilePath, { force: true })
    }
  }
})

test('o Baileys devolve o caminho antes de o arquivo existir: é o defeito que isto contorna', async () => {
  // A prova do problema, e o motivo de este módulo existir. Logo depois do retorno o arquivo
  // cifrado **ainda nem foi aberto** (o `createWriteStream` abre o descritor de forma
  // assíncrona), quanto mais escrito — e o Baileys já o entrega ao upload. Era por isso que o
  // CDN do WhatsApp respondia `EMPTY_FILE_V4 — "Cannot process empty file"`.
  //
  // Se este teste falhar porque o arquivo JÁ está inteiro, o Baileys passou a esperar o flush
  // sozinho (foi o que a 7.x fez) e esta gambiarra pode sair junto com o módulo.
  const { encFilePath, fileLength } = await encryptedStream(Buffer.alloc(56160, 0x41), 'document', {})
  try {
    const agora = existsSync(encFilePath) ? statSync(encFilePath).size : 0
    assert.equal(agora, 0, 'o Baileys passou a esperar o flush sozinho')
    assert.equal(await tamanhoFinal(encFilePath), tamanhoCifrado(fileLength), 'e depois o arquivo chega inteiro')
  } finally {
    rmSync(encFilePath, { force: true })
  }
})

test('o upload só começa com o arquivo inteiro no disco', async () => {
  const bytesDoAnexo = 1000
  const esperados = tamanhoCifrado(bytesDoAnexo)
  const caminho = join(dir, 'cresce-depois')
  writeFileSync(caminho, Buffer.alloc(0))

  let tamanhoVisto: number | undefined
  const socket = {
    waUploadToServer: (async (c) => {
      tamanhoVisto = statSync(c).size
      return { mediaUrl: 'https://exemplo.invalid/midia', directPath: '/midia' }
    }) satisfies WAMediaUploadFunction,
  }

  // Imita o Baileys: o arquivo só fica pronto algumas voltas depois.
  const relogio = setTimeout(() => writeFileSync(caminho, Buffer.alloc(esperados)), 60)
  try {
    await uploadComFlush(socket, bytesDoAnexo)(caminho, { fileEncSha256B64: 'x', mediaType: 'document' })
  } finally {
    clearTimeout(relogio)
  }

  assert.equal(tamanhoVisto, esperados, 'o upload começou antes de o arquivo ficar pronto')
})

test('arquivo que nunca fica pronto vira erro, e nada sobe pela metade', async () => {
  const caminho = join(dir, 'nunca-fica-pronto')
  writeFileSync(caminho, Buffer.alloc(7))

  let chamou = false
  const socket = {
    waUploadToServer: (async () => {
      chamou = true
      return { mediaUrl: '', directPath: '' }
    }) satisfies WAMediaUploadFunction,
  }

  await assert.rejects(
    () => esperarArquivoInteiro(caminho, 100, { intervaloMs: 5, tetoMs: 60 }),
    (err: unknown) => err instanceof AnexoIncompletoError && /7 de 100 bytes/.test((err as Error).message),
  )
  assert.equal(chamou, false, 'o dublê nem deveria ter sido chamado')
})

test('arquivo que já está pronto não espera nada', async () => {
  const caminho = join(dir, 'ja-pronto')
  writeFileSync(caminho, Buffer.alloc(tamanhoCifrado(1000)))
  const antes = Date.now()
  await esperarArquivoInteiro(caminho, tamanhoCifrado(1000))
  assert.ok(Date.now() - antes < 50, 'esperou sem precisar')
})

test('o que não é documento passa direto ao uploader', async () => {
  // Uma miniatura na mesma mensagem teria outro tamanho: esperar o do anexo seguraria o envio
  // por nada. Só o documento é esperado.
  const caminho = join(dir, 'miniatura')
  writeFileSync(caminho, Buffer.alloc(3))
  let chamou = false
  const socket = {
    waUploadToServer: (async () => {
      chamou = true
      return { mediaUrl: '', directPath: '' }
    }) satisfies WAMediaUploadFunction,
  }
  await uploadComFlush(socket, 56160)(caminho, { fileEncSha256B64: 'x', mediaType: 'image' })
  assert.equal(chamou, true)
})

test('o enviarDocumento não manda documento sem o upload que espera o flush', async () => {
  // Mesma ideia do teste que guarda o `referer` no worker do Newcon: a chamada é dentro de um
  // socket de verdade, que nenhum teste abre, então o que se guarda aqui é o código.
  const fonte = await readFile(new URL('../src/whatsapp/sender.ts', import.meta.url), 'utf8')
  const trecho = fonte.slice(fonte.indexOf('export async function enviarDocumento'))
  assert.match(
    trecho,
    /sendMessage\([\s\S]*document: anexo[\s\S]*opcoes,/,
    'o sendMessage do documento precisa receber as opções com o `upload` (upload-do-anexo.ts)',
  )
  assert.match(trecho, /upload: uploadComFlush\(socket, anexo\.length\)/)
})
