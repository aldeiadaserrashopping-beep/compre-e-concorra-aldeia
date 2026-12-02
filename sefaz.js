'use strict';
/**
 * Conferência da nota na SEFAZ-ES a partir do QR Code da NFC-e.
 *
 * Por que isto existe
 * ------------------
 * A chave de 44 dígitos já nos dá CNPJ emitente e mês da nota, e o UNIQUE em
 * chave_nfe já impede a mesma nota entrar duas vezes. O que falta, e que hoje
 * o cliente digita e uma pessoa confere na foto, é o VALOR e a DATA exata.
 * A SEFAZ devolve os dois do jeito que a loja declarou — prova melhor do que
 * olhar a foto. É isso, e só isso, que este módulo busca.
 *
 * O QR da NFC-e versão 2 no ES carrega:  chave|versão|ambiente|token|hash
 * Nenhum valor. Mas a URL do QR é, ela mesma, a consulta autenticada pelo hash
 * — por isso ela abre a nota completa sem CAPTCHA. Guardamos o texto do QR
 * justamente para poder refazer essa consulta depois.
 *
 * Segurança (importante)
 * ----------------------
 * O texto do QR vem do participante, logo é entrada não confiável. Antes de
 * qualquer requisição:
 *   1. a URL precisa ser http(s) e de host da lista branca da SEFAZ-ES;
 *   2. a chave dentro da URL precisa bater com a chave que já validamos;
 *   3. não seguimos redirecionamento para fora da lista branca;
 *   4. há limite de tempo e de tamanho de resposta.
 * Sem isso, um QR forjado viraria um pedido de rede feito pelo nosso servidor
 * para onde o fraudador quisesse.
 *
 * Falha nunca recusa a nota
 * -------------------------
 * SEFAZ fora do ar, nota não encontrada, página em formato novo: tudo devolve
 * { ok: false, motivo } e a nota segue para a fila humana, como hoje. A
 * automação só pode ADIANTAR a aprovação, nunca inventar uma recusa.
 */
const https = require('https');
const http = require('http');
const { URL } = require('url');
const net = require('net');
const dns = require('dns').promises;
const core = require('./core');

// Hosts que a SEFAZ-ES usa para consulta de NFC-e. Qualquer outro é recusado
// antes de abrir conexão.
const HOSTS = new Set([
  'app.sefaz.es.gov.br',
  'www.sefaz.es.gov.br',
  'sefaz.es.gov.br',
  'nfce.sefaz.es.gov.br',
]);

// 20s, e não 9s: a consulta pública da SEFAZ é lenta em horário de pico, e um
// tempo curto demais transformaria lentidão em nota jogada na fila humana.
const TIMEOUT_MS = 20000;
const MAX_BYTES = 2 * 1024 * 1024;
const MAX_REDIRECTS = 3;

/** Erros de rede (e só eles) justificam tentar de novo em http. */
const falhaDeRede = (e) => ['E-SEFAZ-11', 'E-SEFAZ-12'].includes(e.codigo);

/** Erro de negócio, no mesmo formato do resto do sistema. */
function err(codigo, mensagem) {
  const e = new Error(mensagem); e.codigo = codigo; return e;
}

// ----------------------------------------------------------------- a URL
/**
 * Valida o texto do QR e devolve a URL de consulta, ou lança.
 * @param {string} qrTexto   conteúdo lido do QR
 * @param {string} chaveEsperada  chave de 44 dígitos já validada pelo sistema
 */
function urlDeConsulta(qrTexto, chaveEsperada) {
  const texto = String(qrTexto || '').trim();
  if (!texto) throw err('E-SEFAZ-01', 'QR vazio');

  let u;
  try { u = new URL(texto); }
  catch { throw err('E-SEFAZ-02', 'QR não contém uma URL de consulta'); }

  // O QR da NFC-e no ES é impresso com http://, não https. Aceitamos os dois,
  // mas SEMPRE tentamos primeiro por https: em http qualquer um no caminho da
  // rede poderia alterar o valor que a SEFAZ devolve — e é exatamente esse
  // valor que vai aprovar a nota sozinho.
  if (u.protocol !== 'https:' && u.protocol !== 'http:')
    throw err('E-SEFAZ-03', `URL do QR não é http(s): ${u.protocol}`);
  if (!HOSTS.has(u.hostname.toLowerCase()))
    throw err('E-SEFAZ-04', `Host fora da SEFAZ-ES: ${u.hostname}`);

  // A chave dentro da URL tem de ser a mesma que já conferimos. Isso impede
  // que um QR de outra nota (ou montado à mão) seja consultado no lugar dela.
  const chaveNaUrl = core.extrairChaveDeQR(texto);
  if (!chaveNaUrl) throw err('E-SEFAZ-05', 'URL do QR não traz a chave de 44 dígitos');
  if (chaveEsperada && chaveNaUrl !== String(chaveEsperada).replace(/\D/g, ''))
    throw err('E-SEFAZ-06', 'A chave do QR não é a chave da nota cadastrada');

  // URL segura (o que usamos) e a original do QR (reserva, se a SEFAZ não
  // atender em https).
  const segura = new URL(u.href); segura.protocol = 'https:';
  return { url: segura, urlOriginal: u, chave: chaveNaUrl, eraHttp: u.protocol === 'http:' };
}

// -------------------------------------------------------------- a leitura
/** GET simples, com limite de tempo, de tamanho e de redirecionamento. */
function buscar(u, redirecionamentos = 0) {
  const cliente = u.protocol === 'http:' ? http : https;
  return new Promise((resolve, reject) => {
    const req = cliente.get(u, {
      timeout: TIMEOUT_MS,
      headers: {
        // Identifica a origem da consulta. A SEFAZ é um serviço público de
        // consulta de documento fiscal; não há porque nos disfarçarmos.
        'User-Agent': 'AldeiaPremia/1.0 (consulta de NFC-e para campanha promocional)',
        'Accept': 'text/html,application/xhtml+xml',
        'Accept-Language': 'pt-BR,pt;q=0.9',
      },
    }, (res) => {
      const { statusCode, headers } = res;

      if ([301, 302, 303, 307, 308].includes(statusCode) && headers.location) {
        res.resume();
        if (redirecionamentos >= MAX_REDIRECTS)
          return reject(err('E-SEFAZ-07', 'redirecionamentos demais'));
        let destino;
        try { destino = new URL(headers.location, u); }
        catch { return reject(err('E-SEFAZ-08', 'redirecionamento inválido')); }
        if (!['https:', 'http:'].includes(destino.protocol) || !HOSTS.has(destino.hostname.toLowerCase()))
          return reject(err('E-SEFAZ-09', `redirecionamento para fora da SEFAZ: ${destino.hostname}`));
        return resolve(buscar(destino, redirecionamentos + 1));
      }

      let bytes = 0;
      const partes = [];
      res.on('data', (c) => {
        bytes += c.length;
        if (bytes > MAX_BYTES) { req.destroy(); return reject(err('E-SEFAZ-10', 'resposta grande demais')); }
        partes.push(c);
      });
      res.on('end', () => resolve({
        statusCode,
        // A página da SEFAZ vem em latin1 em algumas UFs e utf-8 em outras.
        // Decidimos pelo cabeçalho e, na dúvida, testamos qual não gera "�".
        html: decodificar(Buffer.concat(partes), headers['content-type'] || ''),
        tamanho: bytes,
      }));
    });
    req.on('timeout', () => { req.destroy(); reject(err('E-SEFAZ-11', 'SEFAZ não respondeu a tempo')); });
    req.on('error', (e) => reject(err('E-SEFAZ-12', `falha de rede: ${e.message}`)));
  });
}

function decodificar(buf, contentType) {
  const ct = contentType.toLowerCase();
  if (ct.includes('iso-8859') || ct.includes('latin1') || ct.includes('windows-1252'))
    return buf.toString('latin1');
  const utf = buf.toString('utf8');
  if (!utf.includes('�')) return utf;
  return buf.toString('latin1');
}

// ------------------------------------------------------------- a extração
const semTags = (h) => String(h)
  .replace(/<script[\s\S]*?<\/script>/gi, ' ')
  .replace(/<style[\s\S]*?<\/style>/gi, ' ')
  .replace(/<[^>]+>/g, ' ')
  .replace(/&nbsp;/gi, ' ')
  .replace(/&amp;/gi, '&')
  .replace(/\s+/g, ' ')
  .trim();

/** "1.234,56" -> 123456 */
function paraCents(s) {
  const limpo = String(s).replace(/\./g, '').replace(',', '.');
  const n = Number(limpo);
  if (!Number.isFinite(n) || n <= 0) return null;
  return Math.round(n * 100);
}

/**
 * Valor total da nota.
 * A página padrão da NFC-e marca o total com class="totalNumb txtMax". Como o
 * layout pode mudar, tentamos em ordem de confiança e só aceitamos se achar.
 */
function extrairValorCents(html) {
  // 1) marcação própria do total na página padrão da NFC-e
  const m1 = html.match(/class="[^"]*totalNumb\s+txtMax[^"]*"[^>]*>\s*R?\$?\s*([\d.]+,\d{2})/i);
  if (m1) return { cents: paraCents(m1[1]), via: 'totalNumb' };

  // 2) rótulos, no texto já sem tags
  const texto = semTags(html);
  const rotulos = [
    [/Valor\s+a\s+pagar\s*R?\$?\s*([\d.]+,\d{2})/i, 'valor a pagar'],
    [/Valor\s+total\s+R?\$?\s*([\d.]+,\d{2})/i, 'valor total'],
    [/VALOR\s+TOTAL\s+DA\s+NOTA\s*R?\$?\s*([\d.]+,\d{2})/i, 'valor total da nota'],
    [/Total\s*(?:a\s*pagar)?\s*R?\$\s*([\d.]+,\d{2})/i, 'total'],
  ];
  for (const [re, via] of rotulos) {
    const m = texto.match(re);
    if (m) { const c = paraCents(m[1]); if (c) return { cents: c, via }; }
  }
  return { cents: null, via: null };
}

/** Data de emissão, como 'YYYY-MM-DD'. */
function extrairData(html) {
  const texto = semTags(html);
  const padroes = [
    /Emiss[ãa]o\s*:?\s*(\d{2})\/(\d{2})\/(\d{4})/i,
    /Data\s+de\s+Emiss[ãa]o\s*:?\s*(\d{2})\/(\d{2})\/(\d{4})/i,
    /(\d{2})\/(\d{2})\/(\d{4})\s+\d{2}:\d{2}/,
  ];
  for (const re of padroes) {
    const m = texto.match(re);
    if (m) return `${m[3]}-${m[2]}-${m[1]}`;
  }
  // último recurso: dhEmi em XML/JSON embutido
  const iso = html.match(/dhEmi[^>]*>\s*(\d{4}-\d{2}-\d{2})/i);
  return iso ? iso[1] : null;
}

/** CNPJ do emitente, só dígitos. */
function extrairCnpj(html) {
  const texto = semTags(html);
  const m = texto.match(/CNPJ\s*:?\s*(\d{2}\.?\d{3}\.?\d{3}\/?\d{4}-?\d{2})/i);
  return m ? m[1].replace(/\D/g, '') : null;
}

/** Sinais de que a SEFAZ não achou a nota (não é erro nosso, nem recusa). */
function naoEncontrada(html) {
  const t = semTags(html).toLowerCase();
  return /n[ãa]o\s+(foi\s+)?encontrad|inexistente|nenhum\s+documento|chave\s+de\s+acesso\s+inv[áa]lida/.test(t);
}

// ------------------------------------------------------------ a consulta
/**
 * Consulta a nota na SEFAZ-ES.
 *
 * Nunca lança por falha de rede ou de leitura: devolve ok:false com o motivo,
 * para quem chamou mandar a nota para a fila humana.
 */
async function consultar(qrTexto, chaveEsperada) {
  let alvo;
  try { alvo = urlDeConsulta(qrTexto, chaveEsperada); }
  catch (e) { return { ok: false, motivo: e.message, codigo: e.codigo }; }

  let r, inseguro = false;
  try { r = await buscar(alvo.url); }
  catch (e) {
    // https não atendeu. Se o QR veio em http, tentamos por ali — mas marcamos
    // a leitura como insegura, e quem aprova sozinho não aceita leitura insegura.
    if (!(falhaDeRede(e) && alvo.eraHttp))
      return { ok: false, motivo: e.message, codigo: e.codigo };
    try { r = await buscar(alvo.urlOriginal); inseguro = true; }
    catch (e2) { return { ok: false, motivo: e2.message, codigo: e2.codigo }; }
  }

  if (r.statusCode !== 200)
    return { ok: false, motivo: `SEFAZ respondeu HTTP ${r.statusCode}`, httpStatus: r.statusCode };
  if (naoEncontrada(r.html))
    return { ok: false, motivo: 'SEFAZ não encontrou esta nota', codigo: 'E-SEFAZ-13', tamanho: r.tamanho };

  const { cents, via } = extrairValorCents(r.html);
  const data = extrairData(r.html);
  const cnpj = extrairCnpj(r.html);

  if (!cents)
    return { ok: false, motivo: 'não foi possível ler o valor na página da SEFAZ',
             codigo: 'E-SEFAZ-14', tamanho: r.tamanho, data, cnpj };

  return { ok: true, valorCents: cents, data, cnpj, via, inseguro,
           httpStatus: r.statusCode, tamanho: r.tamanho, chave: alvo.chave };
}

/**
 * Diagnóstico de rede até a SEFAZ. Responde a pergunta que o "não respondeu a
 * tempo" não responde: o nome resolve? a porta aceita conexão? Sem isto, a
 * diferença entre "SEFAZ lenta" e "SEFAZ não fala com servidor fora do Brasil"
 * fica no chute — e a decisão de hospedar em outro lugar depende dessa resposta.
 */
async function diagnosticar(host = 'app.sefaz.es.gov.br') {
  const d = { host };
  const t0 = Date.now();
  try {
    const { address } = await dns.lookup(host);
    d.dns = { ok: true, ip: address, ms: Date.now() - t0 };
  } catch (e) {
    d.dns = { ok: false, erro: e.code || e.message, ms: Date.now() - t0 };
    return d;
  }
  d.portas = {};
  for (const porta of [443, 80]) {
    d.portas[porta] = await new Promise((resolve) => {
      const ini = Date.now();
      const s = net.connect({ host, port: porta });
      s.setTimeout(8000);
      s.on('connect', () => { s.destroy(); resolve({ ok: true, ms: Date.now() - ini }); });
      s.on('timeout', () => { s.destroy(); resolve({ ok: false, erro: 'timeout', ms: Date.now() - ini }); });
      s.on('error', (e) => { s.destroy(); resolve({ ok: false, erro: e.code || e.message, ms: Date.now() - ini }); });
    });
  }
  return d;
}

/** Diagnóstico em uma linha, para caber na mensagem de erro do painel. */
function resumoRede(d) {
  if (!d) return '';
  if (!d.dns || !d.dns.ok) return ` | DNS falhou: ${(d.dns || {}).erro}`;
  const portas = Object.entries(d.portas || {})
    .map(([p, r]) => `${p}:${r.ok ? `ok ${r.ms}ms` : r.erro}`).join(' ');
  return ` | DNS ${d.dns.ip} (${d.dns.ms}ms) | portas ${portas}`;
}

/**
 * Modo sonda: igual a consultar(), mas devolve também um resumo do que veio,
 * para ajustar os padrões de leitura sem ficar adivinhando. Só o painel
 * administrativo chama isto, e nunca grava nada.
 */
async function sondar(qrTexto) {
  const saida = { entrada: String(qrTexto || '').slice(0, 300) };
  saida.rede = await diagnosticar();
  let alvo;
  try { alvo = urlDeConsulta(qrTexto, null); }
  catch (e) { saida.erro = `${e.codigo}: ${e.message}`; return saida; }
  saida.url = alvo.url.origin + alvo.url.pathname;
  saida.chave = alvo.chave;

  let r;
  try { r = await buscar(alvo.url); }
  catch (e) {
    if (!(falhaDeRede(e) && alvo.eraHttp)) {
      saida.erro = `${e.codigo}: ${e.message}${resumoRede(saida.rede)}`; return saida;
    }
    saida.avisoHttps = `https não atendeu (${e.message}); repetindo em http`;
    try { r = await buscar(alvo.urlOriginal); saida.inseguro = true; }
    catch (e2) { saida.erro = `${e2.codigo}: ${e2.message}${resumoRede(saida.rede)}`; return saida; }
  }

  saida.httpStatus = r.statusCode;
  saida.tamanho = r.tamanho;
  saida.naoEncontrada = naoEncontrada(r.html);
  const v = extrairValorCents(r.html);
  saida.valorCents = v.cents; saida.via = v.via;
  saida.data = extrairData(r.html);
  saida.cnpj = extrairCnpj(r.html);
  // Trechos em volta de "R$" e de "Emiss": é o bastante para corrigir o padrão
  // de leitura, sem despejar a nota inteira no log.
  const texto = semTags(r.html);
  saida.trechos = [];
  for (const re of [/R\$/g, /Emiss/gi, /Total/gi]) {
    let m; let n = 0;
    while ((m = re.exec(texto)) && n < 3) {
      saida.trechos.push(texto.slice(Math.max(0, m.index - 70), m.index + 70));
      n += 1;
    }
  }
  return saida;
}

module.exports = { consultar, sondar, diagnosticar, urlDeConsulta, extrairValorCents, extrairData, extrairCnpj, HOSTS };
