'use strict';
/**
 * Testes da conferência na SEFAZ-ES.
 *
 * Não chamam a SEFAZ: testam as duas coisas que, se estiverem erradas, causam
 * estrago — as travas contra um QR forjado (o texto do QR vem do participante)
 * e a leitura do valor, da data e do CNPJ na página devolvida.
 *
 * Uso: node test-sefaz.js
 */
const sefaz = require('./sefaz');

let passou = 0, falhou = 0;
const ok = (cond, nome, detalhe) => {
  if (cond) { console.log(`  ok    ${nome}`); passou += 1; }
  else { console.log(`  FALHA ${nome}\n          ${detalhe || ''}`); falhou += 1; }
};

// QR real de um cupom de loja participante (Mahai Serra, 01/12/2026).
// Repare no http://: é assim que a NFC-e é impressa no ES.
const QR_REAL = 'http://app.sefaz.es.gov.br/ConsultaNFCe/qrcode.aspx?p=' +
  '32261234084985000526650070000249201003854215|2|1|2|6498D14E4598FF04A1B44F1031485C7CA0AEB975';
const CHAVE_REAL = '32261234084985000526650070000249201003854215';

// ------------------------------------------------- travas contra QR forjado
function recusa(nome, qr, chaveEsperada) {
  try {
    sefaz.urlDeConsulta(qr, chaveEsperada);
    ok(false, nome, 'deveria ter recusado e aceitou');
  } catch (e) { ok(true, nome); }
}

recusa('QR vazio não vira consulta', '');
recusa('Texto sem URL não vira consulta', CHAVE_REAL);
recusa('Host fora da SEFAZ é recusado',
  'https://exemplo-invasor.com/qrcode.aspx?p=' + CHAVE_REAL + '|2|1|2|abc');
recusa('URL sem chave de 44 dígitos é recusada',
  'http://app.sefaz.es.gov.br/ConsultaNFCe/qrcode.aspx?p=abc|2|1|2|abc');
recusa('QR de outra nota é recusado',
  QR_REAL, '32261299999999000199650010000000011000000017');

// ------------------------------------------------------- o caminho legítimo
const alvo = sefaz.urlDeConsulta(QR_REAL, CHAVE_REAL);
ok(alvo.url.protocol === 'https:', 'Consulta sempre por https, mesmo com QR em http',
  `veio ${alvo.url.protocol}`);
ok(alvo.eraHttp === true, 'Marca que o QR veio em http');
ok(alvo.chave === CHAVE_REAL, 'Extrai a chave certa do QR');
ok(alvo.url.hostname === 'app.sefaz.es.gov.br', 'Mantém o host da SEFAZ');

// --------------------------------------------- leitura da página da SEFAZ
const amostras = [
  ['marcação própria do total', '<span class="totalNumb txtMax">317,57</span>', 31757],
  ['rótulo "Valor a pagar"', '<div>Valor a pagar R$ 1.234,56</div>', 123456],
  ['rótulo "Valor total"', '<td>Valor total R$</td><td>300,00</td>', 30000],
];
for (const [nome, html, esperado] of amostras) {
  const v = sefaz.extrairValorCents(html);
  ok(v.cents === esperado, `Lê o valor pela ${nome}`, `veio ${v.cents}, esperava ${esperado}`);
}
ok(sefaz.extrairValorCents('<p>nada de valor aqui</p>').cents === null,
  'Não inventa valor quando a página não traz');
ok(sefaz.extrairData('<p>Emissão: 01/12/2026 13:57:41</p>') === '2026-12-01', 'Lê a data de emissão');
ok(sefaz.extrairCnpj('<p>CNPJ: 34.084.985/0005-26</p>') === '34084985000526', 'Lê o CNPJ do emitente');

console.log(`\n  ${passou} passaram, ${falhou} falharam\n`);
process.exit(falhou ? 1 : 0);
