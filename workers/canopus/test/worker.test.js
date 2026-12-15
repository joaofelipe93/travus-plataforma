'use strict';

// Testes do worker com Newcon e API falsos: nada aqui acessa o Newcon.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { Worker } = require('../src/worker');
const modalidadeReal = require('../src/modalidade');
const { Registro } = require('../src/registro');
const { resumirHistorico } = require('../src/leitura-credenciamento');
const { carregarConfig } = require('../src/config-worker');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'worker-teste-'));
const config = {
  worker: { nome: 'teste', intervaloFilaMs: 10, renovarTravaMs: 60000 },
  playwright: { timeoutMs: 1000, headless: true },
  paths: { screenshotDir: tmp, downloadDir: tmp },
};
const silencio = { log() {} };

class NewconCotaError extends Error {
  constructor(m) {
    super(m);
    this.name = 'NewconCotaError';
  }
}

// comportamento: { '006650-0236-00': 'ok' | 'conhecido' | 'inesperado' }
function newconFalso(comportamento, chamadas, { falharLogin = false, alertaNoLogin = null, aoBuscar } = {}) {
  let atual = null;
  return (opcoes) => ({
    page: {},
    async start() { chamadas.push('start'); },
    async login() {
      chamadas.push('login');
      // Como no Newcon real: o alert é aceito e registrado, e o que estoura é o waitForURL.
      if (alertaNoLogin) opcoes.logger.info('dialog', { type: 'alert', message: alertaNoLogin });
      if (falharLogin) throw new Error('page.waitForURL: Timeout 30000ms exceeded.\nlinha 2');
    },
    async goToCredenciamento() { chamadas.push('credenciamento'); },
    async backToFilter() { chamadas.push('voltar'); },
    async searchCota(c) {
      const tag = `${c.grupo}-${c.cota}-${c.versao}`;
      chamadas.push(`buscar ${tag}`);
      atual = tag;
      if (aoBuscar) aoBuscar(tag);
      if (comportamento[tag] === 'inesperado') throw new Error('Timeout 30000ms exceeded.\nlinha 2');
      if (comportamento[tag] === 'prazo') {
        // Como no Newcon real depois do prazo (2026-09-15): alert aceito e página no filtro.
        opcoes.logger.info('dialog', { type: 'alert', message: 'Oferta de Lance só poderá ser realizada até 02:30 hora(s) antes da assembleia.\nTérmino da oferta de lance: 15/09/2026 à(s) 14:00 hora(s).' });
        throw new NewconCotaError('Newcon não abriu a cota após "Localizar" (ficou em frmConCpCadCredenciamentoLance_Filtro.aspx). Confira grupo, cota e versão.');
      }
    },
    // A plataforma marca a modalidade CADASTRADA na cota (src/modalidade.js). Como no Newcon
    // real (grupo 6620), o radio pode vir desabilitado.
    async marcarModalidade(m) {
      chamadas.push(`modalidade ${m.codigo}`);
      if (comportamento[atual] === 'conhecido') {
        throw new NewconCotaError(`"${m.rotulo}" está desabilitado para esta cota no Newcon`);
      }
      return m;
    },
    async captureBeforeConfirm(c) {
      const arquivo = path.join(tmp, `${c.grupo}-${c.cota}.png`);
      fs.writeFileSync(arquivo, 'png');
      return arquivo;
    },
    async snapshotError(tag) {
      const arquivo = path.join(tmp, `erro-${tag}.png`);
      fs.writeFileSync(arquivo, 'png');
      return arquivo;
    },
    // Proibidos nesta etapa: se forem chamados, o teste falha.
    async confirmAndWaitReport() { chamadas.push('CONFIRMAR'); throw new Error('PROIBIDO'); },
    async downloadReportPdf() { chamadas.push('PDF'); throw new Error('PROIBIDO'); },
    async close() { chamadas.push('close'); },
  });
}

// Dublê do src/modalidade.js: a tabela que traduz o cadastro é a de verdade (é ela que decide
// Fixo x 2º Fixo); só a marcação na página é simulada, pelo Newcon falso.
const modalidadeFalsa = {
  daCota: modalidadeReal.daCota,
  async marcar(newcon, m) { return newcon.marcarModalidade(m); },
};

const leituraFalsa = {
  async lerDadosCredenciamento(_page, m) {
    return {
      assembleia_data: '15/09/2026', assembleia_numero: '027', percentual_segundo_fixo: '30.0000',
      ultimo_lance: 'Último lance ofertado em: 13/09/2026',
      ...(m ? { modalidade_lance: m.codigo, percentual_lance: m.codigo === 'fixo' ? '20.0000' : '30.0000' } : {}),
    };
  },
  async lerHistorico() {
    return [
      { protocolo: '1889156', assembleia: '15/09/2026', modalidade: '2º Lance Fixo' },
      { protocolo: '1849221', assembleia: '17/08/2026', modalidade: '2º Lance Fixo' },
    ];
  },
};

function plataformaFalsa({ iniciar, credenciais = null, credenciaisErro = null } = {}) {
  const p = {
    chamadas: [],
    conclusoes: {},
    screenshots: [],
    eventos: [],
    credenciaisPedidas: 0,
    async proximaTarefa() { return null; },
    // Credenciais do Newcon guardadas na plataforma (issue #158); null = "use o ambiente".
    async credenciaisNewcon() {
      p.credenciaisPedidas++;
      if (credenciaisErro) throw credenciaisErro;
      return credenciais;
    },
    async renovar() { return { ok: true, cancelamentoSolicitado: false }; },
    async enviarEventos(_id, lote) { p.eventos.push(...lote); return { ok: true }; },
    async iniciarCota(id) {
      p.chamadas.push(`iniciar ${id}`);
      return iniciar ? iniciar(id) : { ok: true };
    },
    async concluirCota(id, c) { p.conclusoes[id] = c; return { ok: true }; },
    async enviarScreenshot(id) { p.screenshots.push(id); return 'uuid'; },
    async finalizar(id, erro) { p.chamadas.push(`finalizar ${id}${erro ? `: ${erro}` : ''}`); return 'concluida'; },
    async liberar(id) { p.chamadas.push(`liberar ${id}`); },
  };
  return p;
}

const cota = (id, grupo, numero, modalidade = 'segundo_fixo') => ({
  id, grupo, cota: numero, versao: '00', status: 'pendente', modalidade,
});
const tarefa = (cotas, tipo = 'dry_run') => ({ execucao: { id: 7, tipo }, cotas });

test('processa as cotas: verificada, erro conhecido e erro inesperado', async () => {
  const chamadas = [];
  const plataforma = plataformaFalsa();
  const comportamento = { '006650-0236-00': 'ok', '006620-1372-00': 'conhecido', '006650-2068-00': 'inesperado' };
  const worker = new Worker({ config, plataforma, criarNewcon: newconFalso(comportamento, chamadas), leitura: leituraFalsa, modalidade: modalidadeFalsa, saida: silencio });

  await worker.processar(tarefa([cota(1, '006650', '0236'), cota(2, '006620', '1372'), cota(3, '006650', '2068')]));

  assert.equal(plataforma.conclusoes[1].status, 'verificada');
  assert.equal(plataforma.conclusoes[1].detalhes.assembleia_numero, '027');
  assert.equal(plataforma.conclusoes[1].detalhes.lances_nesta_assembleia, 1);
  assert.deepEqual(plataforma.conclusoes[2], {
    status: 'erro_antes_confirmar', erro_tipo: 'conhecido', erro: '"2º Fixo" está desabilitado para esta cota no Newcon',
    detalhes: {
      assembleia_data: '15/09/2026', assembleia_numero: '027', percentual_segundo_fixo: '30.0000',
      ultimo_lance: 'Último lance ofertado em: 13/09/2026', modalidade_lance: 'segundo_fixo', percentual_lance: '30.0000',
    },
  });
  assert.equal(plataforma.conclusoes[3].erro_tipo, 'inesperado');
  assert.equal(plataforma.conclusoes[3].erro, 'Timeout 30000ms exceeded.');
  assert.deepEqual(plataforma.screenshots, [1, 2, 3]);
  // Volta ao filtro a partir da 2ª cota, como o script legado.
  assert.equal(chamadas.filter((c) => c === 'voltar').length, 2);
  assert.ok(plataforma.chamadas.includes('finalizar 7'));
  assert.ok(chamadas.includes('close'));
  assert.ok(plataforma.eventos.some((e) => e.nivel === 'aviso' && /já tem 1 lance/.test(e.mensagem)));
});

test('nunca chama confirmar nem baixa PDF', async () => {
  const chamadas = [];
  const worker = new Worker({ config, plataforma: plataformaFalsa(), criarNewcon: newconFalso({}, chamadas), leitura: leituraFalsa, modalidade: modalidadeFalsa, saida: silencio });
  await worker.processar(tarefa([cota(1, '006650', '0236'), cota(2, '006650', '0924')]));
  assert.ok(!chamadas.includes('CONFIRMAR') && !chamadas.includes('PDF'), `chamadas: ${chamadas.join(', ')}`);

  const fonte = fs.readFileSync(path.join(__dirname, '../src/worker.js'), 'utf8').replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '');
  for (const proibido of ['confirmAndWaitReport', 'downloadReportPdf', 'btnConfirma']) {
    assert.ok(!fonte.includes(proibido), `worker.js não pode usar ${proibido}`);
  }
});

test('recusa execução real sem abrir o Newcon', async () => {
  const chamadas = [];
  const plataforma = plataformaFalsa();
  const worker = new Worker({ config, plataforma, criarNewcon: newconFalso({}, chamadas), leitura: leituraFalsa, modalidade: modalidadeFalsa, saida: silencio });
  await worker.processar(tarefa([cota(1, '006650', '0236')], 'real'));
  assert.deepEqual(chamadas, []);
  assert.match(plataforma.chamadas.join('|'), /finalizar 7: lance real desligado neste worker/);
});

test('falha no login finaliza com erro e não inicia cotas', async () => {
  const plataforma = plataformaFalsa();
  const worker = new Worker({ config, plataforma, criarNewcon: newconFalso({}, [], { falharLogin: true }), leitura: leituraFalsa, modalidade: modalidadeFalsa, saida: silencio });
  await worker.processar(tarefa([cota(1, '006650', '0236')]));
  assert.deepEqual(plataforma.chamadas, ['finalizar 7: não foi possível entrar no Newcon: page.waitForURL: Timeout 30000ms exceeded.']);
});

test('cancelamento: para antes da próxima cota', async () => {
  const plataforma = plataformaFalsa({ iniciar: (id) => (id === 2 ? { ok: false, cancelada: true, erro: 'cancelada' } : { ok: true }) });
  const worker = new Worker({ config, plataforma, criarNewcon: newconFalso({}, []), leitura: leituraFalsa, modalidade: modalidadeFalsa, saida: silencio });
  await worker.processar(tarefa([cota(1, '006650', '0236'), cota(2, '006650', '0924'), cota(3, '006660', '1488')]));
  assert.deepEqual(plataforma.chamadas, ['iniciar 1', 'iniciar 2', 'finalizar 7']);
});

test('SIGTERM no meio da cota: termina a cota, não começa a próxima e devolve à fila', async () => {
  const plataforma = plataformaFalsa();
  let worker;
  const criarNewcon = newconFalso({}, [], { aoBuscar: (tag) => tag === '006650-0236-00' && worker.pedirParada('SIGTERM') });
  worker = new Worker({ config, plataforma, criarNewcon, leitura: leituraFalsa, modalidade: modalidadeFalsa, saida: silencio });
  await worker.processar(tarefa([cota(1, '006650', '0236'), cota(2, '006650', '0924')]));
  assert.equal(plataforma.conclusoes[1].status, 'verificada');
  assert.deepEqual(plataforma.chamadas, ['iniciar 1', 'liberar 7']);
});

test('trava perdida: abandona sem finalizar', async () => {
  const plataforma = plataformaFalsa({ iniciar: () => ({ ok: false, parar: true, erro: 'não é mais deste worker' }) });
  const worker = new Worker({ config, plataforma, criarNewcon: newconFalso({}, []), leitura: leituraFalsa, modalidade: modalidadeFalsa, saida: silencio });
  await worker.processar(tarefa([cota(1, '006650', '0236')]));
  assert.deepEqual(plataforma.chamadas, ['iniciar 1']);
});

test('cotas que não estão pendentes não são iniciadas', async () => {
  const plataforma = plataformaFalsa();
  const worker = new Worker({ config, plataforma, criarNewcon: newconFalso({}, []), leitura: leituraFalsa, modalidade: modalidadeFalsa, saida: silencio });
  await worker.processar(tarefa([{ ...cota(1, '006650', '0236'), status: 'confirmacao_iniciada' }, cota(2, '006650', '0924')]));
  assert.deepEqual(plataforma.chamadas, ['iniciar 2', 'finalizar 7']);
});

test('registro: diálogo do Newcon vira aviso e caminho de arquivo não vai para a tela', async () => {
  const enviados = [];
  const registro = new Registro({ plataforma: { enviarEventos: async (_id, l) => { enviados.push(...l); return { ok: true }; } }, execucaoId: 1, saida: silencio });
  registro.info('dialog', { type: 'confirm', message: 'Cota com Parcelas em Atraso. Deseja prosseguir?' });
  registro.ok('dry-run: screenshot salvo', { file: '/tmp/x.png' });
  await registro.enviar();
  assert.deepEqual(enviados.map((e) => [e.nivel, e.mensagem]), [
    ['aviso', 'Aviso do Newcon (confirm): Cota com Parcelas em Atraso. Deseja prosseguir?'],
    ['ok', 'dry-run: screenshot salvo'],
  ]);
});

test('resumirHistorico conta os lances da assembleia atual', () => {
  const r = resumirHistorico(
    [{ protocolo: '1', assembleia: '15/09/2026' }, { protocolo: '2', assembleia: '15/09/2026' }, { protocolo: '3', assembleia: '17/08/2026' }],
    '15/09/2026'
  );
  assert.equal(r.lances_nesta_assembleia, 2);
  assert.equal(r.lances_no_historico, 3);
  assert.equal(resumirHistorico([{ protocolo: '1', assembleia: '15/09/2026' }], null).lances_nesta_assembleia, 0);
});

test('configuração aceita as duas grafias da URL do Newcon e recusa token curto', () => {
  const base = { WORKER_TOKEN: 'x'.repeat(32), API_INTERNA_URL: 'http://api:8081', NEWCON_URL: 'https://cnp3.consorciocanopus.com.br/WWW/frmCorCcCnsLogin.aspx', NEWCON_USER: 'u', NEWCON_PASS: 'p' };
  assert.equal(carregarConfig(base).newcon.url, base.NEWCON_URL);
  assert.equal(carregarConfig(base).playwright.headless, true);
  // A grafia do botão "NewCon" no Portal do Parceiro: o que derrubava a conexão era a falta do
  // Referer, não o casing, então ela não é mais recusada (medido em 16/11/2026).
  const oficial = 'https://cnp3.consorciocanopus.com.br/www/frmCorCCCnsLogin.aspx';
  assert.equal(carregarConfig({ ...base, NEWCON_URL: oficial }).newcon.url, oficial);
  // Referer em branco quer dizer "usa o padrão do NewconClient"; dá para apontar para outro.
  assert.equal(carregarConfig(base).newcon.referer, '');
  assert.equal(carregarConfig({ ...base, NEWCON_REFERER: 'https://outro.exemplo/' }).newcon.referer, 'https://outro.exemplo/');
  assert.throws(() => carregarConfig({ ...base, WORKER_TOKEN: 'curto' }), /32 caracteres/);
  assert.equal(carregarConfig(base).lanceRealHabilitado, false);
  assert.equal(carregarConfig({ ...base, LANCE_REAL_HABILITADO: 'sim' }).lanceRealHabilitado, false, 'só "true" liga o lance real');
  assert.equal(carregarConfig({ ...base, LANCE_REAL_HABILITADO: 'true' }).lanceRealHabilitado, true);
});

test('prazo de oferta encerrado vira erro conhecido com o término', async () => {
  const plataforma = plataformaFalsa();
  const worker = new Worker({ config, plataforma, criarNewcon: newconFalso({ '006650-0236-00': 'prazo' }, []), leitura: leituraFalsa, modalidade: modalidadeFalsa, saida: silencio });
  await worker.processar(tarefa([cota(1, '006650', '0236')]));
  assert.deepEqual(
    { status: plataforma.conclusoes[1].status, erro_tipo: plataforma.conclusoes[1].erro_tipo, erro: plataforma.conclusoes[1].erro },
    { status: 'erro_antes_confirmar', erro_tipo: 'conhecido', erro: 'prazo de oferta de lance encerrado (término em 15/09/2026 às 14:00)' }
  );
});

test('lance real desligado: recusa a execução sem carregar lance-real.js', async () => {
  const chamadas = [];
  const plataforma = plataformaFalsa();
  let carregou = false;
  const modulos = { lanceReal: () => { carregou = true; return require('../src/lance-real'); }, reimpressao: () => require('../src/reimpressao') };
  const worker = new Worker({ config: { ...config, lanceRealHabilitado: false }, plataforma, criarNewcon: newconFalso({}, chamadas), leitura: leituraFalsa, modalidade: modalidadeFalsa, modulos, saida: silencio });
  await worker.processar(tarefa([cota(1, '006650', '0236')], 'real'));
  assert.equal(carregou, false);
  assert.deepEqual(chamadas, []);
  assert.match(plataforma.chamadas.join('|'), /finalizar 7: lance real desligado/);
  assert.ok(!Object.keys(require.cache).some((k) => k.endsWith('lance-real.js')), 'lance-real.js não pode ter sido carregado');
});

test('reimpressão e dry-run não usam o botão Confirmar', () => {
  const semComentarios = (arquivo) => fs.readFileSync(path.join(__dirname, '../src', arquivo), 'utf8').replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '');
  for (const proibido of ['confirmAndWaitReport', 'btnConfirma']) {
    assert.ok(!semComentarios('reimpressao.js').includes(proibido), `reimpressao.js não pode usar ${proibido}`);
    assert.ok(!semComentarios('leitura-credenciamento.js').includes(proibido), `leitura-credenciamento.js não pode usar ${proibido}`);
  }
});

// Decisão do usuário em 15/10/2026: cota cadastrada como fixo dá Fixo mesmo. Antes desta
// mudança qualquer cota levava 2º Fixo, inclusive as de lance Fixo.
test('marca a modalidade cadastrada: cota fixo dá Fixo, não 2º Fixo', async () => {
  const chamadas = [];
  const plataforma = plataformaFalsa();
  const worker = new Worker({ config, plataforma, criarNewcon: newconFalso({}, chamadas), leitura: leituraFalsa, modalidade: modalidadeFalsa, saida: silencio });

  await worker.processar(tarefa([cota(1, '006650', '0236', 'fixo'), cota(2, '006650', '0924')]));

  assert.deepEqual(
    chamadas.filter((c) => c.startsWith('modalidade')),
    ['modalidade fixo', 'modalidade segundo_fixo']
  );
  assert.equal(plataforma.conclusoes[1].status, 'verificada');
  assert.equal(plataforma.conclusoes[1].detalhes.modalidade_lance, 'fixo');
  // O percentual gravado é o do rótulo da modalidade marcada, não o do 2º Fixo.
  assert.equal(plataforma.conclusoes[1].detalhes.percentual_lance, '20.0000');
  assert.equal(plataforma.conclusoes[2].detalhes.modalidade_lance, 'segundo_fixo');
});

test('modalidade que a plataforma não dá vira erro conhecido sem abrir a cota no Newcon', async () => {
  const chamadas = [];
  const plataforma = plataformaFalsa();
  const worker = new Worker({ config, plataforma, criarNewcon: newconFalso({}, chamadas), leitura: leituraFalsa, modalidade: modalidadeFalsa, saida: silencio });

  await worker.processar(tarefa([cota(1, '006620', '1372', 'livre')]));

  const c = plataforma.conclusoes[1];
  assert.equal(c.status, 'erro_antes_confirmar');
  assert.equal(c.erro_tipo, 'conhecido');
  assert.match(c.erro, /modalidade Livre/);
  // Falha antes de qualquer passo no Newcon: nem busca a cota, nem marca radio.
  assert.ok(!chamadas.some((x) => x.startsWith('buscar')), `chamadas: ${chamadas.join(', ')}`);
  assert.ok(!chamadas.some((x) => x.startsWith('modalidade')), `chamadas: ${chamadas.join(', ')}`);
});

// ===== Credenciais do Newcon (issue #158) =====
// A senha do Newcon expira. Cadastrada na tela, ela vale na execução seguinte; sem nada
// cadastrado, valem as do ambiente, como era antes desta rota existir.

const configComAmbiente = {
  ...config,
  newcon: { url: 'https://newcon.exemplo/login', user: 'do-ambiente', pass: 'senha-do-ambiente', referer: '' },
};

// Guarda a config que o worker entregou ao NewconClient de cada execução.
function newconEspiao(vistos) {
  const criar = newconFalso({}, []);
  return (opcoes) => {
    vistos.push(opcoes.config.newcon);
    return criar(opcoes);
  };
}

test('usa as credenciais do Newcon cadastradas na plataforma', async () => {
  const plataforma = plataformaFalsa({ credenciais: { usuario: '99999', senha: 'senha-nova' } });
  const vistos = [];
  const worker = new Worker({ config: configComAmbiente, plataforma, criarNewcon: newconEspiao(vistos), leitura: leituraFalsa, modalidade: modalidadeFalsa, saida: silencio });

  await worker.processar(tarefa([]));

  assert.equal(plataforma.credenciaisPedidas, 1, 'pergunta uma vez por execução');
  assert.deepEqual(vistos, [{ url: 'https://newcon.exemplo/login', user: '99999', pass: 'senha-nova', referer: '' }]);
  assert.ok(plataforma.eventos.some((e) => e.nivel === 'info' && /cadastradas na plataforma \(usuário 99999\)/.test(e.mensagem)));
  assert.ok(!plataforma.eventos.some((e) => /senha-nova/.test(e.mensagem)), 'a senha nunca vai para o log');
});

test('sem credenciais cadastradas, segue com as do ambiente', async () => {
  const plataforma = plataformaFalsa();
  const vistos = [];
  const worker = new Worker({ config: configComAmbiente, plataforma, criarNewcon: newconEspiao(vistos), leitura: leituraFalsa, modalidade: modalidadeFalsa, saida: silencio });

  await worker.processar(tarefa([]));

  assert.deepEqual(vistos, [configComAmbiente.newcon]);
  assert.ok(plataforma.eventos.some((e) => e.nivel === 'info' && /credenciais do Newcon: as do servidor/.test(e.mensagem)));
});

test('falha ao perguntar as credenciais não derruba a execução', async () => {
  const plataforma = plataformaFalsa({ credenciaisErro: new Error('API respondeu 500 em /internal/newcon/credenciais') });
  const vistos = [];
  const worker = new Worker({ config: configComAmbiente, plataforma, criarNewcon: newconEspiao(vistos), leitura: leituraFalsa, modalidade: modalidadeFalsa, saida: silencio });

  await worker.processar(tarefa([]));

  assert.deepEqual(vistos, [configComAmbiente.newcon], 'cai no ambiente, que é o que funcionava antes');
  assert.ok(plataforma.eventos.some((e) => e.nivel === 'aviso' && /não consegui ler as credenciais do Newcon/.test(e.mensagem)));
  assert.ok(plataforma.chamadas.includes('finalizar 7'), 'a execução termina normalmente');
});

test('senha recusada no Newcon vira erro que diz onde trocar a senha', async () => {
  const plataforma = plataformaFalsa();
  const worker = new Worker({
    config,
    plataforma,
    // Em 09/12/2026 a senha expirou: o Newcon mandou este alert e o login estourou no waitForURL.
    criarNewcon: newconFalso({}, [], { falharLogin: true, alertaNoLogin: 'Usuário ou senha inválida.' }),
    leitura: leituraFalsa,
    modalidade: modalidadeFalsa,
    saida: silencio,
  });

  await worker.processar(tarefa([cota(1, '006650', '0236')]));

  assert.deepEqual(plataforma.chamadas, [
    'finalizar 7: o Newcon não aceitou a senha (inválida ou expirada): troque a senha no site da Canopus e guarde a nova em Lances → Conexões',
  ]);
  assert.ok(
    !plataforma.chamadas.join('|').includes('Timeout'),
    'o timeout do waitForURL não é mais o que a tela mostra'
  );
});
