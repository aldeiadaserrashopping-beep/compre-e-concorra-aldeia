'use strict';
/**
 * Aldeia Premia — camada de dados (PostgreSQL). ÚNICA camada de persistência.
 *
 * Não existe alternativa em arquivo: um segundo caminho de código para emitir
 * Números da Sorte significaria duas lógicas diferentes para o auditor conferir,
 * e o risco de cair silenciosamente num armazenamento volátil. Sem DATABASE_URL
 * o sistema não sobe (falha alto, não em silêncio).
 *
 * Conformidade (Especificação, Seções 6, 10 e 15):
 *  - Unicidade do Número: UNIQUE (campanha_id, serie, numero) + lock de transação.
 *  - Hash encadeado calculado DENTRO da transação, ordenado por seq (monotônico).
 *  - Auditoria append-only (trigger no banco impede UPDATE/DELETE).
 *  - CPF cifrado em repouso (AES-256-GCM) + hash determinístico para busca.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { Pool, types } = require('pg');
const core = require('./core');

// --- Parsers de tipo: evitam duas classes de bug silencioso -------------------
// DATE (1082): sem isto o driver devolve um objeto Date à meia-noite LOCAL, e
// '2026-07-24' pode voltar como 23/07 dependendo do fuso. Mantemos texto puro.
types.setTypeParser(1082, v => v);
// BIGINT (20): o driver devolve string por segurança. Nossos centavos cabem
// folgadamente em Number (< 2^53), e o resto do código faz aritmética com eles.
types.setTypeParser(20, v => (v === null ? null : parseInt(v, 10)));
// NUMERIC (1700): idem — valor_unidade é dinheiro pequeno.
types.setTypeParser(1700, v => (v === null ? null : Number(v)));

if (!process.env.DATABASE_URL) {
  throw new Error(
    'DATABASE_URL não definida. O sistema não sobe sem banco — os cadastros dos ' +
    'participantes não podem depender de disco efêmero.');
}

const local = /localhost|127\.0\.0\.1/.test(process.env.DATABASE_URL);
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: local ? false : { rejectUnauthorized: false },
  max: 10,
});

const novoId = (p) => `${p}-${crypto.randomBytes(8).toString('hex')}`;

// ---------- criptografia do CPF em repouso (LGPD, art. 46) ----------
function chave() {
  const k = process.env.APP_KEY || '';
  if (!k) throw new Error('APP_KEY não definida — necessária para cifrar CPF em repouso.');
  const buf = /^[0-9a-f]{64}$/i.test(k) ? Buffer.from(k, 'hex') : Buffer.from(k, 'base64');
  if (buf.length !== 32) {
    throw new Error(
      `APP_KEY tem ${buf.length} bytes; o AES-256 exige exatamente 32. ` +
      'Atenção: geradores de secret costumam produzir 16 bytes (32 caracteres hex). ' +
      'Gere assim: node -e "console.log(require(\'crypto\').randomBytes(32).toString(\'hex\'))"');
  }
  return buf;
}
function cifra(txt) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', chave(), iv);
  const enc = Buffer.concat([c.update(String(txt), 'utf8'), c.final()]);
  return [iv.toString('base64'), c.getAuthTag().toString('base64'), enc.toString('base64')].join('.');
}
function decifra(pacote) {
  const [iv, tag, enc] = String(pacote).split('.');
  const d = crypto.createDecipheriv('aes-256-gcm', chave(), Buffer.from(iv, 'base64'));
  d.setAuthTag(Buffer.from(tag, 'base64'));
  return Buffer.concat([d.update(Buffer.from(enc, 'base64')), d.final()]).toString('utf8');
}

// ---------- senha: scrypt (nativo do Node) ----------
function hashSenha(senha) {
  const salt = crypto.randomBytes(16);
  const dk = crypto.scryptSync(String(senha), salt, 64, { N: 16384, r: 8, p: 1 });
  return `scrypt$${salt.toString('base64')}$${dk.toString('base64')}`;
}
function conferirSenha(senha, guardado) {
  const [alg, salt, dk] = String(guardado || '').split('$');
  if (alg !== 'scrypt') return false;
  const calc = crypto.scryptSync(String(senha), Buffer.from(salt, 'base64'), 64, { N: 16384, r: 8, p: 1 });
  const esperado = Buffer.from(dk, 'base64');
  return calc.length === esperado.length && crypto.timingSafeEqual(calc, esperado);
}

const SENTINELA = 'aldeia-premia-sentinela-v1';

/**
 * Confere que a APP_KEY atual é a MESMA que cifrou os dados já gravados.
 *
 * Trocar a APP_KEY não dá erro na hora: o sistema sobe, aceita cadastros novos
 * e só falha quando alguém tenta ler um CPF antigo — possivelmente na hora de
 * gerar a lista do SCPC, com a campanha encerrada e sem como voltar atrás.
 * A sentinela transforma isso num erro de boot, alto e imediato.
 */
async function conferirSentinela() {
  const { rows } = await pool.query("SELECT valor FROM sentinela_chave WHERE id = 'app_key'");
  if (!rows.length) {
    await pool.query("INSERT INTO sentinela_chave (id, valor) VALUES ('app_key', $1)", [cifra(SENTINELA)]);
    return;
  }
  try {
    if (decifra(rows[0].valor) !== SENTINELA) throw new Error('conteúdo inesperado');
  } catch {
    throw new Error(
      'A APP_KEY atual NÃO é a que cifrou os dados deste banco. Os CPFs já ' +
      'gravados não podem ser lidos com esta chave. Restaure a APP_KEY original ' +
      'antes de subir — não apague a sentinela para "resolver".');
  }
}

// ---------- infraestrutura ----------
const q = (texto, params) => pool.query(texto, params);
const ex = (cli) => cli || pool;

async function tx(fn) {
  const cli = await pool.connect();
  try {
    await cli.query('BEGIN');
    const r = await fn(cli);
    await cli.query('COMMIT');
    return r;
  } catch (e) {
    await cli.query('ROLLBACK');
    throw e;
  } finally {
    cli.release();
  }
}

async function init(campanhaPadrao) {
  // Valida a APP_KEY AQUI, no boot, e não no primeiro uso: uma chave errada
  // precisa derrubar o deploy (o Render mantém a versão anterior no ar), e não
  // esperar o primeiro participante se cadastrar para dar erro na cara dele.
  chave();

  const sql = fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf8');
  await pool.query(sql);
  await conferirSentinela();

  const { rows } = await pool.query('SELECT id FROM campanha WHERE id = $1', [campanhaPadrao.id]);
  if (!rows.length) {
    const c = campanhaPadrao;
    await pool.query(
      `INSERT INTO campanha (id,nome,valor_unidade,qtd_premios,qtd_ganhadores,data_inicio,data_fim,
         data_apuracao,num_certificado_spa,acumula_saldo,serie_atual,proximo_numero,tamanho_serie,digitos,status,
         modalidade,valor_minimo_cents,brinde_descricao,estoque_total,limite_por_cpf,data_fim_retirada,versao_regulamento)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22)`,
      [c.id, c.nome, c.valorUnidade, c.qtdPremios, c.qtdGanhadores, c.dataInicio, c.dataFim,
       c.dataApuracao, c.numCertificadoSPA, c.acumulaSaldo, c.seriesConfig.serieAtual,
       c.seriesConfig.proximoNumero, c.seriesConfig.tamanhoSerie, c.seriesConfig.digitos, c.status,
       c.modalidade || 'SORTEIO', c.valorMinimoCents || null, c.brindeDescricao || null,
       c.estoqueTotal || null, c.limitePorCpf || 1, c.dataFimRetirada || null,
       c.versaoRegulamento || 'v1.0']);
  }
  // Lojas: sincronizadas a cada boot (a relação oficial muda até a véspera).
  //
  // Sincronizar é nos três sentidos — incluir, ATUALIZAR e REMOVER. A primeira
  // versão só incluía e preservava o nome existente com COALESCE: quando a
  // relação oficial mudou, o portal seguiu mostrando nomes antigos e operações
  // que já não participavam. O arquivo de configuração é a fonte da verdade.
  const nomes = campanhaPadrao.lojasNomes || {};
  for (const cnpj of campanhaPadrao.lojasParticipantesCNPJ) {
    const info = nomes[cnpj] || {};
    await pool.query(
      `INSERT INTO loja_participante (campanha_id,cnpj,nome,razao_social) VALUES ($1,$2,$3,$4)
       ON CONFLICT (campanha_id,cnpj) DO UPDATE
         SET nome = EXCLUDED.nome, razao_social = EXCLUDED.razao_social`,
      [campanhaPadrao.id, cnpj, info.nome || null, info.razao || null]);
  }
  // Tira da campanha as operações que saíram da relação. Notas já aprovadas
  // delas continuam válidas: muda só o que passa a ser aceito daqui para frente.
  const fora = await pool.query(
    'DELETE FROM loja_participante WHERE campanha_id = $1 AND NOT (cnpj = ANY($2)) RETURNING cnpj',
    [campanhaPadrao.id, campanhaPadrao.lojasParticipantesCNPJ]);
  if (fora.rows.length) console.log('Lojas removidas da relação:', fora.rows.map(r => r.cnpj).join(', '));

  const u = await pool.query('SELECT id FROM usuario LIMIT 1');
  if (!u.rows.length) {
    if (!process.env.ADMIN_SENHA) throw new Error('ADMIN_SENHA não definida — necessária no primeiro boot.');
    await pool.query(
      `INSERT INTO usuario (id,nome,email,senha_hash,perfil,ativo) VALUES ($1,$2,$3,$4,$5,TRUE)`,
      ['U1', 'Administrador', process.env.ADMIN_EMAIL || 'marketing@shoppingaldeiadaserra.com.br',
       hashSenha(process.env.ADMIN_SENHA), 'ADMIN']);
  }
  return true;
}

// ---------- campanha ----------
async function getCampanha(cli, id, paraAtualizar) {
  const { rows } = await ex(cli).query(
    `SELECT * FROM campanha WHERE id = $1 ${paraAtualizar ? 'FOR UPDATE' : ''}`, [id]);
  if (!rows.length) return null;
  const r = rows[0];
  const lojas = await ex(cli).query(
    'SELECT cnpj, nome, razao_social FROM loja_participante WHERE campanha_id = $1 ORDER BY nome NULLS LAST, cnpj', [id]);
  const deny = await ex(cli).query('SELECT cpf_hash FROM denylist_cpf WHERE campanha_id = $1', [id]);
  return {
    id: r.id, nome: r.nome, valorUnidade: r.valor_unidade,
    modalidade: r.modalidade || 'SORTEIO',
    valorMinimoCents: r.valor_minimo_cents,
    brindeDescricao: r.brinde_descricao,
    estoqueTotal: r.estoque_total,
    limitePorCpf: r.limite_por_cpf || 1,
    dataFimRetirada: r.data_fim_retirada,
    versaoRegulamento: r.versao_regulamento || 'v1.0',
    lojas: lojas.rows.map(x => ({ cnpj: x.cnpj, nome: x.nome, razaoSocial: x.razao_social })),
    qtdPremios: r.qtd_premios, qtdGanhadores: r.qtd_ganhadores,
    dataInicio: r.data_inicio, dataFim: r.data_fim, dataApuracao: r.data_apuracao,
    numCertificadoSPA: r.num_certificado_spa, acumulaSaldo: r.acumula_saldo,
    seriesConfig: {
      serieAtual: r.serie_atual, proximoNumero: r.proximo_numero,
      tamanhoSerie: r.tamanho_serie, digitos: r.digitos,
    },
    lojasParticipantesCNPJ: lojas.rows.map(x => x.cnpj),
    denylistCPFHash: deny.rows.map(x => x.cpf_hash),
    status: r.status,
  };
}

// ---------- participante ----------
function mapParticipante(r) {
  if (!r) return null;
  return {
    id: r.id, cpfHash: r.cpf_hash, cpf: decifra(r.cpf_enc),
    nome: r.nome, dataNascimento: r.data_nascimento,
    telefone: r.telefone, email: r.email, cidade: r.cidade, uf: r.uf,
    valorElegivelCents: r.valor_elegivel_cents,
    saldoRemanescenteCents: r.saldo_remanescente_cents,
    numerosAtivos: r.numeros_ativos, status: r.status, criadoEm: r.criado_em,
  };
}

async function getParticipantePorCpfHash(cli, cpfHash) {
  const { rows } = await ex(cli).query('SELECT * FROM participante WHERE cpf_hash = $1', [cpfHash]);
  return mapParticipante(rows[0]);
}
async function getParticipante(cli, id) {
  const { rows } = await ex(cli).query('SELECT * FROM participante WHERE id = $1', [id]);
  return mapParticipante(rows[0]);
}
async function listarParticipantes(cli) {
  const { rows } = await ex(cli).query('SELECT * FROM participante ORDER BY criado_em ASC');
  return rows.map(mapParticipante);
}
async function criarParticipante(cli, d) {
  const id = novoId('P');
  await ex(cli).query(
    `INSERT INTO participante (id,cpf_hash,cpf_enc,nome,data_nascimento,telefone,email,cidade,uf)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
    [id, d.cpfHash, cifra(d.cpf), d.nome, d.dataNascimento, d.telefone || null,
     d.email || null, d.cidade || null, d.uf || null]);
  return id;
}
async function registrarConsentimento(cli, participanteId, c) {
  await ex(cli).query(
    `INSERT INTO consentimento (participante_id,tipo,versao,aceito,ip,user_agent)
     VALUES ($1,$2,$3,$4,$5,$6)`,
    [participanteId, c.tipo, c.versao, c.aceito, c.ip || null, c.userAgent || null]);
}
async function atualizarTotais(cli, id, t) {
  await ex(cli).query(
    `UPDATE participante SET valor_elegivel_cents=$1, saldo_remanescente_cents=$2,
       numeros_ativos=$3, atualizado_em=now() WHERE id=$4`,
    [t.valorElegivelCents, t.saldoRemanescenteCents, t.numerosAtivos, id]);
}

// ---------- conferência na SEFAZ ----------
/**
 * Guarda o resultado de uma consulta à SEFAZ, tenha dado certo ou não.
 * É esta tabela que sustenta, depois, a afirmação de que o valor aprovado veio
 * da SEFAZ e não da conferência visual de alguém.
 */
async function registrarValidacaoSefaz(cli, v) {
  const id = novoId('VS');
  await ex(cli).query(
    `INSERT INTO validacao_sefaz (id,nota_id,chave_nfe,ok,motivo,valor_cents,
       data_emissao,cnpj_emitente,conferiu,http_status)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
    [id, v.notaId, v.chaveNfe || null, !!v.ok, v.motivo || null,
     v.valorCents || null, v.dataEmissao || null, v.cnpjEmitente || null,
     typeof v.conferiu === 'boolean' ? v.conferiu : null, v.httpStatus || null]);
  return id;
}

async function validacoesSefaz(campanhaId, limite = 200) {
  const { rows } = await pool.query(
    `SELECT v.*, n.participante_id FROM validacao_sefaz v
       JOIN nota_fiscal n ON n.id = v.nota_id
      WHERE ($1::text IS NULL OR n.campanha_id = $1)
      ORDER BY v.consultado_em DESC LIMIT $2`, [campanhaId || null, limite]);
  return rows.map(r => ({
    id: r.id, notaId: r.nota_id, chaveNfe: r.chave_nfe, ok: r.ok, motivo: r.motivo,
    valorCents: r.valor_cents, dataEmissao: r.data_emissao, cnpjEmitente: r.cnpj_emitente,
    conferiu: r.conferiu, httpStatus: r.http_status, consultadoEm: r.consultado_em,
  }));
}

// ---------- nota fiscal ----------
function mapNota(r) {
  if (!r) return null;
  return {
    id: r.id, campanhaId: r.campanha_id, participanteId: r.participante_id,
    chaveNfe: r.chave_nfe, cnpjEmitente: r.cnpj_emitente,
    valorTotalCents: r.valor_total_cents, valorElegivelCents: r.valor_elegivel_cents,
    dataCompra: r.data_compra, anoMesNota: r.ano_mes_nota, origem: r.origem,
    qrTexto: r.qr_texto, fotoUrl: r.foto_url, status: r.status, motivoRejeicao: r.motivo_rejeicao,
    analisadoPor: r.analisado_por, analisadoEm: r.analisado_em, criadoEm: r.criado_em,
  };
}
/**
 * Nota VIVA com esta chave — isto é, em análise ou aprovada.
 *
 * Recusada e cancelada ficam de fora de propósito: quando o cliente erra o
 * cadastro e a nota é recusada, ele precisa poder reenviar a MESMA nota
 * corrigida. Antes a chave ficava presa para sempre e a pessoa travava, o que
 * obrigou a liberar panettones na mão em 03/12.
 *
 * O que continua impossível é o que importa: duas notas VÁLIDAS com a mesma
 * chave. Isso é garantido também no banco, por índice único parcial.
 */
const STATUS_QUE_OCUPAM_A_CHAVE = ['EM_ANALISE', 'APROVADA'];

async function getNotaPorChave(cli, chave) {
  const { rows } = await ex(cli).query(
    `SELECT * FROM nota_fiscal WHERE chave_nfe = $1 AND status = ANY($2) LIMIT 1`,
    [chave, STATUS_QUE_OCUPAM_A_CHAVE]);
  return mapNota(rows[0]);
}

/** Qualquer nota com a chave, inclusive recusada — para o histórico/auditoria. */
async function getQualquerNotaPorChave(cli, chave) {
  const { rows } = await ex(cli).query(
    'SELECT * FROM nota_fiscal WHERE chave_nfe = $1 ORDER BY criado_em DESC', [chave]);
  return rows.map(mapNota);
}
async function getNota(cli, id) {
  const { rows } = await ex(cli).query('SELECT * FROM nota_fiscal WHERE id = $1', [id]);
  return mapNota(rows[0]);
}
/**
 * Notas para a moderação. `campanhaId` é opcional, mas o painel sempre manda:
 * sem filtro, as notas da campanha das bicicletas apareciam misturadas com as do
 * Natal e a moderação tinha de separar no olho.
 */
async function listarNotas(cli, campanhaId) {
  const { rows } = await ex(cli).query(
    `SELECT * FROM nota_fiscal ${campanhaId ? 'WHERE campanha_id = $1' : ''} ORDER BY criado_em DESC`,
    campanhaId ? [campanhaId] : []);
  return rows.map(mapNota);
}

/** Campanhas existentes, da mais recente para a mais antiga (para o seletor). */
async function listarCampanhas() {
  const { rows } = await pool.query(
    `SELECT c.id, c.nome, c.modalidade, c.data_inicio, c.data_fim, c.status,
            (SELECT count(*)::int FROM nota_fiscal n WHERE n.campanha_id = c.id) AS notas
     FROM campanha c ORDER BY c.data_inicio DESC`);
  return rows.map(r => ({
    id: r.id, nome: r.nome, modalidade: r.modalidade, status: r.status,
    dataInicio: r.data_inicio, dataFim: r.data_fim, notas: r.notas,
  }));
}
/**
 * Notas de um participante. `campanhaId` é opcional por compatibilidade, mas no
 * compre e ganhe é obrigatório na prática: sem ele, as notas da campanha das
 * bicicletas entrariam na soma do Natal e o cliente ganharia o brinde sem ter
 * comprado em dezembro.
 */
async function notasDoParticipante(cli, participanteId, status, campanhaId) {
  const cond = ['participante_id = $1'];
  const params = [participanteId];
  if (status) { params.push(status); cond.push(`status = $${params.length}`); }
  if (campanhaId) { params.push(campanhaId); cond.push(`campanha_id = $${params.length}`); }
  const { rows } = await ex(cli).query(
    `SELECT * FROM nota_fiscal WHERE ${cond.join(' AND ')} ORDER BY criado_em ASC`, params);
  return rows.map(mapNota);
}
async function criarNota(cli, n) {
  const id = novoId('NF');
  await ex(cli).query(
    `INSERT INTO nota_fiscal (id,campanha_id,participante_id,chave_nfe,cnpj_emitente,
       valor_total_cents,valor_elegivel_cents,data_compra,ano_mes_nota,origem,foto_url,qr_texto,status)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,'EM_ANALISE')`,
    [id, n.campanhaId, n.participanteId, n.chaveNfe || null, n.cnpjEmitente || null,
     n.valorTotalCents, n.valorElegivelCents, n.dataCompra || null, n.anoMesNota || null,
     n.origem, n.fotoUrl || null, n.qrTexto || null]);
  return id;
}
async function salvarFoto(cli, notaId, { mime, buffer }) {
  const sha = crypto.createHash('sha256').update(buffer).digest('hex');
  await ex(cli).query(
    `INSERT INTO nota_foto (nota_id,mime,bytes,tamanho,sha256) VALUES ($1,$2,$3,$4,$5)
     ON CONFLICT (nota_id) DO NOTHING`,
    [notaId, mime, buffer, buffer.length, sha]);
  return sha;
}
async function getFoto(notaId) {
  const { rows } = await pool.query('SELECT mime, bytes FROM nota_foto WHERE nota_id = $1', [notaId]);
  return rows[0] ? { mime: rows[0].mime, bytes: rows[0].bytes } : null;
}

async function atualizarStatusNota(cli, id, s) {
  await ex(cli).query(
    `UPDATE nota_fiscal SET status=$1, motivo_rejeicao=$2, analisado_por=$3, analisado_em=now()
     WHERE id=$4`, [s.status, s.motivoRejeicao || null, s.analisadoPor || null, id]);
}

// ---------- auditoria (append-only, hash encadeado) ----------
// Chave do lock que serializa a escrita da trilha. Qualquer número serve, desde
// que seja o mesmo em todo o processo.
const LOCK_AUDITORIA = 4021977;

/**
 * Grava um evento na trilha, encadeado ao anterior.
 *
 * O lock é obrigatório, não um detalhe de performance: sem ele, duas requisições
 * simultâneas leem o MESMO "último hash" e gravam as duas apontando para ele —
 * a cadeia bifurca e a trilha inteira fica inválida para o auditor. Um FOR UPDATE
 * no último registro não resolve (não protege contra a linha nova que aparece no
 * meio), por isso o lock consultivo, que vale para a transação inteira.
 *
 * Como o lock só existe dentro de uma transação, auditar SEM transação abre uma.
 */
async function auditar(cli, evento) {
  if (!cli) return tx(c => auditarEm(c, evento));
  return auditarEm(cli, evento);
}

async function auditarEm(c, { entidade, entidadeId, acao, usuario, ip, userAgent, valorAnterior, valorNovo }) {
  await c.query('SELECT pg_advisory_xact_lock($1)', [LOCK_AUDITORIA]);
  const { rows } = await c.query('SELECT hash FROM auditoria ORDER BY id DESC LIMIT 1');
  const anterior = rows.length ? rows[0].hash : 'GENESIS';
  const base = JSON.stringify({ entidade, entidadeId, acao, usuario, ip, valorAnterior, valorNovo, anterior, t: Date.now() });
  const hash = crypto.createHash('sha256').update(base).digest('hex');
  await c.query(
    `INSERT INTO auditoria (entidade,entidade_id,acao,usuario,ip,user_agent,valor_anterior,valor_novo,hash_anterior,hash)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
    [entidade, entidadeId || null, acao, usuario || 'sistema', ip || null, userAgent || null,
     valorAnterior ? JSON.stringify(valorAnterior) : null,
     valorNovo ? JSON.stringify(valorNovo) : null, anterior, hash]);
  return hash;
}

async function verificarAuditoria() {
  const { rows } = await pool.query('SELECT id, hash_anterior, hash FROM auditoria ORDER BY id ASC');
  let anterior = 'GENESIS';
  for (const r of rows) {
    if (r.hash_anterior !== anterior) return { ok: false, quebrouEm: r.id };
    anterior = r.hash;
  }
  return { ok: true, total: rows.length };
}

async function listarAuditoria(limite) {
  const { rows } = await pool.query(
    'SELECT * FROM auditoria ORDER BY id DESC LIMIT $1', [limite || 200]);
  return rows.map(r => ({
    id: r.id, entidade: r.entidade, entidadeId: r.entidade_id, acao: r.acao,
    usuario: r.usuario, ip: r.ip, valorAnterior: r.valor_anterior, valorNovo: r.valor_novo,
    dataHora: r.data_hora, hashAnterior: r.hash_anterior, hash: r.hash,
  })).reverse();
}

/**
 * Verifica a cadeia de hash dos Números da Sorte na ordem real de emissão (seq).
 * É esta função que prova ao auditor que nenhum número foi inserido, alterado
 * ou removido no meio da cadeia.
 *
 * Faz DUAS conferências, porque uma só não basta:
 *  1. Elo: o hash_anterior de cada número aponta para o hash do número anterior.
 *     Pega inserção e remoção no meio da cadeia.
 *  2. Conteúdo: recalcula o hash a partir dos dados gravados. Sem isto, alguém
 *     poderia trocar o número sorteado mantendo os elos intactos.
 *
 * Limite honesto: quem tiver acesso de escrita ao banco E conhecer o algoritmo
 * ainda pode recalcular a cadeia inteira. O que sustenta a prova nesse caso é o
 * cruzamento com o snapshot_hash registrado na apuração e com a trilha de
 * auditoria — não a cadeia sozinha.
 */
async function verificarNumeros() {
  const { rows } = await pool.query(
    `SELECT n.seq, n.id, n.campanha_id, n.serie, n.numero, n.nota_origem_id, n.emitido_em,
            n.hash_anterior, n.hash_integridade, p.cpf_hash
     FROM numero_sorte n JOIN participante p ON p.id = n.participante_id
     ORDER BY n.seq ASC`);
  let anterior = 'GENESIS';
  for (const n of rows) {
    if (n.hash_anterior !== anterior) {
      return { ok: false, motivo: 'elo', quebrouEm: `${n.serie}-${n.numero}`, seq: n.seq, total: rows.length };
    }
    const recalc = core.hashNumero(
      n.hash_anterior, n.campanha_id, n.serie, n.numero, n.cpf_hash,
      n.nota_origem_id, new Date(n.emitido_em).toISOString());
    if (recalc !== n.hash_integridade) {
      return { ok: false, motivo: 'conteúdo alterado', quebrouEm: `${n.serie}-${n.numero}`, seq: n.seq, total: rows.length };
    }
    anterior = n.hash_integridade;
  }
  return { ok: true, total: rows.length };
}

// ---------- números da sorte ----------
function mapNumero(r) {
  return {
    id: r.id, seq: r.seq, campanhaId: r.campanha_id, serie: r.serie, numero: r.numero,
    participanteId: r.participante_id, notaOrigemId: r.nota_origem_id, status: r.status,
    emitidoEm: r.emitido_em, hashAnterior: r.hash_anterior, hashIntegridade: r.hash_integridade,
  };
}
async function numerosDoParticipante(cli, participanteId, status) {
  const { rows } = await ex(cli).query(
    `SELECT * FROM numero_sorte WHERE participante_id = $1 ${status ? 'AND status = $2' : ''}
     ORDER BY seq ASC`, status ? [participanteId, status] : [participanteId]);
  return rows.map(mapNumero);
}
async function numerosAtivos(cli) {
  const { rows } = await ex(cli).query(
    "SELECT * FROM numero_sorte WHERE status = 'ATIVO' ORDER BY seq ASC");
  return rows.map(mapNumero);
}
async function contarNumeros(cli, status) {
  const { rows } = await ex(cli).query(
    'SELECT count(*)::bigint AS n FROM numero_sorte WHERE status = $1', [status]);
  return rows[0].n;
}

/**
 * Emite N números dentro de UMA transação, travando a linha da campanha
 * (SELECT ... FOR UPDATE) para que dois pedidos simultâneos não peguem o mesmo número.
 * O índice UNIQUE do banco é a segunda barreira: se algo escapar, a transação falha.
 */
async function emitirNumeros(cli, { campanhaId, participanteId, cpfHash, notaOrigemId, quantidade }) {
  const { rows: cRows } = await cli.query(
    'SELECT serie_atual, proximo_numero, tamanho_serie, digitos FROM campanha WHERE id = $1 FOR UPDATE',
    [campanhaId]);
  if (!cRows.length) throw new Error('Campanha não encontrada.');
  let { serie_atual: serie, proximo_numero: prox, tamanho_serie: tam, digitos } = cRows[0];

  // Último elo da cadeia: ordenar por seq (monotônico). Nunca por id (aleatório) nem
  // por emitido_em (dois números no mesmo milissegundo tornariam a ordem ambígua e
  // quebrariam a cadeia de hash).
  const { rows: hRows } = await cli.query(
    'SELECT hash_integridade FROM numero_sorte ORDER BY seq DESC LIMIT 1');
  let anterior = hRows.length ? hRows[0].hash_integridade : 'GENESIS';

  const emitidos = [];
  for (let i = 0; i < quantidade; i++) {
    if (prox >= tam) { serie += 1; prox = 0; }              // estouro de série
    const s = String(serie).padStart(2, '0');
    const n = String(prox).padStart(digitos, '0');
    const emitidoEm = new Date().toISOString();
    const id = novoId('NUM');
    const hash = core.hashNumero(anterior, campanhaId, s, n, cpfHash, notaOrigemId, emitidoEm);
    await cli.query(
      `INSERT INTO numero_sorte (id,campanha_id,serie,numero,participante_id,nota_origem_id,status,
         emitido_em,hash_anterior,hash_integridade)
       VALUES ($1,$2,$3,$4,$5,$6,'ATIVO',$7,$8,$9)`,
      [id, campanhaId, s, n, participanteId, notaOrigemId, emitidoEm, anterior, hash]);
    await cli.query(
      `INSERT INTO numero_sorte_historico (numero_id,status_anterior,status_novo,motivo,usuario)
       VALUES ($1,NULL,'ATIVO',$2,'sistema')`, [id, `Emissão a partir da nota ${notaOrigemId}`]);
    emitidos.push({ id, serie: s, numero: n });
    anterior = hash;
    prox += 1;
  }
  await cli.query('UPDATE campanha SET serie_atual=$1, proximo_numero=$2 WHERE id=$3', [serie, prox, campanhaId]);
  return emitidos;
}

async function inutilizarNumeros(cli, { participanteId, quantidade, motivo, usuario, ip }) {
  const { rows } = await cli.query(
    `SELECT id, serie, numero FROM numero_sorte WHERE participante_id=$1 AND status='ATIVO'
     ORDER BY seq DESC LIMIT $2 FOR UPDATE`, [participanteId, quantidade]);
  for (const r of rows) {
    await cli.query("UPDATE numero_sorte SET status='INUTILIZADO' WHERE id=$1", [r.id]);
    await cli.query(
      `INSERT INTO numero_sorte_historico (numero_id,status_anterior,status_novo,motivo,usuario,ip)
       VALUES ($1,'ATIVO','INUTILIZADO',$2,$3,$4)`, [r.id, motivo, usuario || 'sistema', ip || null]);
  }
  return rows.map(r => ({ id: r.id, serie: r.serie, numero: r.numero }));
}

// ---------- sorteio ----------
async function criarSorteio(cli, s) {
  const id = novoId('SORT');
  await cli.query(
    `INSERT INTO sorteio (id,campanha_id,resultado_loteria,snapshot_hash,executado_por)
     VALUES ($1,$2,$3,$4,$5)`,
    [id, s.campanhaId, JSON.stringify(s.resultadoLoteria), s.snapshotHash, s.executadoPor || null]);
  return id;
}
async function criarGanhador(cli, sorteioId, g) {
  await cli.query(
    `INSERT INTO ganhador (id,sorteio_id,premio_ordem,numero_alvo,regra,numero_id,participante_id,tipo,status,motivo)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
    [novoId('G'), sorteioId, g.premioOrdem, g.numeroAlvo, g.regra, g.numeroId || null,
     g.participanteId || null, g.tipo || 'TITULAR', g.status, g.motivo || null]);
}

// ============================ COMPRE E GANHE ============================

// ---------- participação (acumulado por campanha) ----------
async function getParticipacao(cli, participanteId, campanhaId) {
  const { rows } = await ex(cli).query(
    'SELECT * FROM participacao WHERE participante_id = $1 AND campanha_id = $2',
    [participanteId, campanhaId]);
  const r = rows[0];
  return r ? {
    participanteId: r.participante_id, campanhaId: r.campanha_id,
    valorElegivelCents: r.valor_elegivel_cents,
    aceiteRegulamento: r.aceite_regulamento, aceitoEm: r.aceito_em,
  } : null;
}

async function salvarParticipacao(cli, participanteId, campanhaId, valorCents, aceite) {
  await ex(cli).query(
    `INSERT INTO participacao (participante_id,campanha_id,valor_elegivel_cents,aceite_regulamento,aceito_em)
     VALUES ($1,$2,$3,$4, CASE WHEN $4::text IS NULL THEN NULL ELSE now() END)
     ON CONFLICT (participante_id,campanha_id) DO UPDATE
       SET valor_elegivel_cents = EXCLUDED.valor_elegivel_cents,
           aceite_regulamento   = COALESCE(participacao.aceite_regulamento, EXCLUDED.aceite_regulamento),
           aceito_em            = COALESCE(participacao.aceito_em, EXCLUDED.aceito_em),
           atualizado_em        = now()`,
    [participanteId, campanhaId, valorCents, aceite || null]);
}

// ---------- direito ao brinde ----------
function mapDireito(r) {
  if (!r) return null;
  return {
    id: r.id, campanhaId: r.campanha_id, participanteId: r.participante_id,
    status: r.status, valorApuradoCents: r.valor_apurado_cents,
    qualificadoEm: r.qualificado_em, retiradoEm: r.retirado_em,
    atendente: r.atendente, documentoConferido: r.documento_conferido,
    observacao: r.observacao,
  };
}

async function getDireito(cli, campanhaId, participanteId) {
  const { rows } = await ex(cli).query(
    'SELECT * FROM brinde_direito WHERE campanha_id = $1 AND participante_id = $2',
    [campanhaId, participanteId]);
  return mapDireito(rows[0]);
}

async function criarDireito(cli, { campanhaId, participanteId, valorApuradoCents }) {
  const id = novoId('BRD');
  // ON CONFLICT DO NOTHING + releitura: se duas requisições simultâneas tentarem
  // qualificar o mesmo CPF, o UNIQUE derruba a segunda e nós devolvemos a que ficou.
  const { rows } = await ex(cli).query(
    `INSERT INTO brinde_direito (id,campanha_id,participante_id,status,valor_apurado_cents)
     VALUES ($1,$2,$3,'QUALIFICADO',$4)
     ON CONFLICT (campanha_id,participante_id) DO NOTHING
     RETURNING *`,
    [id, campanhaId, participanteId, valorApuradoCents]);
  if (!rows.length) return getDireito(cli, campanhaId, participanteId);
  await ex(cli).query(
    `INSERT INTO brinde_historico (direito_id,status_anterior,status_novo,motivo,usuario)
     VALUES ($1,NULL,'QUALIFICADO',$2,'sistema')`,
    [id, `Atingiu o valor mínimo da campanha (R$ ${(valorApuradoCents / 100).toFixed(2)})`]);
  return mapDireito(rows[0]);
}

async function mudarStatusDireito(cli, direitoId, { statusAnterior, status, motivo, usuario, ip, campos }) {
  const sets = ['status = $2'];
  const params = [direitoId, status];
  for (const [col, val] of Object.entries(campos || {})) {
    params.push(val);
    sets.push(`${col} = $${params.length}`);
  }
  await ex(cli).query(`UPDATE brinde_direito SET ${sets.join(', ')} WHERE id = $1`, params);
  await ex(cli).query(
    `INSERT INTO brinde_historico (direito_id,status_anterior,status_novo,motivo,usuario,ip)
     VALUES ($1,$2,$3,$4,$5,$6)`,
    [direitoId, statusAnterior || null, status, motivo || null, usuario || 'sistema', ip || null]);
}

/**
 * Conta brindes já entregues e trava a campanha para a transação.
 *
 * O FOR UPDATE na linha da campanha é o que impede a entrega do 301º brinde:
 * duas atendentes clicando "entregar" no mesmo instante seriam serializadas,
 * e a segunda enxerga o estoque já decrementado pela primeira. Contar sem
 * travar deixaria as duas lerem 299 e entregarem as duas.
 */
async function reservarEstoque(cli, campanhaId) {
  const { rows: c } = await cli.query(
    'SELECT estoque_total FROM campanha WHERE id = $1 FOR UPDATE', [campanhaId]);
  if (!c.length) throw new Error('Campanha não encontrada.');
  const { rows: n } = await cli.query(
    "SELECT count(*)::int AS entregues FROM brinde_direito WHERE campanha_id = $1 AND status = 'RETIRADO'",
    [campanhaId]);
  return { estoqueTotal: c[0].estoque_total, entregues: n[0].entregues };
}

async function contarBrindes(campanhaId) {
  const { rows } = await pool.query(
    `SELECT
       (SELECT estoque_total FROM campanha WHERE id = $1)                                             AS total,
       (SELECT COALESCE(sum(quantidade),0)::int FROM baixa_estoque WHERE campanha_id = $1)            AS baixas,
       count(*) FILTER (WHERE status = 'RETIRADO')::int                                               AS retirados,
       count(*) FILTER (WHERE status = 'QUALIFICADO')::int                                            AS aguardando
     FROM brinde_direito WHERE campanha_id = $1`, [campanhaId]);
  const r = rows[0] || {};
  const total = r.total || 0;
  const retirados = r.retirados || 0;
  const baixas = r.baixas || 0;
  return {
    total, retirados, baixas, aguardando: r.aguardando || 0,
    // As baixas administrativas saíram fisicamente da caixa: precisam entrar na
    // conta, senão o último cliente chega e não encontra brinde.
    disponiveis: Math.max(0, total - retirados - baixas),
  };
}

/**
 * Registra saída de brinde sem participante (divulgação, influenciador, unidade
 * danificada). Trava a campanha na mesma transação que a entrega no balcão usa,
 * para que uma baixa e uma retirada simultâneas não furem o estoque juntas.
 */
async function registrarBaixaEstoque({ campanhaId, quantidade, motivo, usuario, ip }) {
  return tx(async (cli) => {
    const { estoqueTotal, entregues } = await reservarEstoque(cli, campanhaId);
    const { rows: b } = await cli.query(
      'SELECT COALESCE(sum(quantidade),0)::int AS q FROM baixa_estoque WHERE campanha_id = $1',
      [campanhaId]);
    const jaBaixado = b[0].q;
    const disponiveis = estoqueTotal - entregues - jaBaixado;
    if (quantidade > disponiveis) {
      const e = new Error(`Só há ${disponiveis} unidade(s) disponível(is) para baixa.`);
      e.publico = true; e.codigo = 'E-BAIXA-01'; throw e;
    }
    const id = novoId('BX');
    await cli.query(
      `INSERT INTO baixa_estoque (id,campanha_id,quantidade,motivo,usuario)
       VALUES ($1,$2,$3,$4,$5)`, [id, campanhaId, quantidade, motivo, usuario]);
    await auditar(cli, {
      entidade: 'baixa_estoque', entidadeId: id, acao: 'BAIXA_ADMINISTRATIVA',
      usuario, ip,
      valorNovo: { quantidade, motivo, estoqueTotal, entregues, baixasAnteriores: jaBaixado,
                   disponiveisDepois: disponiveis - quantidade },
    });
    return { id, quantidade, motivo, disponiveis: disponiveis - quantidade };
  });
}

async function listarBaixasEstoque(campanhaId) {
  const { rows } = await pool.query(
    'SELECT * FROM baixa_estoque WHERE campanha_id = $1 ORDER BY data_hora DESC', [campanhaId]);
  return rows.map(r => ({
    id: r.id, quantidade: r.quantidade, motivo: r.motivo,
    usuario: r.usuario, dataHora: r.data_hora,
  }));
}

async function listarDireitos(campanhaId, status) {
  const params = [campanhaId];
  let cond = 'b.campanha_id = $1';
  if (status) { params.push(status); cond += ` AND b.status = $${params.length}`; }
  const { rows } = await pool.query(
    `SELECT b.*, p.nome, p.cpf_enc, p.telefone, p.email
     FROM brinde_direito b JOIN participante p ON p.id = b.participante_id
     WHERE ${cond} ORDER BY b.qualificado_em ASC`, params);
  return rows.map(r => ({
    ...mapDireito(r), nome: r.nome, cpf: decifra(r.cpf_enc),
    telefone: r.telefone, email: r.email,
  }));
}

// ---------- usuário admin ----------
async function getUsuarioPorEmail(cli, email) {
  const { rows } = await ex(cli).query(
    'SELECT * FROM usuario WHERE lower(email) = lower($1) AND ativo = TRUE', [email]);
  const r = rows[0];
  return r ? { id: r.id, nome: r.nome, email: r.email, senhaHash: r.senha_hash,
               perfil: r.perfil, mfaSecret: r.mfa_secret, mfaAtivo: r.mfa_ativo } : null;
}

/**
 * Lista para o SCPC (Nota 23): número ativo + dados do participante, com o CPF
 * decifrado. Um JOIN só — a lista pode ter dezenas de milhares de linhas e não
 * cabe fazer uma consulta por número.
 */
async function listaSCPC() {
  const { rows } = await pool.query(
    `SELECT n.serie, n.numero, n.emitido_em, p.cpf_enc, p.nome, p.email, p.telefone
     FROM numero_sorte n JOIN participante p ON p.id = n.participante_id
     WHERE n.status = 'ATIVO' ORDER BY n.seq ASC`);
  return rows.map(r => ({
    serie: r.serie, numero: r.numero, emitidoEm: r.emitido_em,
    cpf: decifra(r.cpf_enc), nome: r.nome, email: r.email, telefone: r.telefone,
  }));
}

module.exports = {
  pool, q, tx, init,
  getCampanha,
  getParticipante, getParticipantePorCpfHash, listarParticipantes, criarParticipante,
  registrarConsentimento, atualizarTotais,
  getNota, getNotaPorChave, getQualquerNotaPorChave, listarNotas, listarCampanhas, notasDoParticipante, criarNota, atualizarStatusNota,
  salvarFoto, getFoto,
  numerosDoParticipante, numerosAtivos, contarNumeros, emitirNumeros, inutilizarNumeros,
  criarSorteio, criarGanhador,
  getParticipacao, salvarParticipacao,
  getDireito, criarDireito, mudarStatusDireito, reservarEstoque, contarBrindes, listarDireitos,
  registrarBaixaEstoque, listarBaixasEstoque,
  registrarValidacaoSefaz, validacoesSefaz,
  getUsuarioPorEmail, listaSCPC,
  auditar, verificarAuditoria, listarAuditoria, verificarNumeros,
  cifra, decifra, hashSenha, conferirSenha,
};
