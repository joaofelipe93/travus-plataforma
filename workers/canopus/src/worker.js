#!/usr/bin/env node
'use strict';

/**
 * Worker Canopus da plataforma: pega execuções da fila (API interna), roda no Newcon e
 * informa o andamento de cada cota.
 *
 * Tipos:
 *   - dry_run: filtro → dados da assembleia → modalidade da cota → screenshot → Histórico
 *     (só leitura). A modalidade é a CADASTRADA na cota (src/modalidade.js): Fixo dá Fixo.
 *     Este arquivo não tem nenhum caminho que clique em Confirmar (um teste garante isso).
 *   - reimpressao: comprovante de um protocolo pelo Histórico (src/reimpressao.js).
 *   - real: só com LANCE_REAL_HABILITADO=true; o fluxo fica em src/lance-real.js, que nem é
 *     carregado quando o lance real está desligado.
 */

const fs = require('fs');
const { NewconClient } = require('./newcon');
const leituraPadrao = require('./leitura-credenciamento');
const modalidadePadrao = require('./modalidade');
const { prazoEncerrado, senhaInvalida } = require('./avisos-newcon');
const { Plataforma } = require('./plataforma');
const { Registro } = require('./registro');
const { carregarConfig } = require('./config-worker');

const { resumirHistorico } = leituraPadrao;
const primeiraLinha = (e) => String((e && e.message) || e).split('\n')[0];
const tagCota = (c) => `${c.grupo}-${c.cota}-${c.versao}`;

function tiposSuportados(config) {
  return config.lanceRealHabilitado ? ['dry_run', 'reimpressao', 'real'] : ['dry_run', 'reimpressao'];
}

class Worker {
  constructor({
    config,
    plataforma,
    criarNewcon,
    leitura = leituraPadrao,
    modalidade = modalidadePadrao,
    modulos = { lanceReal: () => require('./lance-real'), reimpressao: () => require('./reimpressao') },
    saida = console,
  }) {
    this.config = config;
    this.plataforma = plataforma;
    this.criarNewcon = criarNewcon;
    this.leitura = leitura;
    this.modalidade = modalidade;
    this.modulos = modulos;
    this.saida = saida;
    this.parando = false;
    this.acordar = null;
  }

  /** SIGTERM/SIGINT: termina a cota atual e não começa a próxima. */
  pedirParada(motivo) {
    if (!this.parando) this.saida.log(`· ${motivo}: termino a cota atual (se houver) e paro`);
    this.parando = true;
    if (this.acordar) this.acordar();
  }

  _esperar(ms) {
    return new Promise((resolve) => {
      const t = setTimeout(resolve, ms);
      this.acordar = () => {
        clearTimeout(t);
        resolve();
      };
    });
  }

  async rodar() {
    const { nome, intervaloFilaMs } = this.config.worker;
    const tipos = tiposSuportados(this.config);
    if (this.config.lanceRealHabilitado) this.saida.log('! ATENÇÃO: LANCE_REAL_HABILITADO=true: este worker registra lances reais aprovados');
    this.saida.log(`· worker ${nome} esperando execuções (${tipos.join(', ')}), versão ${process.env.VERSAO || 'dev'} (${process.env.COMMIT || 'desconhecido'})`);
    let falhasSeguidas = 0;
    while (!this.parando) {
      let tarefa;
      try {
        tarefa = await this.plataforma.proximaTarefa(tipos);
        falhasSeguidas = 0;
      } catch (e) {
        falhasSeguidas++;
        this.saida.log(`! API indisponível (${falhasSeguidas}ª vez): ${primeiraLinha(e)}`);
        await this._esperar(Math.min(60000, intervaloFilaMs * 2 ** Math.min(falhasSeguidas, 4)));
        continue;
      }
      if (!tarefa) {
        await this._esperar(intervaloFilaMs);
        continue;
      }
      await this.processar(tarefa);
    }
    this.saida.log('· worker parado');
  }

  /** Escolhe o fluxo de cada cota pelo tipo da execução. */
  _fluxoDoTipo(tipo) {
    if (!tiposSuportados(this.config).includes(tipo)) return null;
    if (tipo === 'dry_run') return (ctx) => this.processarCota(ctx.newcon, ctx.registro, ctx.cota, ctx.voltarAoFiltro);
    if (tipo === 'reimpressao') return this.modulos.reimpressao().processarReimpressao;
    if (tipo === 'real' && this.config.lanceRealHabilitado === true) return this.modulos.lanceReal().processarCotaReal;
    return null;
  }

  async processar({ execucao, cotas }) {
    const { id, tipo } = execucao;
    const fluxo = this._fluxoDoTipo(tipo);
    if (!fluxo) {
      // Defesa extra: a API não entrega a este worker tipos que ele não executa.
      const motivo = tipo === 'real' ? 'lance real desligado neste worker (LANCE_REAL_HABILITADO)' : `este worker não executa o tipo "${tipo}"`;
      await this.plataforma.finalizar(id, motivo).catch(() => {});
      return;
    }

    const registro = new Registro({ plataforma: this.plataforma, execucaoId: id, saida: this.saida });
    const estado = { cancelar: false, perdeuTrava: false };
    const renovador = setInterval(async () => {
      try {
        const r = await this.plataforma.renovar(id);
        if (!r.ok) estado.perdeuTrava = true;
        else if (r.cancelamentoSolicitado) estado.cancelar = true;
      } catch (e) {
        registro.warn(`falha ao renovar a trava da execução: ${primeiraLinha(e)}`);
      }
    }, this.config.worker.renovarTravaMs);
    const envio = setInterval(() => registro.enviar(), 1000);

    let desfecho = 'finalizar';
    let erroFatal = null;
    const newcon = this.criarNewcon({ config: await this._configComCredenciais(registro), logger: registro });
    try {
      fs.mkdirSync(this.config.paths.screenshotDir, { recursive: true });
      try {
        await newcon.start();
        await newcon.login();
        await newcon.goToCredenciamento();
      } catch (e) {
        // Senha expirada não se parece com senha expirada: o Newcon manda um alert "Usuário ou
        // senha inválida.", a página fica no login e o que estoura é o waitForURL. Sem esta
        // leitura, o log da execução dizia só "Timeout 30000ms exceeded." — foi o que aconteceu
        // em 09/12/2026 (issue #158) e ninguém soube que o problema era a senha.
        erroFatal = senhaInvalida(registro.dialogos)
          ? 'o Newcon não aceitou a senha (inválida ou expirada): troque a senha no site da Canopus e guarde a nova em Lances → Conexões'
          : `não foi possível entrar no Newcon: ${primeiraLinha(e)}`;
        registro.error(erroFatal);
        return;
      }

      let processadas = 0;
      for (const cota of cotas) {
        if (cota.status !== 'pendente') continue;
        if (estado.perdeuTrava || registro.parar) {
          desfecho = 'abandonar';
          break;
        }
        if (this.parando) {
          desfecho = 'liberar';
          break;
        }
        if (estado.cancelar) break;

        const inicio = await this.plataforma.iniciarCota(cota.id);
        if (!inicio.ok) {
          if (inicio.parar) {
            desfecho = 'abandonar';
            break;
          }
          if (inicio.cancelada) break;
          registro.warn(`cota ${tagCota(cota)} pulada: ${inicio.erro}`);
          continue;
        }

        registro.definirCota(cota.id);
        await fluxo(this._contexto(newcon, registro, cota, processadas > 0));
        processadas++;
        await registro.enviar();
        registro.definirCota(null);
      }
    } finally {
      clearInterval(renovador);
      clearInterval(envio);
      await Promise.resolve(newcon.close()).catch(() => {});
      await registro.enviar();
      try {
        if (desfecho === 'liberar') await this.plataforma.liberar(id);
        else if (desfecho === 'finalizar') await this.plataforma.finalizar(id, erroFatal);
        // 'abandonar': a execução não é mais deste worker (trava perdida).
      } catch (e) {
        this.saida.log(`! falha ao encerrar a execução ${id}: ${primeiraLinha(e)}`);
      }
    }
  }

  /**
   * Config desta execução com as credenciais do Newcon em vigor. Elas vêm da plataforma quando
   * alguém as cadastrou na tela (Lances → Conexões) e do ambiente quando não (issue #158: a
   * senha do Newcon expira, e trocá-la não pode depender de ssh na VM). A pergunta é por
   * execução: senha trocada vale na execução seguinte, sem reiniciar o worker.
   *
   * Falha ao perguntar não derruba a execução: segue com o ambiente, que é o que funcionava
   * antes desta rota existir. O usuário vai para o log; a senha, nunca.
   */
  async _configComCredenciais(registro) {
    let cred = null;
    try {
      cred = await this.plataforma.credenciaisNewcon();
    } catch (e) {
      registro.warn(`não consegui ler as credenciais do Newcon na plataforma: ${primeiraLinha(e)}`);
    }
    if (!cred) {
      registro.info('credenciais do Newcon: as do servidor (NEWCON_USER)');
      return this.config;
    }
    registro.info(`credenciais do Newcon: as cadastradas na plataforma (usuário ${cred.usuario})`);
    return { ...this.config, newcon: { ...this.config.newcon, user: cred.usuario, pass: cred.senha } };
  }

  _contexto(newcon, registro, cota, voltarAoFiltro) {
    return {
      newcon,
      registro,
      cota,
      voltarAoFiltro,
      config: this.config,
      plataforma: this.plataforma,
      leitura: this.leitura,
      modalidade: this.modalidade,
      enviarScreenshot: (c, arquivo) => this._enviarScreenshot(c, arquivo, registro),
      concluir: (c, conclusao) => this._concluir(c, conclusao, registro),
    };
  }

  /** Dry-run de uma cota. */
  async processarCota(newcon, registro, cota, voltarAoFiltro) {
    const tag = tagCota(cota);
    const detalhes = {};
    const dialogosAntes = registro.dialogos.length;
    try {
      // Como o script legado: a partir da 2ª cota volta ao filtro, mesmo depois de erro.
      if (voltarAoFiltro) await newcon.backToFilter();
      // A modalidade sai do cadastro da cota; não suportada falha antes de abrir a cota.
      const m = this.modalidade.daCota(cota);
      await newcon.searchCota(cota);
      Object.assign(detalhes, await this.leitura.lerDadosCredenciamento(newcon.page, m));
      await this.modalidade.marcar(newcon, m);
      const arquivo = await newcon.captureBeforeConfirm(cota);
      await this._enviarScreenshot(cota, arquivo, registro);

      // Depois do screenshot, só leitura: lances já registrados nesta assembleia.
      try {
        const historico = await this.leitura.lerHistorico(newcon.page, this.config.playwright.timeoutMs);
        Object.assign(detalhes, resumirHistorico(historico, detalhes.assembleia_data));
        if (detalhes.lances_nesta_assembleia > 0) {
          registro.warn(
            `cota ${tag} já tem ${detalhes.lances_nesta_assembleia} lance(s) na assembleia de ${detalhes.assembleia_data}: ` +
              detalhes.lances.map((l) => `${l.protocolo} (${l.modalidade})`).join(', ')
          );
        }
      } catch (e) {
        detalhes.historico_lido = false;
        registro.warn(`cota ${tag}: não foi possível ler o Histórico (${primeiraLinha(e)})`);
      }

      await this._concluir(cota, { status: 'verificada', detalhes }, registro);
    } catch (e) {
      // Depois do prazo, o Newcon avisa num alert e fica no filtro: o erro genérico do
      // searchCota ("confira grupo, cota e versão") vira o motivo real.
      const prazo = prazoEncerrado(registro.dialogos.slice(dialogosAntes));
      const conhecido = !!prazo || (e && e.name === 'NewconCotaError');
      const erro = prazo || (conhecido ? e.message : primeiraLinha(e));
      const arquivo = await newcon.snapshotError(tag);
      if (arquivo) await this._enviarScreenshot(cota, arquivo, registro);
      await this._concluir(cota, { status: 'erro_antes_confirmar', erro_tipo: conhecido ? 'conhecido' : 'inesperado', erro, detalhes }, registro);
    }
  }

  async _enviarScreenshot(cota, arquivo, registro) {
    try {
      await this.plataforma.enviarScreenshot(cota.id, arquivo);
    } catch (e) {
      registro.warn(`cota ${tagCota(cota)}: screenshot não enviado (${primeiraLinha(e)})`);
    } finally {
      fs.rm(arquivo, { force: true }, () => {});
    }
  }

  async _concluir(cota, conclusao, registro) {
    try {
      const r = await this.plataforma.concluirCota(cota.id, conclusao);
      if (!r.ok) registro.warn(`cota ${tagCota(cota)}: conclusão recusada pela API (${r.erro})`);
    } catch (e) {
      registro.error(`cota ${tagCota(cota)}: não foi possível registrar o resultado (${primeiraLinha(e)})`);
    }
  }
}

if (require.main === module) {
  let config;
  try {
    config = carregarConfig();
  } catch (e) {
    console.error(`erro de configuração: ${e.message}`);
    process.exit(2);
  }
  const plataforma = new Plataforma({ url: config.api.url, token: config.api.token, worker: config.worker.nome });
  const worker = new Worker({ config, plataforma, criarNewcon: (opcoes) => new NewconClient(opcoes) });
  for (const sinal of ['SIGTERM', 'SIGINT']) process.on(sinal, () => worker.pedirParada(sinal));
  worker.rodar().then(
    () => process.exit(0),
    (e) => {
      console.error('erro fatal no worker:', e);
      process.exit(1);
    }
  );
}

module.exports = { Worker, tiposSuportados };
