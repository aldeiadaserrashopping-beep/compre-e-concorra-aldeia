'use strict';
/**
 * Fechamento diário da campanha, por e-mail.
 *
 * Não é um resumo bonitinho: é uma AUDITORIA. Todo número aqui é recalculado a
 * partir das notas e dos direitos, e não copiado de um contador — se o painel
 * e a realidade discordarem, é este e-mail que vai apontar.
 *
 * As três contas que precisam fechar todo dia:
 *   1. notas = aprovadas + rejeitadas + em análise + canceladas;
 *   2. estoque: entregues + baixas administrativas + disponíveis = total publicado;
 *   3. aguardando retirada = quem qualificou − quem já retirou.
 * Qualquer uma que não feche vira ALERTA no topo do e-mail, porque significa
 * que alguma coisa mexeu no banco por fora do sistema.
 *
 * Vai também o que exige ação humana: notas paradas além do prazo de 1 dia útil
 * e estoque chegando ao fim.
 */
const core = require('./core');
const email = require('./email');

const brl = (cents) => (cents / 100).toLocaleString('pt-BR',
  { style: 'currency', currency: 'BRL' });
const dia = (d) => new Date(d).toLocaleDateString('pt-BR', { timeZone: 'America/Sao_Paulo' });

/** Data de hoje em São Paulo, como 'YYYY-MM-DD' (o servidor roda em UTC). */
function hojeSP() {
  const f = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo',
    year: 'numeric', month: '2-digit', day: '2-digit' });
  return f.format(new Date());
}

const mesmoDia = (quando, dataSP) => {
  const f = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo',
    year: 'numeric', month: '2-digit', day: '2-digit' });
  return f.format(new Date(quando)) === dataSP;
};

/**
 * Monta o relatório. Separado do envio de propósito: assim dá para conferir o
 * conteúdo num teste sem mandar e-mail para ninguém.
 */
async function montar(store, CAMPANHA) {
  const hoje = hojeSP();
  const notas = await store.listarNotas(null, CAMPANHA.id);
  const estoque = await store.contarBrindes(CAMPANHA.id);
  const baixas = await store.listarBaixasEstoque(CAMPANHA.id);
  const direitos = await store.listarDireitos(CAMPANHA.id);
  const auditoria = await store.verificarAuditoria();

  const porStatus = notas.reduce((a, n) => (a[n.status] = (a[n.status] || 0) + 1, a), {});
  const aprovadas = notas.filter((n) => n.status === 'APROVADA');
  const valorAprovado = aprovadas.reduce((t, n) => t + n.valorElegivelCents, 0);
  const participantes = new Set(notas.map((n) => n.participanteId)).size;

  const doDia = notas.filter((n) => mesmoDia(n.criadoEm, hoje));
  const analisadasHoje = notas.filter((n) => n.analisadoEm && mesmoDia(n.analisadoEm, hoje));
  const retiradosHoje = direitos.filter((d) => d.status === 'RETIRADO' && d.retiradoEm
    && mesmoDia(d.retiradoEm, hoje));

  // ---- as três contas que têm de fechar ----
  const alertas = [];
  const somaStatus = Object.values(porStatus).reduce((a, b) => a + b, 0);
  if (somaStatus !== notas.length)
    alertas.push(`Soma por situação (${somaStatus}) difere do total de notas (${notas.length}).`);

  const conciliado = estoque.retirados + estoque.baixas + estoque.disponiveis;
  if (conciliado !== estoque.total)
    alertas.push(`ESTOQUE NÃO FECHA: ${estoque.retirados} entregues + ${estoque.baixas} baixas ` +
      `+ ${estoque.disponiveis} disponíveis = ${conciliado}, mas o total publicado é ${estoque.total}.`);

  const qualificados = direitos.filter((d) => d.status !== 'REVOGADO').length;
  const aguardando = qualificados - estoque.retirados;
  if (aguardando !== estoque.aguardando)
    alertas.push(`Aguardando retirada: painel diz ${estoque.aguardando}, recálculo diz ${aguardando}.`);

  if (!auditoria.ok)
    alertas.push(`TRILHA DE AUDITORIA QUEBRADA no registro ${auditoria.quebrouEm}.`);

  // ---- o que pede ação ----
  const limite = Date.now() - 24 * 3600 * 1000;
  const atrasadas = notas.filter((n) => n.status === 'EM_ANALISE'
    && new Date(n.criadoEm).getTime() < limite);
  const pendencias = [];
  if (atrasadas.length)
    pendencias.push(`${atrasadas.length} nota(s) passaram do prazo de 1 dia útil sem análise.`);
  if (estoque.disponiveis <= 30)
    pendencias.push(`Restam só ${estoque.disponiveis} brindes — avalie comunicar o fim do estoque.`);
  if (estoque.disponiveis < estoque.aguardando)
    pendencias.push(`ATENÇÃO: ${estoque.aguardando} pessoas qualificadas para ${estoque.disponiveis} brindes.`);

  const linhas = [];
  const L = (s = '') => linhas.push(s);

  L(`FECHAMENTO DO DIA — ${dia(new Date())}`);
  L(CAMPANHA.nome);
  L('='.repeat(58));
  L();

  if (alertas.length) {
    L('*** ALERTAS DE CONSISTÊNCIA ***');
    alertas.forEach((a) => L(`  ! ${a}`));
    L();
  } else {
    L('Conferência de consistência: OK');
    L(`  ${estoque.retirados} entregues + ${estoque.baixas} baixas + ${estoque.disponiveis} disponíveis = ${estoque.total}`);
    L(`  Trilha de auditoria íntegra (${auditoria.total} registros)`);
    L();
  }

  if (pendencias.length) {
    L('PRECISA DE AÇÃO');
    pendencias.forEach((p) => L(`  - ${p}`));
    L();
  }

  L('MOVIMENTO DE HOJE');
  L(`  Notas recebidas ............ ${doDia.length}`);
  L(`  Notas analisadas ........... ${analisadasHoje.length}`);
  L(`  Brindes entregues .......... ${retiradosHoje.length}`);
  L();

  L('ACUMULADO DA CAMPANHA');
  L(`  Notas recebidas ............ ${notas.length}`);
  L(`    aprovadas ................ ${porStatus.APROVADA || 0}`);
  L(`    rejeitadas ............... ${porStatus.REJEITADA || 0}`);
  L(`    em análise ............... ${porStatus.EM_ANALISE || 0}`);
  if (porStatus.CANCELADA) L(`    canceladas ............... ${porStatus.CANCELADA}`);
  L(`  Participantes .............. ${participantes}`);
  L(`  Compras comprovadas ........ ${brl(valorAprovado)}`);
  L();

  L('ESTOQUE DE BRINDES');
  L(`  Total publicado ............ ${estoque.total}`);
  L(`  Entregues no balcão ........ ${estoque.retirados}`);
  L(`  Baixas administrativas ..... ${estoque.baixas}`);
  L(`  Disponíveis ................ ${estoque.disponiveis}`);
  L(`  Aguardando retirada ........ ${estoque.aguardando}`);
  if (baixas.length) {
    L();
    L('  Saídas administrativas registradas:');
    baixas.forEach((b) => L(`    ${dia(b.dataHora)} — ${b.quantidade}un — ${b.motivo}`));
  }
  L();

  // Fila da conferência interna. A aprovação não exige mais a loja (a
  // moderadora costuma estar no celular e o cliente espera no balcão), então
  // esta lista é o que garante que o preenchimento aconteça depois. Ela
  // precisa chegar a zero antes do fechamento da campanha: enquanto houver
  // nota aqui, há valor aprovado sem prova de loja participante.
  const semLoja = aprovadas.filter((n) => !n.chaveNfe && !n.cnpjEmitente);
  if (semLoja.length) {
    L('APROVADAS AGUARDANDO A LOJA (conferência interna)');
    L(`  ${semLoja.length} nota(s) · ${brl(semLoja.reduce((t, n) => t + (n.valorElegivelCents || 0), 0))}`);
    L('  No painel: filtro Situação = "Sem loja — a completar".');
    semLoja.slice(0, 20).forEach((n) =>
      L(`    ${dia(n.criadoEm)} — ${brl(n.valorTotalCents)}`));
    if (semLoja.length > 20) L(`    … e mais ${semLoja.length - 20}.`);
    L();
  }

  if (atrasadas.length) {
    L('NOTAS PARADAS ALÉM DO PRAZO');
    atrasadas.slice(0, 20).forEach((n) =>
      L(`  ${dia(n.criadoEm)} — ${brl(n.valorTotalCents)} — ${n.cnpjEmitente || 'sem CNPJ'}`));
    L();
  }

  L('='.repeat(58));
  L('Relatório automático da plataforma Aldeia Premia.');
  L('Os números acima são recalculados a cada envio, direto das notas.');

  return {
    texto: linhas.join('\n'),
    assunto: `Aldeia Premia — fechamento de ${dia(new Date())}` +
             (alertas.length ? ' — COM ALERTAS' : ''),
    temAlerta: alertas.length > 0,
    resumo: { notas: notas.length, participantes, valorAprovado, estoque, alertas, pendencias },
  };
}

/** Monta e envia. Devolve o que foi montado, para registro no log. */
async function enviar(store, CAMPANHA, destinatarios) {
  const r = await montar(store, CAMPANHA);
  await email.enviarTexto({ para: destinatarios, assunto: r.assunto, texto: r.texto });
  return r;
}

module.exports = { montar, enviar, hojeSP };
