'use strict';

// A configuração recusa na subida o que daria rodada errada mais tarde. Aqui o foco é a SAÍDA DE
// REDE (`BOLETOS_PROXY`): proxy escrito torto, ou proxy no modo que o ignora, precisa derrubar o
// container — sair pelo IP errado sem avisar é como a rodada de dezembro falhou sem explicação.

const test = require('node:test');
const assert = require('node:assert/strict');
const { carregar } = require('../src/config');

const TOKEN = 'x'.repeat(32);

/** Roda `carregar()` com um ambiente montado na hora e devolve tudo ao fim. */
function comAmbiente(vars, fn) {
  const antes = { ...process.env };
  try {
    for (const chave of Object.keys(process.env)) {
      if (chave.startsWith('BOLETO') || chave.startsWith('WORKER_') || chave === 'API_INTERNA_URL') {
        delete process.env[chave];
      }
    }
    process.env.API_INTERNA_URL = 'http://api:8081';
    process.env.WORKER_TOKEN = TOKEN;
    Object.assign(process.env, vars);
    return fn();
  } finally {
    for (const chave of Object.keys(process.env)) delete process.env[chave];
    Object.assign(process.env, antes);
  }
}

test('sem BOLETOS_PROXY, o pedido sai pelo IP da máquina', () => {
  comAmbiente({}, () => {
    assert.equal(carregar().site.proxy, '');
  });
});

test('socks5h vira socks5: é a única grafia que o Chromium entende', () => {
  comAmbiente({ BOLETOS_PROXY: 'socks5h://172.18.0.1:40001' }, () => {
    assert.equal(carregar().site.proxy, 'socks5://172.18.0.1:40001');
  });
});

test('proxy sem esquema conhecido é recusado na subida', () => {
  comAmbiente({ BOLETOS_PROXY: '172.18.0.1:40001' }, () => {
    assert.throws(() => carregar(), /BOLETOS_PROXY precisa começar com/);
  });
});

test('proxy no modo http é recusado: o fetch do Node o ignoraria', () => {
  comAmbiente({ BOLETOS_MODO: 'http', BOLETOS_PROXY: 'socks5://172.18.0.1:40001' }, () => {
    assert.throws(() => carregar(), /só vale no modo navegador/);
  });
});

test('o modo http sem proxy continua valendo', () => {
  comAmbiente({ BOLETOS_MODO: 'http' }, () => {
    const c = carregar();
    assert.equal(c.site.modo, 'http');
    assert.equal(c.site.proxy, '');
  });
});
