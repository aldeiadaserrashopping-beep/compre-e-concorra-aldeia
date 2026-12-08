'use strict';
/**
 * Servidor HTTP (Node puro) — Aldeia Premia.
 * Portal do participante + Painel administrativo + API + trilha de auditoria.
 * Uso: node server.js  ->  http://localhost:3000
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const store = require('./store-pg');
const svc = require('./service');
const core = require('./core');
const email = require('./email');
const sefaz = require('./sefaz');
const relatorio = require('./relatorio');
const CAMPANHA = require('./campanha.config');

const PORT = process.env.PORT || 3000;

// ---------- Rate limit simples por IP (Seção 9) ----------
const hits = new Map();
function rateLimit(ip) {
  const now = Date.now();
  const janela = 60000, max = 120;
  const arr = (hits.get(ip) || []).filter(t => now - t < janela);
  arr.push(now); hits.set(ip, arr);
  return arr.length <= max;
}
// Impede o Map de crescer sem limite com o tempo (um IP por visitante).
setInterval(() => {
  const corte = Date.now() - 60000;
  for (const [ip, arr] of hits) if (!arr.some(t => t > corte)) hits.delete(ip);
}, 60000).unref();

// ---------- Sessões admin (token assinado) ----------
// O token carrega quem é e quando nasceu, e vem com uma assinatura feita com
// a APP_KEY. Nada fica guardado em memória — foi o que derrubava a moderação a
// cada publicação: o processo reiniciava, o Map esvaziava e todo mundo caía.
// Agora o token sobrevive a restart e a deploy; o que o invalida é só o prazo.
const VALIDADE_SESSAO = 8 * 3600 * 1000; // 8 horas

const segredoSessao = () => crypto.createHash('sha256')
  .update('sessao|' + (process.env.APP_KEY || '')).digest();

const assinar = (dados) => crypto.createHmac('sha256', segredoSessao())
  .update(dados).digest('base64url');

function novaSessao(usuario, perfil) {
  // nonce para dois logins seguidos não gerarem o mesmo token
  const corpo = Buffer.from(JSON.stringify({
    u: usuario, p: perfil, t: Date.now(), n: crypto.randomBytes(8).toString('hex'),
  })).toString('base64url');
  return corpo + '.' + assinar(corpo);
}

// Token pelo cabeçalho Authorization ou, para downloads (<a href>), pela query ?token=
function auth(req, url) {
  const token = (req.headers['authorization'] || '').replace('Bearer ', '')
    || (url && url.searchParams.get('token')) || '';
  const [corpo, assinatura] = token.split('.');
  if (!corpo || !assinatura) return null;

  // Comparação em tempo constante: evita descobrir a assinatura por tentativa.
  const esperada = Buffer.from(assinar(corpo));
  const recebida = Buffer.from(assinatura);
  if (esperada.length !== recebida.length) return null;
  if (!crypto.timingSafeEqual(esperada, recebida)) return null;

  let d;
  try { d = JSON.parse(Buffer.from(corpo, 'base64url').toString('utf8')); }
  catch { return null; }
  if (!d.t || Date.now() - d.t > VALIDADE_SESSAO) return null;
  return { usuario: d.u, perfil: d.p, criadoEm: d.t };
}

function send(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(body);
}
function erroHandler(res, e) {
  if (e.publico) return send(res, 400, { erro: e.codigo || 'ERRO', mensagem: e.message });
  // Violações de unicidade do banco são a última barreira contra corrida: viram
  // mensagem de negócio, não erro 500.
  if (e.code === '23505') {
    const dup = /chave_nfe/.test(e.detail || '') ? 'Esta nota já foi cadastrada.'
      : /cpf_hash/.test(e.detail || '') ? 'Este CPF já possui cadastro.'
      : 'Registro duplicado.';
    return send(res, 400, { erro: 'E-DUP', mensagem: dup });
  }
  console.error(e);
  return send(res, 500, { erro: 'E-SIS', mensagem: 'Erro interno.' });
}

function body(req) {
  return new Promise((resolve, reject) => {
    let d = ''; req.on('data', c => { d += c; if (d.length > 15e6) req.destroy(); });
    req.on('end', () => { try { resolve(d ? JSON.parse(d) : {}); } catch { reject(Object.assign(new Error('JSON inválido'), { publico: true, codigo: 'E-JSON' })); } });
  });
}

// ---------- fechamento diário por e-mail ----------
const HORA_RELATORIO = process.env.RELATORIO_HORA || '19:30';
const destinatariosRelatorio = () => String(process.env.RELATORIO_EMAIL
  || 'marketing@shoppingaldeiadaserra.com.br,samara@shoppingaldeiadaserra.com.br')
  .split(',').map(e => e.trim()).filter(Boolean);

/**
 * Agendador simples: confere a cada minuto se já é a hora em São Paulo.
 * Sem biblioteca de cron de propósito — é uma tarefa só, e um setInterval que
 * olha o relógio é mais fácil de auditar do que uma expressão cron.
 * O controle "já enviei hoje" usa a data de São Paulo, não a do servidor (UTC),
 * senão o envio das 19h30 cairia no dia seguinte do ponto de vista do código.
 */
let ultimoRelatorio = { dia: null, tentativas: 0 };
const MAX_TENTATIVAS = 3;

/**
 * Varredura diária das notas sem loja, meia hora antes do fechamento.
 *
 * Roda ANTES do relatório de propósito: o que o leitor conseguir preencher
 * sozinho já não aparece na lista de pendências do e-mail. O que sobrar é o
 * que realmente precisa de olho humano.
 *
 * O horário sai de HORA_RELATORIO menos 30 minutos, então mudar a hora do
 * fechamento leva a varredura junto, sem outra variável para esquecer.
 */
const HORA_VARREDURA = (() => {
  const [h, m] = String(HORA_RELATORIO).split(':').map(Number);
  const t = h * 60 + m - 30;
  const hh = Math.floor(((t % 1440) + 1440) % 1440 / 60), mm = ((t % 60) + 60) % 60;
  return `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`;
})();
let ultimaVarredura = null;

function agendarVarreduraOrigem() {
  setInterval(async () => {
    const agora = new Date().toLocaleTimeString('pt-BR',
      { timeZone: 'America/Sao_Paulo', hour: '2-digit', minute: '2-digit' });
    const hoje = relatorio.hojeSP();
    if (agora < HORA_VARREDURA || ultimaVarredura === hoje) return;
    ultimaVarredura = hoje;   // marca antes de rodar: falha não vira repetição
    try {
      const r = await svc.varrerOrigemPendente();
      if (r.encontradas)
        console.log(`VARREDURA DE ORIGEM: ${r.preenchidas}/${r.encontradas} nota(s) ganharam loja`);
      for (const x of r.resultado)
        if (!x.cnpjEmitente) console.log('  sem loja ainda:', x.id, '—', x.resultado);
    } catch (e) {
      // Nunca derruba o processo: é uma faxina, não o caminho da nota.
      console.error('VARREDURA DE ORIGEM falhou:', e.message);
    }
  }, 60000);
}

function agendarRelatorio() {
  setInterval(async () => {
    const agora = new Date().toLocaleTimeString('pt-BR',
      { timeZone: 'America/Sao_Paulo', hour: '2-digit', minute: '2-digit' });
    const hoje = relatorio.hojeSP();
    if (agora < HORA_RELATORIO) return;
    if (ultimoRelatorio.dia !== hoje) ultimoRelatorio = { dia: hoje, tentativas: 0 };
    // No máximo 3 tentativas por dia. Sem este limite, SMTP recusando viraria
    // uma tentativa por minuto a noite inteira.
    if (ultimoRelatorio.tentativas >= MAX_TENTATIVAS) return;
    ultimoRelatorio.tentativas += 1;

    let texto;
    try {
      const r = await relatorio.montar(store, CAMPANHA);
      texto = r.texto;
      if (!email.configurado()) throw new Error('SMTP não configurado');
      await email.enviarTexto({ para: destinatariosRelatorio(),
        assunto: r.assunto, texto: r.texto });
      console.log('RELATORIO DIARIO enviado:', r.assunto);
      ultimoRelatorio.tentativas = MAX_TENTATIVAS;  // sucesso: não tenta mais hoje
    } catch (e) {
      console.error(`RELATORIO DIARIO falhou (tentativa ${ultimoRelatorio.tentativas}` +
        `/${MAX_TENTATIVAS}):`, e.message);
      // O fechamento vai inteiro para o log: assim ele existe e é recuperável
      // mesmo quando o e-mail não sai. Não perder o relatório do dia importa
      // mais do que a forma de entrega.
      if (texto && ultimoRelatorio.tentativas === MAX_TENTATIVAS)
        console.log('RELATORIO DIARIO (nao enviado, conteudo abaixo)\n' + texto);
    }
  }, 60000);
}

const server = http.createServer(async (req, res) => {
  // Atrás do proxy do Render, req.socket.remoteAddress é o proxy — o IP real do
  // participante (que é prova de consentimento LGPD) vem no X-Forwarded-For.
  const ip = (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket.remoteAddress;
  const ua = req.headers['user-agent'] || null;
  const url = new URL(req.url, `http://localhost:${PORT}`);
  const p = url.pathname;

  if (!rateLimit(ip)) return send(res, 429, { erro: 'E-SEG-01', mensagem: 'Muitas requisições. Aguarde.' });

  try {
    // -------- Static --------
    if (req.method === 'GET' && (p === '/' || p === '/index.html')) return serveFile(res, 'index.html', 'text/html');
    if (req.method === 'GET' && p === '/app.js') return serveFile(res, 'app.js', 'application/javascript');
    if (req.method === 'GET' && p === '/logo.svg') return serveFile(res, 'logo.svg', 'image/svg+xml');
    if (req.method === 'GET' && p === '/icone.svg') return serveFile(res, 'icone.svg', 'image/svg+xml');
    // Artes das campanhas. Cada arquivo precisa da sua rota: o servidor não
    // expõe a pasta inteira, serve só o que está declarado aqui.
    if (req.method === 'GET' && p === '/arte-campanha.jpg') return serveFile(res, 'arte-campanha.jpg', 'image/jpeg');
    if (req.method === 'GET' && p === '/arte-natal.jpg') return serveFile(res, 'arte-natal.jpg', 'image/jpeg');
    // Miniatura do Open Graph: o WhatsApp busca esta imagem ao gerar o preview.
    if (req.method === 'GET' && p === '/og-natal.jpg') return serveFile(res, 'og-natal.jpg', 'image/jpeg');
    // Páginas jurídicas (LGPD) — públicas
    if (req.method === 'GET' && (p === '/politica-de-privacidade' || p === '/politica.html'))
      return serveFile(res, 'politica.html', 'text/html');
    if (req.method === 'GET' && (p === '/regulamento' || p === '/regulamento.html'))
      return serveFile(res, 'regulamento.html', 'text/html');
    // Painel administrativo em endereço não-adivinhável (pode ser trocado por env
    // ADMIN_PATH sem novo deploy de código). O antigo /admin devolve 404, como se
    // não existisse painel nenhum.
    const ADMIN_PATH = process.env.ADMIN_PATH || '/gestao-8k42vx';
    if (req.method === 'GET' && p === ADMIN_PATH) return serveFile(res, 'admin.html', 'text/html');
    if (req.method === 'GET' && p === ADMIN_PATH + '.js') return serveFile(res, 'admin.js', 'application/javascript');
    // Terminal do balcão de retirada — endereço próprio, para a equipe deixar
    // aberto no tablet durante o expediente sem expor o painel de gestão.
    const BALCAO_PATH = process.env.BALCAO_PATH || '/retirada-n7p2';
    if (req.method === 'GET' && p === BALCAO_PATH) return serveFile(res, 'balcao.html', 'text/html');
    if (req.method === 'GET' && p === BALCAO_PATH + '.js') return serveFile(res, 'balcao.js', 'application/javascript');

    // -------- API pública --------
    if (req.method === 'GET' && p === '/api/v1/campanha') {
      const c = await store.getCampanha(null, CAMPANHA.id);
      const base = { id: c.id, nome: c.nome, modalidade: c.modalidade,
        dataInicio: c.dataInicio, dataFim: c.dataFim, status: c.status };
      if (c.modalidade === 'COMPRE_GANHE') {
        return send(res, 200, { ...base,
          valorMinimo: core.fromCents(c.valorMinimoCents),
          brinde: c.brindeDescricao,
          dataFimRetirada: c.dataFimRetirada,
          limitePorCpf: c.limitePorCpf,
          retirada: CAMPANHA.retirada || null,
          estoque: await store.contarBrindes(c.id),
        });
      }
      return send(res, 200, { ...base, valorUnidade: c.valorUnidade, qtdPremios: c.qtdPremios,
        autorizada: !!c.numCertificadoSPA, certificadoSPA: c.numCertificadoSPA });
    }

    // Estoque ao vivo: é o que sustenta a cláusula de "não constitui reserva".
    // O cliente consulta ANTES de comprar, em vez de descobrir no balcão.
    if (req.method === 'GET' && p === '/api/v1/estoque') {
      return send(res, 200, await store.contarBrindes(CAMPANHA.id));
    }

    // Relação pública das operações participantes (Cláusula 5 revisada).
    if (req.method === 'GET' && p === '/api/v1/lojas') {
      const c = await store.getCampanha(null, CAMPANHA.id);
      const vistas = new Set();
      const lojas = [];
      for (const l of c.lojas) {
        const nome = l.nome || l.razaoSocial || l.cnpj;
        if (vistas.has(nome)) continue;   // duas filiais, um nome só para o público
        vistas.add(nome);
        lojas.push({ nome, razaoSocial: l.razaoSocial });
      }
      return send(res, 200, { total: lojas.length, lojas });
    }

    if (req.method === 'POST' && p === '/api/v1/participantes') {
      const dados = await body(req);
      return send(res, 201, await svc.cadastrarParticipante(dados, ip, ua));
    }

    if (req.method === 'POST' && p === '/api/v1/notas') {
      const dados = await body(req);
      if (!dados.participanteId) throw pub('E-VAL', 'participanteId obrigatório.');
      const nota = await svc.enviarNota(dados.participanteId, dados, ip, ua);
      // Aviso ao time por e-mail (não bloqueia a resposta ao participante)
      store.q("SELECT count(*)::int AS n FROM nota_fiscal WHERE status='EM_ANALISE'")
        .then(r => email.avisarNotaPendente(r.rows[0].n)).catch(() => {});
      return send(res, 201, nota);
    }

    if (req.method === 'POST' && p === '/api/v1/participantes/login') {
      const { cpf } = await body(req);
      const alvo = String(cpf || '').replace(/\D/g, '');
      const part = await store.getParticipantePorCpfHash(null, core.cpfHash(alvo));
      if (!part) throw pub('E-AUTH-04', 'CPF não cadastrado. Faça seu cadastro primeiro.');
      return send(res, 200, { id: part.id });
    }

    if (req.method === 'GET' && p.match(/^\/api\/v1\/participantes\/[^/]+\/resumo$/)) {
      const id = p.split('/')[4];
      const part = await store.getParticipante(null, id);
      if (!part) throw pub('E-404', 'Participante não encontrado.');
      const c = await store.getCampanha(null, CAMPANHA.id);

      // Só as notas DESTA campanha: quem participou das bicicletas não pode
      // ver aquele acumulado contando para o Natal.
      const notas = await store.notasDoParticipante(null, id, null, c.id);
      const notasPublicas = notas.map(n => ({ ...n,
        valorTotal: core.fromCents(n.valorTotalCents),
        valorElegivel: core.fromCents(n.valorElegivelCents) }));

      if (c.modalidade === 'COMPRE_GANHE') {
        const V = notas.filter(n => n.status === 'APROVADA')
          .reduce((s, n) => s + n.valorElegivelCents, 0);
        const direito = await store.getDireito(null, c.id, id);
        return send(res, 200, {
          modalidade: 'COMPRE_GANHE',
          participante: { id: part.id, nome: part.nome, cpf: svc.mascararCpf(part.cpf) },
          valorElegivel: core.fromCents(V),
          minimo: core.fromCents(c.valorMinimoCents),
          faltam: core.fromCents(Math.max(0, c.valorMinimoCents - V)),
          progresso: Math.min(100, Math.round((V / c.valorMinimoCents) * 100)),
          direito: svc.publicoDireito(direito, c),
          brinde: c.brindeDescricao,
          retirada: CAMPANHA.retirada || null,
          dataFimRetirada: c.dataFimRetirada,
          estoque: await store.contarBrindes(c.id),
          notas: notasPublicas,
        });
      }

      const nums = await store.numerosDoParticipante(null, id, 'ATIVO');
      return send(res, 200, {
        modalidade: 'SORTEIO',
        participante: svc.publicoParticipante(part),
        notas: notasPublicas,
        numeros: nums.map(n => `${n.serie}-${n.numero}`),
      });
    }

    // -------- Auth admin --------
    if (req.method === 'POST' && p === '/api/v1/admin/login') {
      const { email, senha } = await body(req);
      const u = await store.getUsuarioPorEmail(null, String(email || ''));
      // Confere a senha mesmo com usuário inexistente: sem isso, a diferença de
      // tempo de resposta revelaria quais e-mails existem.
      const ok = u ? store.conferirSenha(senha, u.senhaHash)
                   : store.conferirSenha(senha, store.hashSenha('inexistente'));
      if (!u || !ok) {
        await store.auditar(null, { entidade: 'usuario', acao: 'LOGIN_FALHA', usuario: String(email || ''), ip, userAgent: ua });
        throw pub('E-AUTH-01', 'E-mail ou senha incorretos.');
      }
      await store.auditar(null, { entidade: 'usuario', entidadeId: u.id, acao: 'LOGIN', usuario: u.email, ip, userAgent: ua });
      return send(res, 200, { token: novaSessao(u.email, u.perfil), nome: u.nome, perfil: u.perfil });
    }

    // -------- API do balcão de retirada (protegida) --------
    // Perfil BALCAO só enxerga estas rotas: consultar um CPF e registrar a
    // entrega. Não modera notas, não exporta lista, não acessa a auditoria —
    // é um terminal de atendimento, operado no piso durante o expediente.
    if (p.startsWith('/api/v1/balcao/')) {
      const s = auth(req, url);
      if (!s) return send(res, 401, { erro: 'E-AUTH-02', mensagem: 'Não autenticado.' });
      if (!['ADMIN', 'BALCAO'].includes(s.perfil))
        return send(res, 403, { erro: 'E-AUTH-05', mensagem: 'Perfil sem acesso ao balcão.' });

      if (req.method === 'POST' && p === '/api/v1/balcao/consultar') {
        const { cpf } = await body(req);
        return send(res, 200, await svc.consultarCpf(cpf));
      }
      if (req.method === 'POST' && p === '/api/v1/balcao/entregar') {
        const d = await body(req);
        return send(res, 200, await svc.entregarBrinde({
          direitoId: d.direitoId, atendente: s.usuario,
          documentoConferido: d.documentoConferido, observacao: d.observacao,
        }, ip));
      }
      if (req.method === 'GET' && p === '/api/v1/balcao/estoque') {
        return send(res, 200, await store.contarBrindes(CAMPANHA.id));
      }
      if (req.method === 'GET' && p === '/api/v1/balcao/fila') {
        const lista = await store.listarDireitos(CAMPANHA.id, 'QUALIFICADO');
        return send(res, 200, lista.map(d => ({
          id: d.id, nome: d.nome, cpf: svc.mascararCpf(d.cpf),
          valorApurado: core.fromCents(d.valorApuradoCents), qualificadoEm: d.qualificadoEm,
        })));
      }
      // Foto da nota, para a conferência no balcão.
      if (req.method === 'GET' && p.match(/^\/api\/v1\/balcao\/notas\/[^/]+\/foto$/)) {
        const f = await store.getFoto(p.split('/')[5]);
        if (!f) return send(res, 404, { erro: 'E-404', mensagem: 'Foto não encontrada.' });
        res.writeHead(200, { 'Content-Type': f.mime, 'Cache-Control': 'private, max-age=300' });
        return res.end(f.bytes);
      }
      return send(res, 404, { erro: 'E-404', mensagem: 'Rota não encontrada.' });
    }

    // -------- API admin (protegida) --------
    if (p.startsWith('/api/v1/admin/')) {
      const s = auth(req, url);
      if (!s) return send(res, 401, { erro: 'E-AUTH-02', mensagem: 'Não autenticado.' });
      if (s.perfil === 'BALCAO')
        return send(res, 403, { erro: 'E-AUTH-05', mensagem: 'Perfil de balcão não acessa a gestão.' });
      const usuario = s.usuario;

      if (req.method === 'GET' && p === '/api/v1/admin/brindes') {
        const status = url.searchParams.get('status') || null;
        const lista = await store.listarDireitos(CAMPANHA.id, status);
        return send(res, 200, {
          estoque: await store.contarBrindes(CAMPANHA.id),
          direitos: lista.map(d => ({
            id: d.id, nome: d.nome, cpf: svc.mascararCpf(d.cpf),
            telefone: d.telefone, email: d.email, status: d.status,
            valorApurado: core.fromCents(d.valorApuradoCents),
            qualificadoEm: d.qualificadoEm, retiradoEm: d.retiradoEm,
            atendente: d.atendente, observacao: d.observacao,
          })),
        });
      }

      // Relatório de entregas para a prestação de contas da campanha de Natal.
      if (req.method === 'GET' && p === '/api/v1/admin/export/brindes.csv') {
        const lista = await store.listarDireitos(CAMPANHA.id, null);
        const linhas = ['cpf;nome;telefone;email;status;valor_apurado;qualificado_em;retirado_em;atendente;documento_conferido'];
        for (const d of lista) {
          linhas.push([
            String(d.cpf || '').replace(/\D/g, ''), d.nome, d.telefone || '', d.email || '',
            d.status, core.fromCents(d.valorApuradoCents),
            dataHoraSCPC(d.qualificadoEm), d.retiradoEm ? dataHoraSCPC(d.retiradoEm) : '',
            d.atendente || '', d.documentoConferido || '',
          ].map(v => String(v).replace(/;/g, ',')).join(';'));
        }
        res.writeHead(200, { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': 'attachment; filename=brindes_natal_2026.csv' });
        return res.end(linhas.join('\r\n'));
      }

      if (req.method === 'GET' && p === '/api/v1/admin/dashboard') {
        const campanha = await store.getCampanha(null, CAMPANHA.id);
        const notas = await store.listarNotas(null, campanha.id);
        const porStatus = notas.reduce((a, n) => (a[n.status] = (a[n.status] || 0) + 1, a), {});
        // Participantes DESTA campanha, não o total de cadastros da plataforma.
        // O cadastro é permanente e atravessa campanhas: contar todos fazia o
        // painel do Natal exibir também quem só participou das bicicletas.
        const { rows: pc } = await store.q(
          'SELECT count(DISTINCT participante_id)::int AS c FROM nota_fiscal WHERE campanha_id = $1',
          [campanha.id]);
        const comum = {
          modalidade: campanha.modalidade,
          campanha: campanha.nome,
          notas: notas.length, notasPorStatus: porStatus,
          // Duas coisas diferentes, que antes vinham num número só:
          //   comprasComprovadas = tudo que foi aprovado nesta campanha. Quem
          //     gastou R$500 entra com R$500, e quem ainda não atingiu a meta
          //     também conta. É o piso da compra que a promoção comprovou.
          //   valorEmBrindes = a parte que de fato virou direito a panettone,
          //     ou seja, a meta vezes quem qualificou.
          valorValidado: core.fromCents(notas.filter(n => n.status === 'APROVADA').reduce((t, n) => t + n.valorElegivelCents, 0)),
          participantes: pc[0].c,
          cadastrosPlataforma: (await store.listarParticipantes(null)).length,
          // De onde vem o movimento: valor aprovado por família e por segmento,
          // com o percentual sobre o total — é a pergunta que a coordenação faz.
          porFamilia: agrupar(notas, 'familia'),
          porSegmento: agrupar(notas, 'segmento'),
          // Terceiro nível: operação por operação, com o segmento junto para o
          // painel aninhar cada loja dentro do seu segmento.
          porLoja: agrupar(notas, 'loja'),
          // Notas já aprovadas que ainda não têm loja. Como a aprovação não
          // exige mais a origem, este número é a fila de conferência interna —
          // precisa chegar a zero antes do fechamento da campanha.
          aguardandoOrigem: notas.filter(
            n => n.status === 'APROVADA' && !n.chaveNfe && !n.cnpjEmitente).length,
        };
        if (campanha.modalidade === 'COMPRE_GANHE') {
          const e = await store.contarBrindes(campanha.id);
          return send(res, 200, { ...comum, estoque: e, brinde: campanha.brindeDescricao,
            valorMinimo: core.fromCents(campanha.valorMinimoCents) });
        }
        return send(res, 200, { ...comum,
          numerosAtivos: await store.contarNumeros(null, 'ATIVO'),
          numerosInutilizados: await store.contarNumeros(null, 'INUTILIZADO'),
          autorizadaSPA: !!campanha.numCertificadoSPA,
        });
      }
      // Baixa de estoque sem participante: divulgação, influenciador, unidade
      // danificada. Não mexe no estoque_total (o regulamento publicou 300) —
      // entra como saída registrada e com motivo na trilha de auditoria.
      if (req.method === 'POST' && p === '/api/v1/admin/estoque/baixa') {
        const d = await body(req);
        const quantidade = parseInt(d.quantidade, 10) || 0;
        const motivo = String(d.motivo || '').trim();
        if (quantidade < 1) throw pub('E-BAIXA-02', 'Informe uma quantidade de ao menos 1.');
        if (motivo.length < 5) throw pub('E-BAIXA-03', 'Descreva o motivo da baixa (mínimo 5 caracteres).');
        const r = await store.registrarBaixaEstoque({
          campanhaId: CAMPANHA.id, quantidade, motivo, usuario, ip,
        });
        return send(res, 200, { ...r, estoque: await store.contarBrindes(CAMPANHA.id) });
      }
      if (req.method === 'GET' && p === '/api/v1/admin/estoque/baixas') {
        return send(res, 200, {
          baixas: await store.listarBaixasEstoque(CAMPANHA.id),
          estoque: await store.contarBrindes(CAMPANHA.id),
        });
      }

      // Sonda da SEFAZ: consulta um QR e mostra o que a página devolveu, sem
      // gravar nada e sem tocar em nota nenhuma. Serve para provar que a
      // consulta funciona antes de ligar a aprovação automática — e, depois,
      // para entender um caso que não conferiu.
      if (req.method === 'POST' && p === '/api/v1/admin/sefaz/sonda') {
        const d = await body(req);
        const qr = String(d.qr || '').trim();
        if (!qr) throw pub('E-SEFAZ-00', 'Cole o conteúdo do QR da nota.');
        const r = await sefaz.sondar(qr);
        console.log('SONDA SEFAZ:', JSON.stringify({
          url: r.url, httpStatus: r.httpStatus, valorCents: r.valorCents,
          data: r.data, cnpj: r.cnpj, via: r.via, erro: r.erro,
        }));
        return send(res, 200, r);
      }
      // Histórico das conferências, com ou sem sucesso. É a prova, na prestação
      // de contas, de que o valor aprovado veio da SEFAZ.
      if (req.method === 'GET' && p === '/api/v1/admin/sefaz/validacoes') {
        const campanhaId = url.searchParams.get('campanha') || CAMPANHA.id;
        return send(res, 200, {
          validacoes: await store.validacoesSefaz(campanhaId === 'todas' ? null : campanhaId),
        });
      }

      // ---- e-mail e fechamento do dia ----
      // Testa a conexão com o servidor de e-mail sem mandar mensagem nenhuma:
      // serve para confirmar host, porta e senha antes de depender do envio.
      if (req.method === 'POST' && p === '/api/v1/admin/email/teste') {
        try { return send(res, 200, await email.testarConexao()); }
        catch (e) { return send(res, 200, { ok: false, erro: e.message }); }
      }
      // Monta o fechamento e devolve o texto, sem enviar. Para conferir.
      if (req.method === 'GET' && p === '/api/v1/admin/relatorio') {
        return send(res, 200, await relatorio.montar(store, CAMPANHA));
      }
      // Monta e envia agora, para os destinatários configurados.
      if (req.method === 'POST' && p === '/api/v1/admin/relatorio/enviar') {
        const r = await relatorio.enviar(store, CAMPANHA, destinatariosRelatorio());
        return send(res, 200, { enviado: true, assunto: r.assunto, para: destinatariosRelatorio() });
      }
      // Roda a leitura automática nas notas que ainda estão em análise.
      if (req.method === 'POST' && p === '/api/v1/admin/leitura/pendentes') {
        const pend = (await store.listarNotas(null, CAMPANHA.id))
          .filter(n => n.status === 'EM_ANALISE');
        const saida = [];
        for (const n of pend) {
          try { saida.push({ id: n.id, ...(await svc.conferirFoto(n.id)) }); }
          catch (e) { saida.push({ id: n.id, erro: e.message }); }
        }
        return send(res, 200, { analisadas: saida.length, resultado: saida });
      }

      // Simulação da leitura: roda os leitores nas notas JÁ aprovadas e mostra
      // o que teriam achado, sem gravar nem alterar nada. Como essas notas já
      // passaram por conferência humana, serve para medir a taxa de acerto.
      if (req.method === 'POST' && p === '/api/v1/admin/leitura/simular') {
        const d = await body(req);
        const limite = Math.min(parseInt(d.limite, 10) || 5, 20);
        const ocr = require('./ocr');
        const ia = require('./ocr-ia');
        const alvo = (await store.listarNotas(null, CAMPANHA.id))
          .filter(n => n.chaveNfe && n.status === 'APROVADA')
          .sort((a, b) => new Date(b.criadoEm) - new Date(a.criadoEm))
          .slice(0, limite);
        const saida = [];
        for (const n of alvo) {
          const foto = await store.getFoto(n.id);
          if (!foto) { saida.push({ id: n.id.slice(3, 11), erro: 'sem foto' }); continue; }
          let leitura = ia.configurado() ? await ia.lerCupom(foto.bytes) : { ok: false, erro: 'IA desligada' };
          const erroIa = leitura.ok ? null : leitura.erro;
          if (!leitura.ok) leitura = await ocr.lerCupom(foto.bytes);
          const v = ocr.conferir(leitura, n);
          saida.push({ id: n.id.slice(3, 11), leitor: leitura.via || 'tesseract', erroIa,
            ms: leitura.ms, informado: n.valorTotalCents, lido: v.valorLidoCents,
            chave: v.chaveConfere, valor: v.valorConfere, aprovaria: v.aprova });
        }
        return send(res, 200, {
          testadas: saida.length,
          aprovariaSozinho: saida.filter(r => r.aprovaria).length,
          resultado: saida,
        });
      }

      // Preenche a origem das notas que ficaram sem loja.
      //
      // Nota antiga cadastrada sem QR entrou sem chave e sem CNPJ: aparece no
      // relatório como "Sem CNPJ" e não prova que a compra foi em loja
      // participante. A foto, porém, traz a chave ou o CNPJ impresso. Aqui o
      // leitor passa nessas fotos e grava o que achou — pela mesma porta da
      // moderação (completarOrigem), que valida dígito verificador, unicidade
      // da chave e lista de lojas participantes. O que não for lido com
      // certeza fica como está e sai no relatório para olho humano.
      //
      // DUAS leituras têm de coincidir. Em 04/12 a mesma foto foi lida duas
      // vezes e deu resposta diferente: num cupom o leitor devolveu o número do
      // cartão como se fosse chave, e numa nota de serviço trocou um dígito do
      // CNPJ (…57802761 em vez de …57902761). Uma leitura só não é prova. Com
      // duas, o erro teria de se repetir igual — e erro de leitura não costuma
      // repetir. O que divergir não é gravado: sai no relatório para olho
      // humano, que é o comportamento certo quando não há certeza.
      //
      // aplicar=false (padrão) só mostra o que seria gravado.
      // manual: [{ id, cnpjEmitente }] grava origem conferida a olho, pela
      // mesma porta (completarOrigem valida loja participante do mesmo jeito).
      if (req.method === 'POST' && p === '/api/v1/admin/leitura/origem') {
        const d = await body(req);
        const aplicar = d.aplicar === true;
        const manual = Array.isArray(d.manual) ? d.manual : [];
        const ocr = require('./ocr');
        const ia = require('./ocr-ia');

        const manuais = [];
        for (const m of manual) {
          try {
            const nova = await svc.completarOrigem(m.id,
              { chaveNfe: m.chaveNfe, cnpjEmitente: m.cnpjEmitente },
              `moderacao-manual (${usuario})`, ip);
            manuais.push({ id: m.id, resultado: 'gravada',
              gravou: { chaveNfe: nova.chaveNfe, cnpjEmitente: nova.cnpjEmitente } });
          } catch (e) { manuais.push({ id: m.id, resultado: `recusada — ${e.message}` }); }
        }

        const alvo = (await store.listarNotas(null, CAMPANHA.id))
          .filter(n => !n.chaveNfe && !n.cnpjEmitente
                       && ['APROVADA', 'EM_ANALISE'].includes(n.status));
        const saida = [];
        const ler = async (bytes) => {
          let l = ia.configurado() ? await ia.lerCupom(bytes) : { ok: false, erro: 'IA desligada' };
          if (!l.ok) l = await ocr.lerCupom(bytes);
          return l;
        };
        for (const n of alvo) {
          const linha = { id: n.id, status: n.status, valorCents: n.valorTotalCents };
          const foto = await store.getFoto(n.id);
          if (!foto) { saida.push({ ...linha, resultado: 'sem foto' }); continue; }
          const l1 = await ler(foto.bytes);
          if (!l1.ok) { saida.push({ ...linha, resultado: `leitura falhou: ${l1.erro}` }); continue; }
          const l2 = await ler(foto.bytes);
          if (!l2.ok) { saida.push({ ...linha, resultado: `2ª leitura falhou: ${l2.erro}` }); continue; }

          const soDigitos = (v) => { const s = String(v || '').replace(/\D/g, ''); return s || null; };
          const ch = (l) => (l.chavesLidas || [])[0] || null;
          const cn = (l) => { const s = soDigitos(l.cnpj); return s && s.length === 14 ? s : null; };
          // Só sobrevive o que as duas leituras disseram igual.
          const chave = ch(l1) && ch(l1) === ch(l2) ? ch(l1) : null;
          const cnpj = cn(l1) && cn(l1) === cn(l2) ? cn(l1) : null;

          linha.leitor = l1.via || 'tesseract';
          linha.chaveLida = chave;
          linha.cnpjLido = cnpj;
          linha.divergiu = { chave: ch(l1) !== ch(l2), cnpj: cn(l1) !== cn(l2) };
          if (!chave && !cnpj) {
            const motivo = (ch(l1) || ch(l2) || cn(l1) || cn(l2))
              ? 'as duas leituras não bateram — confira a olho'
              : 'nada legível na foto';
            saida.push({ ...linha, resultado: motivo }); continue;
          }
          if (!aplicar) { saida.push({ ...linha, resultado: 'pronta para gravar' }); continue; }

          // Chave primeiro: ela prova a nota inteira e traz o CNPJ dentro.
          // Se a chave não passar na validação, tenta o CNPJ impresso.
          let gravou = null, erros = [];
          for (const tentativa of [chave ? { chaveNfe: chave } : null, cnpj ? { cnpjEmitente: cnpj } : null]) {
            if (!tentativa || gravou) continue;
            try {
              const nova = await svc.completarOrigem(n.id, tentativa, 'leitura-automatica', ip);
              gravou = { chaveNfe: nova.chaveNfe, cnpjEmitente: nova.cnpjEmitente };
            } catch (e) { erros.push(`${Object.keys(tentativa)[0]}: ${e.message}`); }
          }
          saida.push({ ...linha, resultado: gravou ? 'gravada' : `recusada — ${erros.join(' / ')}`, gravou });
        }
        return send(res, 200, {
          aplicar, encontradas: saida.length,
          gravadas: saida.filter(r => r.resultado === 'gravada').length,
          manuais, resultado: saida,
        });
      }

      // Campanhas existentes, para o seletor do painel.
      if (req.method === 'GET' && p === '/api/v1/admin/campanhas') {
        return send(res, 200, { atual: CAMPANHA.id, campanhas: await store.listarCampanhas() });
      }

      if (req.method === 'GET' && p === '/api/v1/admin/notas') {
        // Sem parâmetro, mostra a campanha ATIVA. Antes vinha tudo junto e as
        // notas das bicicletas se misturavam com as do Natal na moderação.
        const campanhaId = url.searchParams.get('campanha') || CAMPANHA.id;
        const notas = await store.listarNotas(null, campanhaId === 'todas' ? null : campanhaId);
        // Nome de quem enviou, para a moderação não precisar cruzar IDs à mão.
        const parts = await store.listarParticipantes(null);
        const quem = new Map(parts.map(pt => [pt.id, { nome: pt.nome, cpf: svc.mascararCpf(pt.cpf) }]));
        return send(res, 200, notas.map(n => ({
          ...n, valorTotal: core.fromCents(n.valorTotalCents),
          valorElegivel: core.fromCents(n.valorElegivelCents), fotoUrl: `/api/v1/admin/notas/${n.id}/foto`,
          participanteNome: (quem.get(n.participanteId) || {}).nome || '—',
          participanteCpf: (quem.get(n.participanteId) || {}).cpf || '',
          ...segmentoDaNota(n.cnpjEmitente),
        })));
      }
      if (req.method === 'GET' && p === '/api/v1/admin/participantes') {
        return send(res, 200, (await store.listarParticipantes(null)).map(svc.publicoParticipante));
      }
      // Evidência da nota — servida do banco, só para quem está autenticado.
      if (req.method === 'GET' && p.match(/^\/api\/v1\/admin\/notas\/[^/]+\/foto$/)) {
        const f = await store.getFoto(p.split('/')[5]);
        if (!f) return send(res, 404, { erro: 'E-404', mensagem: 'Foto não encontrada.' });
        res.writeHead(200, { 'Content-Type': f.mime, 'Cache-Control': 'private, max-age=300' });
        return res.end(f.bytes);
      }
      if (req.method === 'POST' && p.match(/^\/api\/v1\/admin\/notas\/[^/]+\/aprovar$/)) {
        const notaId = p.split('/')[5];
        const d = await body(req);
        // A origem é OPCIONAL aqui, de propósito.
        //
        // Por um dia ela foi obrigatória, e o efeito prático foi ruim: quem
        // modera costuma estar no celular, onde abrir a foto e transcrever 44
        // dígitos é inviável — e a nota ficava parada, com o cliente esperando
        // no balcão. Decisão da coordenação (05/12): aprova primeiro, o cliente
        // retira, e a loja é preenchida depois pela moderação no computador,
        // pelo filtro "Sem loja" do painel.
        //
        // O que se perde: entre a aprovação e o preenchimento, a nota conta sem
        // prova de que a compra foi em loja participante. O que segura isso é a
        // conferência posterior — por isso o painel e o fechamento diário
        // mostram quantas estão nesse estado, para a fila não virar esquecimento.
        if (d && (d.chaveNfe || d.cnpjEmitente))
          await svc.completarOrigem(notaId, d, usuario, ip);
        return send(res, 200, await svc.aprovarNota(notaId, usuario, ip));
      }
      if (req.method === 'POST' && p.match(/^\/api\/v1\/admin\/notas\/[^/]+\/rejeitar$/)) {
        const { motivo } = await body(req);
        return send(res, 200, await svc.rejeitarNota(p.split('/')[5], motivo || 'Não especificado', usuario, ip));
      }
      if (req.method === 'POST' && p.match(/^\/api\/v1\/admin\/notas\/[^/]+\/cancelar$/)) {
        const { motivo } = await body(req);
        return send(res, 200, await svc.cancelarNota(p.split('/')[5], motivo || 'Não especificado', usuario, ip));
      }
      if (req.method === 'POST' && p === '/api/v1/admin/sorteio/apurar') {
        const { numeroSorteado } = await body(req);
        const n = String(numeroSorteado || '').replace(/\D/g, '');
        if (n.length < 1 || n.length > 5) throw pub('E-SORT', 'Informe o número sorteado na plataforma (1 a 5 dígitos).');
        return send(res, 200, await svc.apurar(n, usuario, ip));
      }
      if (req.method === 'GET' && p === '/api/v1/admin/auditoria') {
        return send(res, 200, {
          integridade: await store.verificarAuditoria(),
          numeros: await store.verificarNumeros(),
          registros: await store.listarAuditoria(200),
        });
      }
      // ---- LISTA DE PARTICIPANTES no layout do SCPC (Nota 23, de 16/04/2026) ----
      // Carga na aba "Apurações" da "Prestação de Contas". CSV, separador vírgula,
      // aspas duplas como delimitador opcional, máx. 250MB por arquivo.
      // Cabeçalho exato: cpf,cnpj,nome,numero_serie,elemento_sorteavel,data_hora_participacao,email,telefone,estrangeiro
      if (req.method === 'GET' && p === '/api/v1/admin/export/lista-participantes-scpc.csv') {
        const lista = await store.listaSCPC();
        const linhas = ['cpf,cnpj,nome,numero_serie,elemento_sorteavel,data_hora_participacao,email,telefone,estrangeiro'];
        for (const r of lista) {
          linhas.push([
            String(r.cpf || '').replace(/\D/g, ''),               // 1 cpf — 11 dígitos
            '',                                                   // 2 cnpj — vazio (participantes são pessoas físicas)
            csvEsc(r.nome || ''),                                 // 3 nome — 6..100
            String(parseInt(r.serie, 10)),                        // 4 numero_serie — 1..8 dígitos
            String(r.numero),                                     // 5 elemento_sorteavel — 1..5 dígitos
            dataHoraSCPC(r.emitidoEm),                            // 6 data_hora_participacao
            csvEsc(r.email || ''),                                // 7 email (opcional)
            csvEsc(String(r.telefone || '').replace(/\D/g, '')),  // 8 telefone (opcional)
            '',                                                   // 9 estrangeiro (opcional: sim/yes)
          ].join(','));
        }
        res.writeHead(200, { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': 'attachment; filename=lista_participantes_scpc.csv' });
        return res.end(linhas.join('\r\n'));
      }

      // Valida a lista contra as regras do SCPC antes de enviar (evita recusa do arquivo)
      if (req.method === 'GET' && p === '/api/v1/admin/export/lista-participantes-scpc/validar') {
        const lista = await store.listaSCPC();
        const problemas = [];
        for (const r of lista) {
          const cpf = String(r.cpf || '').replace(/\D/g, '');
          const nome = String(r.nome || '');
          const tel = String(r.telefone || '').replace(/\D/g, '');
          const email = String(r.email || '');
          if (cpf.length !== 11) problemas.push({ numero: r.numero, cpf, erro: 'CPF deve ter 11 dígitos.' });
          if (nome.length < 6 || nome.length > 100) problemas.push({ numero: r.numero, cpf, erro: `Nome deve ter 6 a 100 caracteres (tem ${nome.length}).` });
          if (String(r.numero).length > 5) problemas.push({ numero: r.numero, cpf, erro: 'Elemento sorteável excede 5 dígitos.' });
          if (String(parseInt(r.serie, 10)).length > 8) problemas.push({ numero: r.numero, cpf, erro: 'Número de série excede 8 dígitos.' });
          if (email && (email.length < 6 || email.length > 70)) problemas.push({ numero: r.numero, cpf, erro: `E-mail deve ter 6 a 70 caracteres (tem ${email.length}).` });
          if (tel && (tel.length < 10 || tel.length > 20)) problemas.push({ numero: r.numero, cpf, erro: `Telefone deve ter 10 a 20 caracteres (tem ${tel.length}).` });
        }
        return send(res, 200, { totalLinhas: lista.length, ok: problemas.length === 0, problemas: problemas.slice(0, 200), totalProblemas: problemas.length });
      }

      if (req.method === 'GET' && p === '/api/v1/admin/export/participantes.csv') {
        const rows = [['id', 'nome', 'cpf_mascarado', 'cidade', 'uf', 'valor_elegivel', 'numeros_ativos']];
        (await store.listarParticipantes(null)).forEach(pt =>
          rows.push([pt.id, pt.nome, svc.mascararCpf(pt.cpf), pt.cidade, pt.uf, core.fromCents(pt.valorElegivelCents), pt.numerosAtivos]));
        const csv = rows.map(r => r.join(';')).join('\n');
        res.writeHead(200, { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': 'attachment; filename=participantes.csv' });
        return res.end(csv);
      }
    }

    return send(res, 404, { erro: 'E-404', mensagem: 'Rota não encontrada.' });
  } catch (e) { return erroHandler(res, e); }
});

function serveFile(res, rel, type) {
  try {
    const data = fs.readFileSync(path.join(__dirname, rel));
    // HTML/JS nunca ficam em cache: com a campanha no ar, um celular preso numa
    // versão antiga da página significa bug "fantasma" que já foi corrigido no
    // servidor. Imagens podem ser guardadas (mudam raramente e pesam mais).
    const cache = (type === 'text/html' || type === 'application/javascript')
      ? 'no-store' : 'public, max-age=86400';
    res.writeHead(200, { 'Content-Type': `${type}; charset=utf-8`, 'Cache-Control': cache });
    res.end(data);
  } catch { res.writeHead(404); res.end('Not found'); }
}
function pub(c, m) { const e = new Error(m); e.publico = true; e.codigo = c; return e; }

/**
 * Segmento e família de uma nota, a partir do CNPJ emitente.
 *
 * O segmento fino já estava cadastrado em cada loja (o texto antes do "·" em
 * lojasNomes). A família agrupa em três — Alimentação, Varejo, Serviços e
 * saúde — que é como a coordenação pergunta de onde vem o movimento.
 */
function segmentoDaNota(cnpj) {
  // 'loja' vem preenchida nos três casos: agrupar por operação precisa de uma
  // chave sempre, senão as notas sem loja somem do detalhamento em vez de
  // aparecerem como o que são.
  if (!cnpj) return { segmento: 'Sem CNPJ', familia: 'Sem CNPJ', loja: 'Sem CNPJ' };
  const l = (CAMPANHA.lojasNomes || {})[cnpj];
  if (!l) return { segmento: 'Não cadastrada', familia: 'Não cadastrada', loja: `CNPJ ${cnpj}` };

  const segmento = String(l.razao || '').split('·')[0].trim() || 'Outros';
  const familia = (CAMPANHA.familiasPorSegmento || {})[segmento] || 'Outros';
  return { segmento, familia, loja: l.nome };
}

/**
 * Agrupa notas aprovadas por chave (família, segmento ou loja), com valor e %.
 *
 * Ao agrupar por loja, cada linha carrega também o segmento a que ela pertence
 * — é o que permite o painel abrir o detalhe operação por operação dentro do
 * segmento, em vez de mostrar uma lista solta de lojas.
 */
function agrupar(notas, campo) {
  const aprovadas = notas.filter(n => n.status === 'APROVADA');
  const total = aprovadas.reduce((t, n) => t + n.valorElegivelCents, 0);
  const mapa = new Map();
  for (const n of aprovadas) {
    const s = segmentoDaNota(n.cnpjEmitente);
    const k = s[campo];
    const atual = mapa.get(k) || { chave: k, notas: 0, valorCents: 0, segmento: s.segmento };
    atual.notas += 1; atual.valorCents += n.valorElegivelCents;
    mapa.set(k, atual);
  }

  // Por operação, as participantes SEM nota também entram, zeradas. "Quem não
  // vendeu nada na campanha" é informação de coordenação tão útil quanto o
  // ranking — e sem isto a loja simplesmente sumia do painel, o que parecia
  // erro (foi o caso de Óticas Maya, que existe e estava invisível).
  // Vale para segmento pelo mesmo motivo: se o único segmento de uma família
  // ficou sem nota, ele sumia e levava junto as lojas dele.
  if (campo === 'loja' || campo === 'segmento') {
    for (const l of Object.values(CAMPANHA.lojasNomes || {})) {
      const segmento = String(l.razao || '').split('·')[0].trim() || 'Outros';
      const k = campo === 'loja' ? l.nome : segmento;
      if (mapa.has(k)) continue;
      mapa.set(k, { chave: k, notas: 0, valorCents: 0, segmento });
    }
  }
  return [...mapa.values()]
    .map(x => ({ ...x, valor: core.fromCents(x.valorCents),
                 percentual: total ? Math.round((x.valorCents / total) * 1000) / 10 : 0 }))
    .sort((a, b) => b.valorCents - a.valorCents);
}

// Escape CSV conforme SCPC: aspas duplas como delimitador opcional; obrigatório
// quando o conteúdo tiver vírgula (ex.: "Razão Social, ME"). Aspas internas são duplicadas.
function csvEsc(v) {
  const s = String(v ?? '');
  return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}
// data_hora_participacao no formato DD/MM/AAAA HH:MM:SS, sempre no fuso de Brasília
// (o servidor em produção roda em UTC; sem isso a hora sairia adiantada).
function dataHoraSCPC(iso) {
  const d = new Date(iso);
  if (isNaN(d)) return '';
  const f = new Intl.DateTimeFormat('pt-BR', {
    timeZone: 'America/Sao_Paulo', day: '2-digit', month: '2-digit', year: 'numeric',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
  });
  const x = Object.fromEntries(f.formatToParts(d).map(y => [y.type, y.value]));
  return `${x.day}/${x.month}/${x.year} ${x.hour}:${x.minute}:${x.second}`;
}

async function subir() {
  // O banco é criado/migrado antes de aceitar a primeira requisição. Se falhar,
  // o processo morre e o Render mantém a versão anterior no ar — melhor do que
  // atender participante com banco meio configurado.
  await store.init(CAMPANHA);
  // Correções pontuais (idempotentes). Nunca derrubam o boot.
  try { await require('./migracoes')(store); }
  catch (e) { console.error('Migração pontual falhou (sistema sobe mesmo assim):', e.message); }
  agendarVarreduraOrigem();
  agendarRelatorio();
  server.listen(PORT, '0.0.0.0', () => {
    console.log('\n  ╔══════════════════════════════════════════════════════╗');
    console.log('  ║   Aldeia Premia · Shopping Aldeia da Serra            ║');
    console.log('  ╚══════════════════════════════════════════════════════╝\n');
    console.log(`  Portal:   http://localhost:${PORT}`);
    console.log(`  Relatório: ${email.configurado()
      ? destinatariosRelatorio().join(', ') + ' às ' + HORA_RELATORIO + 'h'
      : 'desligado (faltam variáveis SMTP_*)'}`);
    console.log(`  Leitura automática da foto: ${svc.leituraLigada() ? 'ligada' : 'DESLIGADA'}`);
    console.log(`  Painel:   http://localhost:${PORT}${process.env.ADMIN_PATH || '/gestao-8k42vx'}`);
    console.log(`  Balcão:   http://localhost:${PORT}${process.env.BALCAO_PATH || '/retirada-n7p2'}`);
    console.log(`  Banco:    conectado`);
    console.log(`  Campanha: ${CAMPANHA.nome} (${CAMPANHA.modalidade || 'SORTEIO'})`);
    console.log(`  Período:  ${CAMPANHA.dataInicio} a ${CAMPANHA.dataFim}`);
    if (CAMPANHA.modalidade === 'COMPRE_GANHE') {
      console.log(`  Brinde:   ${CAMPANHA.brindeDescricao} — ${CAMPANHA.estoqueTotal} unidades`);
      console.log(`  Mínimo:   R$ ${(CAMPANHA.valorMinimoCents / 100).toFixed(2)} · retirada até ${CAMPANHA.dataFimRetirada}`);
      console.log(`  SPA/MF:   dispensada (compre e ganhe, sem sorteio ou vale-brinde)\n`);
    } else {
      console.log(`  SPA/MF:   ${CAMPANHA.numCertificadoSPA || 'certificado ainda não informado (modo pré-autorização)'}\n`);
    }
  });
}

if (require.main === module) {
  subir().catch(e => { console.error('Falha ao subir:', e.message); process.exit(1); });
}
module.exports = { server, subir };
