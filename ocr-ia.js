'use strict';
/**
 * Leitura do cupom por modelo de IA que enxerga imagem.
 *
 * Por que existe
 * --------------
 * O Tesseract (ocr.js) lê bem cupom fotografado de perto e erra em foto
 * distante ou amassada — foi o que aconteceu com a nota de 02/12 da Vitória
 * Calçados, onde ele achou a chave e perdeu o valor. Um modelo que enxerga
 * imagem resolve esses casos.
 *
 * A trava que torna isto seguro
 * -----------------------------
 * O modelo NUNCA recebe o que se espera encontrar. Ele só transcreve o que vê;
 * a comparação com a chave cadastrada e com o valor digitado acontece depois,
 * no servidor. Assim não existe o risco de ele "concordar" com um valor errado
 * para agradar quem perguntou — ele não sabe qual é a resposta desejada.
 *
 * Privacidade
 * -----------
 * Sai daqui APENAS a imagem da nota. Nome, CPF, telefone, e-mail e qualquer
 * outro dado do cadastro ficam no servidor. Isso é o que a cláusula da Política
 * de Privacidade afirma, e o código precisa continuar sendo verdade.
 *
 * Falha nunca recusa
 * ------------------
 * Sem chave configurada, erro de rede, resposta estranha, estouro de limite:
 * tudo devolve { ok: false } e quem chamou cai no Tesseract. Se ele também
 * falhar, a nota vai para a fila humana. Em nenhum caminho a nota é recusada
 * por causa de leitura.
 */
const https = require('https');
const { Jimp } = require('jimp');

const API_HOST = 'api.anthropic.com';
const API_VERSAO = '2023-06-01';
// Modelo configurável: se um dia sair um melhor, troca pela variável, sem deploy.
const MODELO = process.env.IA_MODELO || 'claude-sonnet-5-5';
const TIMEOUT_MS = 45000;
// 1600px no maior lado: o suficiente para ler letra de cupom e pequeno o
// bastante para a chamada sair barata e rápida.
const LARGURA_ENVIO = 1600;

const configurado = () => !!process.env.ANTHROPIC_API_KEY;

const INSTRUCAO = [
  'Esta imagem é um documento fiscal brasileiro: cupom de loja (NFC-e), DANFE',
  'de NF-e, ou nota de serviço (NFS-e de clínica, academia, salão, ótica).',
  'Transcreva EXATAMENTE o que está impresso, sem calcular nada e sem supor.',
  'Responda só com JSON, sem texto antes ou depois, neste formato:',
  '{"chave":"só os dígitos da chave de acesso, sem espaços, ou null",',
  ' "valorTotal":"como impresso, ex 1.234,56, ou null",',
  ' "valorAPagar":"como impresso, ou null",',
  ' "cnpj":"CNPJ de QUEM EMITIU (a loja/prestador), só dígitos, ou null",',
  ' "dataEmissao":"AAAA-MM-DD ou null",',
  ' "legivel":true ou false,',
  ' "variosCupons":true se a imagem tiver MAIS DE UM cupom/nota, senão false}',
  'Regras:',
  '- A chave de acesso tem 44 dígitos em cupom de loja (NFC-e) e nota de produto',
  '  (NF-e), e 50 caracteres em nota de serviço (NFS-e de clínica, academia,',
  '  salão). A de 50 pode terminar em LETRAS (ex.: ...4626127000 04T5E0):',
  '  copie as letras também, não descarte.',
  '- Em cupom ela aparece depois de "Consulte pela chave de acesso", em grupos de',
  '  4 dígitos; em DANFE aparece embaixo do código de barras, em letra miúda.',
  '  Junte todos os grupos e devolva só os dígitos, sem espaços.',
  '- "valorTotal" é a linha rotulada Valor Total (antes de desconto).',
  '- "valorAPagar" é a linha rotulada Valor a pagar (depois do desconto).',
  '- Se o cupom traz só um dos dois, preencha o que existe e deixe o outro null.',
  '- NÃO use o valor pago no cartão nem o subtotal de itens.',
  '- NUNCA devolva o CNPJ/CPF do consumidor nem o da empresa que desenvolveu o',
  '  sistema do caixa. O emitente é o nome que encabeça o documento.',
  '- Se não conseguir ler um campo com certeza, use null. Nunca invente.',
  '- "legivel": false se a foto estiver borrada ou cortada demais para conferir.',
  '- "variosCupons": true quando houver mais de um documento fiscal na mesma',
  '  imagem. Nesse caso preencha os campos do PRIMEIRO cupom e marque o campo.',
].join('\n');

/** "1.234,56" -> 123456. Devolve null para qualquer coisa que não seja valor. */
function paraCentavos(bruto) {
  if (bruto === null || bruto === undefined) return null;
  const s = String(bruto).replace(/[^\d.,]/g, '');
  const ultimo = Math.max(s.lastIndexOf(','), s.lastIndexOf('.'));
  if (ultimo === -1) return null;
  const centavos = s.slice(ultimo + 1).replace(/\D/g, '');
  const inteiros = s.slice(0, ultimo).replace(/\D/g, '');
  if (centavos.length !== 2 || !inteiros.length) return null;
  const n = parseInt(inteiros, 10) * 100 + parseInt(centavos, 10);
  return n > 0 && n < 100000000 ? n : null;
}

function chamar(corpo) {
  return new Promise((resolve, reject) => {
    const dados = Buffer.from(JSON.stringify(corpo));
    const req = https.request({
      host: API_HOST, path: '/v1/messages', method: 'POST', timeout: TIMEOUT_MS,
      headers: {
        'x-api-key': process.env.ANTHROPIC_API_KEY,
        'anthropic-version': API_VERSAO,
        'content-type': 'application/json',
        'content-length': dados.length,
      },
    }, (res) => {
      const partes = [];
      res.on('data', (c) => partes.push(c));
      res.on('end', () => {
        const txt = Buffer.concat(partes).toString('utf8');
        if (res.statusCode !== 200)
          return reject(new Error(`HTTP ${res.statusCode}: ${txt.slice(0, 200)}`));
        try { resolve(JSON.parse(txt)); }
        catch { reject(new Error('resposta da API não é JSON')); }
      });
    });
    req.on('timeout', () => { req.destroy(); reject(new Error('API não respondeu a tempo')); });
    req.on('error', (e) => reject(new Error(`falha de rede: ${e.message}`)));
    req.end(dados);
  });
}

/** Extrai o JSON da resposta, tolerando cercas de código em volta. */
function lerJson(resposta) {
  const texto = (resposta.content || [])
    .filter((b) => b.type === 'text').map((b) => b.text).join('\n').trim();
  const limpo = texto.replace(/^```(?:json)?/i, '').replace(/```$/, '').trim();
  const ini = limpo.indexOf('{');
  const fim = limpo.lastIndexOf('}');
  if (ini === -1 || fim === -1) throw new Error('resposta sem JSON');
  return JSON.parse(limpo.slice(ini, fim + 1));
}

/**
 * Lê o cupom. Devolve no MESMO formato de ocr.lerCupom(), para que a função
 * de conferência sirva para os dois leitores sem alteração.
 */
async function lerCupom(buffer) {
  const t0 = Date.now();
  if (!configurado())
    return { ok: false, erro: 'ANTHROPIC_API_KEY não configurada', ms: 0, via: 'ia' };

  try {
    // Reduz antes de enviar: menos dado trafegado, chamada mais barata, e
    // nenhuma perda prática — cupom é texto grande e de alto contraste.
    const img = await Jimp.read(buffer);
    if (img.width > LARGURA_ENVIO) img.resize({ w: LARGURA_ENVIO });
    const jpeg = await img.getBuffer('image/jpeg', { quality: 85 });

    const resposta = await chamar({
      model: MODELO,
      // Folga grande de propósito: com 400 a resposta já chegou cortada no meio
      // do JSON e a leitura virou "resposta sem JSON" — um erro caro para
      // economizar centavos.
      max_tokens: 2000,
      messages: [{
        role: 'user',
        content: [
          { type: 'image', source: { type: 'base64', media_type: 'image/jpeg',
                                     data: jpeg.toString('base64') } },
          { type: 'text', text: INSTRUCAO },
        ],
      }],
    });

    const j = lerJson(resposta);

    // Mesma regra do outro leitor: havendo "a pagar", é ele que vale.
    const aPagar = paraCentavos(j.valorAPagar);
    const total = paraCentavos(j.valorTotal);
    const referencia = aPagar !== null ? aPagar : total;

    // Letras preservadas: chave de NFS-e nacional termina em caracteres
    // alfanuméricos de verificação.
    const chave = String(j.chave || '').replace(/[^0-9A-Za-z]/g, '').toUpperCase();
    const uso = resposta.usage || {};

    return {
      ok: true, via: 'ia', modelo: MODELO, ms: Date.now() - t0,
      totalRotuladoCents: referencia,
      rotulo: aPagar !== null ? 'a pagar' : (total !== null ? 'valor total' : null),
      valoresCents: [aPagar, total].filter((v) => v !== null),
      // 44 = NFC-e/NF-e, 50 = NFS-e de serviço. Antes só 44 era aceito, e por
      // isso nota de clínica nunca passava na conferência automática.
      chavesLidas: (chave.length === 44 || chave.length === 50) ? [chave] : [],
      cnpj: j.cnpj ? String(j.cnpj).replace(/\D/g, '') : null,
      dataEmissao: j.dataEmissao || null,
      legivel: j.legivel !== false,
      // Foto com mais de um cupom não pode ter o valor corrigido sozinho: o
      // valor lido pode ser de outro documento que não o da chave cadastrada.
      variosCupons: j.variosCupons === true,
      tokens: { entrada: uso.input_tokens, saida: uso.output_tokens },
    };
  } catch (e) {
    return { ok: false, erro: e.message, ms: Date.now() - t0, via: 'ia' };
  }
}

module.exports = { lerCupom, configurado, paraCentavos, lerJson, MODELO };
