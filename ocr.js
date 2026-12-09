'use strict';
/**
 * Leitura automática do cupom fotografado.
 *
 * Por que isto existe
 * -------------------
 * A SEFAZ-ES não aceita conexão do nosso servidor (teste de 02/12: DNS resolve,
 * portas 80 e 443 em timeout), então o valor oficial não dá para buscar na
 * fonte. O que sobra é a foto que o próprio cliente enviou — e nela está
 * impresso tudo o que precisamos conferir.
 *
 * O que a leitura procura, e por quê
 * ----------------------------------
 *   1. A CHAVE de 44 dígitos impressa no rodapé. Se ela bater com a chave do
 *      QR cadastrado, está provado que a foto é DESTA nota — fecha o buraco de
 *      alguém cadastrar a chave de um cupom e fotografar outro.
 *   2. O VALOR TOTAL, na linha que traz o rótulo. É o único dado que hoje o
 *      cliente digita e ninguém confere a não ser no olho.
 *
 * Regra de ouro
 * -------------
 * Divergência NUNCA aprova. Se a chave não bater, se o valor não bater, se a
 * foto estiver ilegível ou se a leitura falhar, o resultado é "manda para a
 * fila humana". A automação só pode poupar trabalho, nunca criar aprovação
 * errada — são 300 panettones e uma prestação de contas no fim.
 *
 * Sobre a qualidade da leitura
 * ----------------------------
 * Cupom é papel térmico: borra, amassa, desbota. O Tesseract troca 7 por /,
 * 1 por l, 0 por O. Por isso os números passam por uma normalização antes de
 * virar valor — e por isso a conferência exige DOIS acertos independentes
 * (chave e valor), não um.
 */
const path = require('path');
const { createWorker } = require('tesseract.js');
const { Jimp } = require('jimp');

// O idioma vai junto no projeto (node_modules), e não baixado da internet a
// cada partida: no Render o disco é efêmero e um download no meio da campanha
// seria mais uma coisa para falhar em silêncio.
const LANG_PATH = path.join(__dirname, 'node_modules', '@tesseract.js-data', 'por', '4.0.0');

// Foto de celular chega com 3000x4000. Reduzir para 1100px de largura corta o
// tempo e a memória em mais de 10x sem perder a legibilidade do cupom, que é
// texto grande e de alto contraste.
const LARGURA_OCR = 1100;

let workerPromise = null;
/** Um worker só, reaproveitado: subir um por nota esgotaria a memória. */
function obterWorker() {
  if (!workerPromise) {
    workerPromise = createWorker('por', 1, {
      langPath: LANG_PATH, gzip: true, cacheMethod: 'none',
    }).catch((e) => { workerPromise = null; throw e; });
  }
  return workerPromise;
}

async function encerrar() {
  if (!workerPromise) return;
  try { (await workerPromise).terminate(); } catch { /* já caiu */ }
  workerPromise = null;
}

// ------------------------------------------------------------ normalização
// Trocas que o Tesseract faz em papel térmico, em contexto numérico.
const CONFUSOES = { '/': '7', '|': '1', 'l': '1', 'I': '1', 'i': '1',
                    'O': '0', 'o': '0', 'D': '0', 'S': '5', 's': '5', 'B': '8' };

/**
 * "31/.5/" -> 31757 (centavos). Devolve null se não der um valor crível.
 * O último separador é o decimal; o que vem antes é milhar.
 */
function paraCentavos(bruto) {
  let s = String(bruto).split('').map((c) => CONFUSOES[c] ?? c).join('');
  s = s.replace(/[^\d.,]/g, '');
  const ultimo = Math.max(s.lastIndexOf(','), s.lastIndexOf('.'));
  if (ultimo === -1) return null;
  const centavos = s.slice(ultimo + 1).replace(/\D/g, '');
  const inteiros = s.slice(0, ultimo).replace(/\D/g, '');
  if (centavos.length !== 2 || !inteiros.length) return null;
  const n = parseInt(inteiros, 10) * 100 + parseInt(centavos, 10);
  // Acima de R$ 1 milhão é lixo de leitura, não nota de shopping.
  return n > 0 && n < 100000000 ? n : null;
}

/** Todo trecho que parece dinheiro na linha. */
function valoresNaLinha(linha) {
  const achados = [];
  const re = /\d[\d.,\/lIiOoDSsB|]*[.,][\d\/lIiOoDSsB|]{2}(?!\d)/g;
  let m;
  while ((m = re.exec(linha))) {
    const c = paraCentavos(m[0]);
    if (c) achados.push(c);
  }
  return achados;
}

// -------------------------------------------------------- rótulo do total
/** Distância de edição, para aceitar "folal" como "total". */
function distancia(a, b) {
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 0; j <= b.length; j += 1) d[0][j] = j;
  for (let i = 1; i <= a.length; i += 1)
    for (let j = 1; j <= b.length; j += 1)
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1,
        d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
  return d[a.length][b.length];
}

/**
 * A linha anuncia o total da nota?
 * Tolera erro de leitura no rótulo, mas recusa "QTD. Total de itens", que traz
 * a palavra certa e um número que não é dinheiro.
 */
function linhaDeTotal(linha) {
  const limpa = linha.toLowerCase();
  if (/itens|itens\.|qtd/.test(limpa)) return false;
  if (/pagar/.test(limpa)) return true;
  const palavras = limpa.split(/[^a-zà-ú]+/).filter((p) => p.length >= 4);
  return palavras.some((p) => distancia(p, 'total') <= 2);
}

// -------------------------------------------------------------- a chave
/** Chave de 44 dígitos impressa no cupom, normalmente em 11 grupos de 4. */
function chaveNoTexto(texto) {
  const normalizado = texto.split('').map((c) => CONFUSOES[c] ?? c).join('');
  // Junta sequências de dígitos separadas por espaço e procura 44 seguidos.
  const compacto = normalizado.replace(/[^\d\s]/g, ' ').replace(/\s+/g, ' ');
  const candidatos = [];
  const blocos = compacto.split(' ');
  for (let i = 0; i < blocos.length; i += 1) {
    let junta = '';
    for (let j = i; j < blocos.length && junta.length < 44; j += 1) junta += blocos[j];
    if (junta.length === 44) candidatos.push(junta);
  }
  return candidatos;
}

// ------------------------------------------------------------- a leitura
/**
 * Lê a foto e devolve o que achou. Nunca lança: erro vira { ok: false }, e
 * quem chamou manda a nota para a fila humana.
 */
async function lerCupom(buffer) {
  const t0 = Date.now();
  try {
    const img = await Jimp.read(buffer);
    img.greyscale();
    if (img.width > LARGURA_OCR) img.resize({ w: LARGURA_OCR });
    img.contrast(0.3);
    const png = await img.getBuffer('image/png');

    const worker = await obterWorker();
    const { data } = await worker.recognize(png);
    const texto = data.text || '';

    const linhas = texto.split('\n');
    const totais = [];
    const todos = [];
    for (const linha of linhas) {
      const v = valoresNaLinha(linha);
      todos.push(...v);
      if (v.length && linhaDeTotal(linha)) totais.push(Math.max(...v));
    }

    return {
      ok: true,
      ms: Date.now() - t0,
      totalRotuladoCents: totais.length ? Math.max(...totais) : null,
      valoresCents: [...new Set(todos)].sort((a, b) => a - b),
      chavesLidas: chaveNoTexto(texto),
      confianca: data.confidence,
      texto,
    };
  } catch (e) {
    return { ok: false, erro: e.message, ms: Date.now() - t0 };
  }
}

/**
 * Confere a leitura contra o que foi cadastrado.
 *
 * @param {object} leitura   saída de lerCupom
 * @param {object} nota      { chaveNfe, valorTotalCents }
 * @returns {{aprova:boolean, motivo:string, chaveConfere:boolean, valorConfere:boolean}}
 */
function conferir(leitura, nota) {
  const base = { aprova: false, chaveConfere: false, valorConfere: false,
                 valorLidoCents: leitura.ok ? leitura.totalRotuladoCents : null };
  if (!leitura.ok) return { ...base, motivo: `leitura falhou: ${leitura.erro}` };

  const chave = String(nota.chaveNfe || '').replace(/[^0-9A-Za-z]/g, '').toUpperCase();
  base.chaveConfere = !!chave && leitura.chavesLidas.includes(chave);
  base.valorConfere = leitura.totalRotuladoCents === nota.valorTotalCents;

  if (!chave)
    return { ...base, motivo: 'nota sem chave: não dá para provar que a foto é desta nota' };
  if (!base.chaveConfere)
    return { ...base, motivo: 'a chave impressa na foto não foi lida ou não confere com a do QR' };
  if (leitura.totalRotuladoCents === null)
    return { ...base, motivo: 'não foi possível ler o valor total na foto' };
  if (!base.valorConfere)
    return { ...base, motivo: `valor da foto (${leitura.totalRotuladoCents}) difere do informado (${nota.valorTotalCents})` };

  return { ...base, aprova: true, motivo: 'chave e valor conferem com a foto' };
}

module.exports = { lerCupom, conferir, encerrar, paraCentavos, linhaDeTotal, chaveNoTexto };
