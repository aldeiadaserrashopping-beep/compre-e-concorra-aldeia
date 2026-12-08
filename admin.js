'use strict';
let TOKEN = null;
const $ = (id) => document.getElementById(id);
const money = (v) => Number(v).toLocaleString('pt-BR',
  { style: 'currency', currency: 'BRL' });  // R$ 13.456,78 — com separador de milhar
const msg = (id, t, ok) => { $(id).innerHTML = `<div class="msg ${ok ? 'ok' : 'err'}">${t}</div>`; };
const api = async (url, method = 'GET', body) => {
  const h = { 'Content-Type': 'application/json' };
  if (TOKEN) h['Authorization'] = 'Bearer ' + TOKEN;
  const r = await fetch(url, { method, headers: h, body: body ? JSON.stringify(body) : undefined });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error((d.mensagem || 'Erro') + (d.erro ? ` [${d.erro}]` : ''));
  return d;
};

/**
 * Guarda o token na aba (sessionStorage), para que atualizar a página não
 * derrube quem está moderando. Some quando a aba fecha, e o token em si já
 * expira em 8 horas pela assinatura. Não usamos localStorage de propósito:
 * credencial de administração não deve sobreviver ao fechar do navegador.
 */
function guardarToken(t) {
  TOKEN = t;
  try { sessionStorage.setItem('aldeia_tok', t); } catch { /* aba anônima: segue sem guardar */ }
}

/** Reabre o painel se o token da aba ainda for válido. */
async function retomarSessao() {
  let t = null;
  try { t = sessionStorage.getItem('aldeia_tok'); } catch { /* sem storage */ }
  if (!t) return;
  TOKEN = t;
  try {
    await api('/api/v1/admin/dashboard');   // token velho devolve 401 e cai no catch
    $('login').classList.add('hidden'); $('painel').classList.remove('hidden');
    $('a-export').href = `/api/v1/admin/export/participantes.csv?token=${TOKEN}`;
    $('a-scpc').href = `/api/v1/admin/export/lista-participantes-scpc.csv?token=${TOKEN}`;
    await carregarCampanhas();
    dash(); listarNotas(); verBaixas();
  } catch {
    TOKEN = null;
    try { sessionStorage.removeItem('aldeia_tok'); } catch { /* sem storage */ }
  }
}
document.addEventListener('DOMContentLoaded', retomarSessao);

async function adminLogin() {
  try {
    const r = await api('/api/v1/admin/login', 'POST', { email: $('a-email').value, senha: $('a-senha').value });
    guardarToken(r.token);
    $('login').classList.add('hidden'); $('painel').classList.remove('hidden');
    $('a-export').href = `/api/v1/admin/export/participantes.csv?token=${TOKEN}`;
    $('a-scpc').href = `/api/v1/admin/export/lista-participantes-scpc.csv?token=${TOKEN}`;
    await carregarCampanhas();
    dash(); listarNotas(); verBaixas();
  } catch (e) { msg('a-msg', e.message, false); }
}

async function dash() {
  const d = await api('/api/v1/admin/dashboard');
  const emAnalise = (d.notasPorStatus || {}).EM_ANALISE || 0;
  // "Participantes" é quem enviou nota NESTA campanha. O número de cadastros da
  // plataforma é outro: inclui quem só participou de campanhas anteriores.
  // A fila da conferência interna só aparece quando existe — KPI zerado
  // permanente vira paisagem e deixa de ser lembrete.
  const semLoja = d.aguardandoOrigem
    ? `<div class="metric" style="border-left-color:#c0392b">Sem loja — a completar<b>${d.aguardandoOrigem}</b></div>` : '';
  const base = metric('Participantes', d.participantes) + metric('Notas', d.notas) +
               metric('Em análise', emAnalise) + metric('Valor validado', money(d.valorValidado)) + semLoja;
  // Compre e ganhe não tem Número da Sorte nem certificado: o que a operação
  // precisa ver é o estoque de brindes e quantos já foram entregues.
  if (d.modalidade === 'COMPRE_GANHE' && d.estoque) {
    $('a-kpis').innerHTML = base +
      metric('Brindes entregues', d.estoque.retirados) +
      metric('Disponíveis', d.estoque.disponiveis) +
      metric('Aguardando retirada', d.estoque.aguardando) +
      metric('Cadastros na plataforma', d.cadastrosPlataforma);
    origemDoMovimento(d);
    return;
  }
  $('a-kpis').innerHTML = base +
    metric('Números ativos', d.numerosAtivos) + metric('Inutilizados', d.numerosInutilizados);
  origemDoMovimento(d);
}

/**
 * De onde vem o movimento da campanha.
 * Valor aprovado por família (Alimentação, Varejo, Serviços e saúde) e, no
 * detalhe, por segmento. A barra é proporcional ao percentual — mais rápida
 * de ler que a tabela, que fica para conferência.
 */
function origemDoMovimento(d) {
  const box = $('a-origem');
  if (!box) return;
  if (!d.porFamilia || !d.porFamilia.length) {
    box.innerHTML = '<small class="help">Nenhuma nota aprovada ainda.</small>';
    return;
  }
  const barra = (g) => `
    <div style="margin-bottom:10px">
      <div style="display:flex;justify-content:space-between;font-size:13.5px;margin-bottom:3px">
        <b>${g.chave}</b>
        <span>${money(g.valor)} · ${g.percentual}% · ${g.notas} nota${g.notas === 1 ? '' : 's'}</span>
      </div>
      <div style="height:9px;background:var(--linha);border-radius:5px;overflow:hidden">
        <div style="height:100%;width:${g.percentual}%;background:var(--dourado)"></div>
      </div>
    </div>`;
  // Terceiro nível: dentro de cada segmento, as operações daquele segmento.
  // Agrupado aqui, no cliente, a partir do porLoja que já vem com o segmento —
  // evita uma terceira varredura das notas no servidor.
  const lojasDe = (seg) => (d.porLoja || []).filter(l => l.segmento === seg);
  const linhaSegmento = (g) => {
    const lojas = lojasDe(g.chave);
    const cabecalho = `<b>${g.chave}</b> · ${g.notas} nota${g.notas === 1 ? '' : 's'} ·
      ${money(g.valor)} · ${g.percentual}%`;
    // Segmento com uma operação só não ganha seta: abrir para ver a mesma
    // linha repetida não ajuda ninguém.
    if (lojas.length <= 1) return `<div style="padding:5px 0">${cabecalho}</div>`;
    // Operação sem nota aparece em cinza: a ausência é informação, mas não
    // disputa atenção com quem vendeu.
    const linhaLoja = (l) => l.notas
      ? `<tr><td>${l.chave}</td><td>${l.notas}</td>
         <td>${money(l.valor)}</td><td>${l.percentual}%</td></tr>`
      : `<tr style="color:var(--suave)"><td>${l.chave}</td><td>0</td>
         <td colspan="2">sem nota na campanha</td></tr>`;
    return `<details style="padding:5px 0"><summary>${cabecalho}</summary>
      <table style="margin:6px 0 2px 14px">
        <tr><th>Operação</th><th>Notas</th><th>Valor</th><th>%</th></tr>` +
      lojas.map(linhaLoja).join('') + '</table></details>';
  };
  box.innerHTML = d.porFamilia.map(barra).join('') +
    `<details style="margin-top:12px"><summary><small class="help">Ver por segmento e operação</small></summary>
       <div style="margin-top:8px">` +
    d.porSegmento.map(linhaSegmento).join('') + '</div></details>';
}

// -------- Conferência na SEFAZ --------
const brl = (c) => (c / 100).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });

async function sondarSefaz() {
  const qr = $('sf-qr').value.trim();
  const box = $('a-sefaz-msg');
  box.innerHTML = '<div class="msg">Consultando a SEFAZ…</div>';
  try {
    const r = await api('/api/v1/admin/sefaz/sonda', 'POST', { qr });
    // Quando falha, o diagnóstico de rede diz ONDE falhou — é o que separa
    // "SEFAZ lenta agora" de "SEFAZ não atende nosso servidor".
    const rede = r.rede ? (() => {
      const d = r.rede;
      const linhas = [['Nome resolve (DNS)', d.dns && d.dns.ok ? `sim — ${d.dns.ip} em ${d.dns.ms}ms` : `NÃO — ${(d.dns||{}).erro}`]];
      for (const p of Object.keys(d.portas || {}))
        linhas.push([`Conexão na porta ${p}`, d.portas[p].ok ? `aceita em ${d.portas[p].ms}ms` : `recusada — ${d.portas[p].erro} (${d.portas[p].ms}ms)`]);
      return '<table>' + linhas.map(([k, v]) => `<tr><th>${k}</th><td>${v}</td></tr>`).join('') + '</table>';
    })() : '';
    if (r.erro) {
      box.innerHTML = `<div class="msg err">A consulta não foi concluída: ${r.erro}</div>` + rede;
      return;
    }
    if (r.naoEncontrada) { box.innerHTML = '<div class="msg err">A SEFAZ não encontrou esta nota.</div>'; return; }
    const linhas = [
      ['Valor na SEFAZ', r.valorCents ? brl(r.valorCents) : '— não foi possível ler —'],
      ['Data de emissão', r.data ? r.data.split('-').reverse().join('/') : '—'],
      ['CNPJ emitente', r.cnpj || '—'],
      ['Chave', r.chave || '—'],
      ['Resposta', `HTTP ${r.httpStatus} · ${r.tamanho} bytes`],
    ];
    box.innerHTML =
      `<div class="msg ${r.valorCents ? 'ok' : 'err'}">${r.valorCents
        ? 'A SEFAZ respondeu e o valor foi lido.'
        : 'A SEFAZ respondeu, mas o valor não foi localizado na página.'}</div>` +
      '<table>' + linhas.map(([k, v]) => `<tr><th>${k}</th><td>${v}</td></tr>`).join('') + '</table>' + rede +
      (r.trechos && r.trechos.length
        ? `<details style="margin-top:10px"><summary><small class="help">Trechos da página (para ajuste técnico)</small></summary>
           <pre style="white-space:pre-wrap;font-size:12px;color:var(--suave)">${
             r.trechos.map(t => t.replace(/[<>&]/g, c => ({'<':'&lt;','>':'&gt;','&':'&amp;'}[c]))).join('\n\n')
           }</pre></details>`
        : '');
  } catch (e) { box.innerHTML = `<div class="msg err">${e.message}</div>`; }
}

// -------- Controle de estoque de brindes --------
async function verBaixas() {
  try {
    const r = await api('/api/v1/admin/estoque/baixas');
    const e = r.estoque || {};
    $('a-estoque-resumo').innerHTML =
      `<div class="kpis" style="margin-bottom:14px">${
        metric('Total publicado', e.total) +
        metric('Entregues no balcão', e.retirados) +
        metric('Baixas administrativas', e.baixas) +
        metric('Disponíveis', e.disponiveis)}</div>`;
    $('a-baixas').innerHTML = r.baixas.length
      ? '<table><tr><th>Data</th><th>Qtd.</th><th>Motivo</th><th>Registrado por</th></tr>' +
        r.baixas.map(b => `<tr><td>${String(b.dataHora).slice(0, 10).split('-').reverse().join('/')}</td>
          <td>${b.quantidade}</td><td>${b.motivo}</td><td>${b.usuario}</td></tr>`).join('') + '</table>'
      : '<small class="help">Nenhuma baixa registrada.</small>';
  } catch (e) { $('a-baixa-msg').innerHTML = `<div class="msg err">${e.message}</div>`; }
}

async function darBaixa() {
  const quantidade = parseInt($('bx-qtd').value, 10) || 0;
  const motivo = $('bx-motivo').value.trim();
  if (!confirm(`Dar baixa de ${quantidade} brinde(s)?\n\nMotivo: ${motivo}\n\nA saída não pode ser desfeita pelo painel.`)) return;
  try {
    const r = await api('/api/v1/admin/estoque/baixa', 'POST', { quantidade, motivo });
    $('a-baixa-msg').innerHTML = `<div class="msg ok">Baixa registrada. Restam ${r.estoque.disponiveis} unidade(s).</div>`;
    $('bx-motivo').value = ''; $('bx-qtd').value = 1;
    verBaixas(); dash();
  } catch (e) { $('a-baixa-msg').innerHTML = `<div class="msg err">${e.message}</div>`; }
}

// -------- Seletor de campanha --------
// A moderação abre sempre na campanha ATIVA. As anteriores continuam
// acessíveis para consulta, mas não se misturam na fila do dia a dia.
let CAMPANHA_ATUAL = null;
// Última lista de notas carregada na moderação (usada por aprovar()).
let NOTAS = [];
async function carregarCampanhas() {
  try {
    const r = await api('/api/v1/admin/campanhas');
    CAMPANHA_ATUAL = r.atual;
    $('a-campanha').innerHTML = r.campanhas.map(c =>
      `<option value="${c.id}"${c.id === r.atual ? ' selected' : ''}>${c.nome} · ${c.notas} nota(s)${c.id === r.atual ? ' — atual' : ''}</option>`
    ).join('') + '<option value="todas">Todas as campanhas</option>';
  } catch { /* sem seletor, a API já devolve a campanha atual por padrão */ }
}

async function listarNotas() {
  const camp = ($('a-campanha') || {}).value || '';
  const status = ($('a-filtro-status') || {}).value || '';
  const familia = ($('a-filtro-familia') || {}).value || '';
  let notas = await api('/api/v1/admin/notas' + (camp ? `?campanha=${encodeURIComponent(camp)}` : ''));
  // Guarda a lista: aprovar() precisa saber se a nota tem origem antes de
  // chamar a API, para pedir a chave/CNPJ em vez de tomar erro.
  NOTAS = notas;
  // Preenche o filtro com os segmentos que realmente existem nas notas desta
  // campanha — lista fixa ficaria desatualizada a cada loja nova.
  const sel = $('a-filtro-familia');
  if (sel && sel.options.length <= 1) {
    const fams = [...new Set(notas.map(n => n.familia).filter(Boolean))].sort();
    sel.innerHTML = '<option value="">Todos os segmentos</option>' +
      fams.map(f => `<option value="${f}">${f}</option>`).join('');
  }
  // "Sem loja" não é status do banco: é a fila de conferência interna —
  // aprovadas que entraram sem QR e ainda não ganharam chave nem CNPJ.
  if (status === 'SEM_ORIGEM') notas = notas.filter(n => n.status === 'APROVADA' && !n.chaveNfe && !n.cnpjEmitente);
  else if (status) notas = notas.filter(n => n.status === status);
  if (familia) notas = notas.filter(n => n.familia === familia);
  const aviso = (camp && camp !== 'todas' && camp !== CAMPANHA_ATUAL)
    ? '<div class="msg err">Você está vendo uma campanha ENCERRADA. Não aprove nem rejeite notas aqui.</div>' : '';
  $('a-notas').innerHTML = aviso + tabelaNotas(notas);
}
/**
 * Aprovar — um clique, sem perguntar nada.
 *
 * Quem modera costuma estar no celular, onde transcrever 44 dígitos da foto é
 * inviável e o cliente fica esperando no balcão. Então a aprovação não pede a
 * loja: a nota é aprovada, o cliente retira, e a loja é preenchida depois pelo
 * filtro "Sem loja — a completar", no computador. É conferência interna, não
 * obstáculo para o cliente.
 */
async function aprovar(id) {
  await api(`/api/v1/admin/notas/${id}/aprovar`, 'POST', {});
  dash(); listarNotas();
}

/**
 * Preenche a loja de uma nota que entrou sem QR.
 *
 * A pessoa abre a foto na coluna Evidência, lê a chave de acesso (ou o CNPJ,
 * quando o cupom não traz chave) e digita aqui. O servidor confere o dígito
 * verificador, a unicidade da chave e a lista de lojas participantes — se o
 * que foi digitado não fechar, ele recusa e diz por quê.
 */
async function informarLoja(id) {
  const resp = prompt(
    'Abra a foto e digite a CHAVE DE ACESSO (44 dígitos, ou 50 em nota de\n' +
    'serviço). Se o cupom não trouxer chave, digite o CNPJ da loja (14 dígitos):', '');
  if (resp === null) return;
  const d = String(resp).replace(/\D/g, '');
  const corpo = {};
  if (d.length === 44 || d.length === 50) corpo.chaveNfe = d;
  else if (d.length === 14) corpo.cnpjEmitente = d;
  else return alert('Precisa ter 44 ou 50 dígitos (chave) ou 14 (CNPJ). Veio ' + d.length + '.');
  try {
    const r = await api('/api/v1/admin/leitura/origem', 'POST',
      { aplicar: false, manual: [{ id, ...corpo }] });
    const m = (r.manuais || [])[0] || {};
    if (m.resultado !== 'gravada') return alert('Não foi gravada.\n\n' + (m.resultado || 'motivo desconhecido'));
    dash(); listarNotas();
  } catch (e) { alert(e.message); }
}

async function rejeitar(id) { const m = prompt('Motivo da rejeição:', 'Nota ilegível'); if (m === null) return; await api(`/api/v1/admin/notas/${id}/rejeitar`, 'POST', { motivo: m }); dash(); listarNotas(); }
async function cancelar(id) { const m = prompt('Motivo do cancelamento:', 'Nota cancelada na SEFAZ'); if (m === null) return; await api(`/api/v1/admin/notas/${id}/cancelar`, 'POST', { motivo: m }); dash(); listarNotas(); }

async function apurar() {
  try {
    const numeroSorteado = ($('num-sorteado').value || '').replace(/\D/g, '');
    if (numeroSorteado.length < 1 || numeroSorteado.length > 5) { $('a-sorteio').innerHTML = '<div class="msg err">Informe o número sorteado (1 a 5 dígitos).</div>'; return; }
    const r = await api('/api/v1/admin/sorteio/apurar', 'POST', { numeroSorteado });
    $('a-sorteio').innerHTML = `<div class="msg ok">Apuração registrada · snapshot <code>${r.snapshotHash.slice(0, 16)}…</code></div>` +
      '<table><tr><th>Prêmio</th><th>Nº alvo</th><th>Regra</th><th>Contemplado</th><th>Ganhador</th></tr>' +
      r.ganhadores.map(g => `<tr><td>${g.premioOrdem}ª bike</td><td>${g.numeroAlvo}</td><td>${g.regra}</td><td>${g.numero || '—'}</td><td>${g.nome || 'SEM GANHADOR'}</td></tr>`).join('') + '</table>';
  } catch (e) { $('a-sorteio').innerHTML = `<div class="msg err">${e.message}</div>`; }
}

async function validarSCPC() {
  try {
    const r = await api('/api/v1/admin/export/lista-participantes-scpc/validar');
    if (r.ok) {
      $('a-scpc-msg').innerHTML = `<div class="msg ok">Lista válida ✔ — ${r.totalLinhas} linha(s) (1 por Número da Sorte ativo). Pode baixar e enviar ao SCPC.</div>`;
      return;
    }
    $('a-scpc-msg').innerHTML = `<div class="msg err">${r.totalProblemas} problema(s) encontrados — o SCPC recusaria o arquivo. Corrija antes de enviar:</div>` +
      '<table><tr><th>Elemento sorteável</th><th>CPF</th><th>Problema</th></tr>' +
      r.problemas.map(p => `<tr><td>${p.numero || '-'}</td><td>${p.cpf || '-'}</td><td>${p.erro}</td></tr>`).join('') + '</table>';
  } catch (e) { $('a-scpc-msg').innerHTML = `<div class="msg err">${e.message}</div>`; }
}

async function verAuditoria() {
  const r = await api('/api/v1/admin/auditoria');
  const i = r.integridade.ok ? `<div class="msg ok">Trilha de auditoria íntegra ✔ (${r.integridade.total} registros)</div>` : `<div class="msg err">Trilha de auditoria comprometida no registro ${r.integridade.quebrouEm}</div>`;
  // A cadeia dos Números da Sorte é a prova que interessa ao auditor: se alguém
  // inserir, alterar ou remover um número, ela quebra e o painel aponta onde.
  const n = r.numeros.ok ? `<div class="msg ok">Números da Sorte íntegros ✔ (${r.numeros.total} emitidos)</div>` : `<div class="msg err">Cadeia dos Números quebrada no ${r.numeros.quebrouEm} (seq ${r.numeros.seq})</div>`;
  $('a-aud').innerHTML = i + n + '<table><tr><th>Data</th><th>Entidade</th><th>Ação</th><th>Usuário</th></tr>' +
    r.registros.slice(-15).reverse().map(a => `<tr><td>${a.dataHora.slice(0, 19).replace('T', ' ')}</td><td>${a.entidade}</td><td>${a.acao}</td><td>${a.usuario}</td></tr>`).join('') + '</table>';
}

const ROTULOS = { EM_ANALISE: 'Em análise', APROVADA: 'Aprovada',
                  REJEITADA: 'Rejeitada', CANCELADA: 'Cancelada' };
const rotuloStatus = (s) => ROTULOS[s] || String(s).replace('_', ' ');

/**
 * Link para a nota na SEFAZ.
 *
 * O servidor da campanha fica fora do Brasil e a SEFAZ-ES não aceita conexão
 * dele. Mas o computador de quem modera está aqui, e abre a página normalmente.
 * O link faz o que o servidor não consegue: mostra o valor OFICIAL da nota.
 *
 * Só aparece quando a nota entrou por leitura do QR; quem digitou a chave não
 * deixou o endereço autenticado, e sem ele a SEFAZ exige CAPTCHA.
 */
function linkSefaz(n) {
  if (!n.qrTexto) return '';
  return ` · <a href="${n.qrTexto}" target="_blank" rel="noopener"
    title="Abre a nota no site da SEFAZ para conferir o valor oficial">conferir na SEFAZ</a>`;
}

function tabelaNotas(notas) {
  if (!notas.length) return '<small class="help">Nenhuma nota ainda.</small>';
  return '<table><tr><th>Participante</th><th>Loja / segmento</th><th>Origem</th><th>Evidência</th><th>Valor válido</th><th>Status</th><th>Ações</th></tr>' +
    notas.map(n => `<tr><td><b>${n.participanteNome || '—'}</b><br><small class="help">${n.participanteCpf || ''}</small></td><td>${n.loja ? `<b>${n.loja}</b><br><small class="help">${n.segmento}</small>` : (n.cnpjEmitente || '-')}</td><td>${n.origem || '-'}</td>
      <td>${n.fotoUrl ? `<a href="${n.fotoUrl}?token=${TOKEN}" target="_blank">ver foto</a>` : '-'}${linkSefaz(n)}</td>
      <td>${money((n.valorElegivelCents || 0) / 100)}</td>
      <td><span class="chip ${n.status}">${rotuloStatus(n.status)}</span>${n.motivoRejeicao ? '<br><small class="help">' + n.motivoRejeicao + '</small>' : ''}</td>
      <td>${n.status === 'EM_ANALISE' ? `<button class="btn sm" onclick="aprovar('${n.id}')">Aprovar</button> <button class="btn ghost sm" onclick="rejeitar('${n.id}')">Rejeitar</button>` : ''}${
        // Aprovada e ainda sem loja: é a fila da conferência interna.
        n.status === 'APROVADA' && !n.chaveNfe && !n.cnpjEmitente
          ? `<button class="btn sm" onclick="informarLoja('${n.id}')">Informar loja</button> ` : ''
        }${n.status === 'APROVADA' ? `<button class="btn ghost sm" onclick="cancelar('${n.id}')">Cancelar</button>` : ''}</td>
    </tr>`).join('') + '</table>';
}
const metric = (t, v) => `<div class="metric">${t}<b>${v}</b></div>`;
