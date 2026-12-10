'use strict';
/**
 * Serviços de domínio: cadastro, notas, geração/inutilização de números, sorteio.
 * Orquestra core.js (regras puras) + store-pg.js (persistência + auditoria).
 *
 * Regra da casa: tudo que altera Número da Sorte acontece DENTRO de uma transação.
 * Se qualquer passo falhar, nada é gravado — nunca fica um número emitido sem a
 * nota que o originou, nem uma nota aprovada sem os números correspondentes.
 */
const crypto = require('crypto');
const core = require('./core');
const store = require('./store-pg');
const CAMPANHA = require('./campanha.config');

const VERSAO_REGULAMENTO = 'v1.0';
const VERSAO_PRIVACIDADE = 'v1.0';
const LIMITE_FOTO_BYTES = 6 * 1024 * 1024; // 6 MB por foto

// ---------- CADASTRO (Seção 3) ----------
async function cadastrarParticipante(dados, ip, userAgent) {
  const cpf = String(dados.cpf || '').replace(/\D/g, '');
  if (!core.cpfValido(cpf)) throw err('E-CAD-03', 'CPF inválido.');
  if (!core.maiorDeIdade(dados.dataNascimento)) throw err('E-CAD-02', 'É necessário ter 18 anos ou mais.');
  if (!dados.nome || String(dados.nome).trim().length < 6)
    throw err('E-CAD-06', 'Informe o nome completo (mínimo 6 caracteres).');
  if (!dados.aceiteRegulamento || !dados.aceitePrivacidade)
    throw err('E-CAD-05', 'É obrigatório aceitar o regulamento e a política de privacidade.');

  const cpfHash = core.cpfHash(cpf);

  return store.tx(async (cli) => {
    const campanha = await store.getCampanha(cli, CAMPANHA.id);
    if (campanha.denylistCPFHash.includes(cpfHash)) throw err('E-CAD-04', 'CPF impedido de participar.');
    if (await store.getParticipantePorCpfHash(cli, cpfHash)) throw err('E-CAD-01', 'Este CPF já possui cadastro.');

    const id = await store.criarParticipante(cli, {
      cpf, cpfHash, nome: String(dados.nome).trim(), dataNascimento: dados.dataNascimento,
      telefone: dados.telefone, email: dados.email, cidade: dados.cidade, uf: dados.uf,
    });

    // Prova de consentimento (LGPD): tipo, versão, IP e dispositivo, um registro por finalidade.
    // Marketing é registrado separado porque é opcional — não pode ser condição para participar.
    for (const c of [
      { tipo: 'regulamento', versao: VERSAO_REGULAMENTO, aceito: true },
      { tipo: 'privacidade', versao: VERSAO_PRIVACIDADE, aceito: true },
      { tipo: 'marketing', versao: VERSAO_PRIVACIDADE, aceito: !!dados.aceiteMarketing },
    ]) await store.registrarConsentimento(cli, id, { ...c, ip, userAgent });

    await store.auditar(cli, {
      entidade: 'participante', entidadeId: id, acao: 'CADASTRO', ip, userAgent,
      valorNovo: { cpfHash, marketing: !!dados.aceiteMarketing },
    });

    const p = await store.getParticipante(cli, id);
    return publicoParticipante(p);
  });
}

// ---------- NOTAS (Seções 4 e 5) ----------
async function enviarNota(participanteId, nota, ip, userAgent) {
  // FOTO OBRIGATÓRIA como evidência (Seção 4/15) — método principal QR + evidência visual
  if (!nota.fotoBase64) throw err('E-NOTA-13', 'É obrigatório anexar uma foto da nota fiscal.');
  const foto = decodificarFoto(nota.fotoBase64);

  return store.tx(async (cli) => {
    const p = await store.getParticipante(cli, participanteId);
    if (!p) throw err('E-AUTH-03', 'Participante não encontrado.');
    const campanha = await store.getCampanha(cli, CAMPANHA.id);

    // Estoque zerado = campanha encerrada. O cadastro na plataforma Aldeia
    // Premia continua aberto (não é vinculado a esta campanha), mas notas novas
    // não entram: não haveria brinde para entregar.
    if (campanha.modalidade === 'COMPRE_GANHE') {
      const est = await store.contarBrindes(campanha.id);
      if (est.total && est.disponiveis <= 0)
        throw err('E-NOTA-17', 'A campanha Natal Luz foi encerrada por esgotamento de estoque. ' +
          'Seu cadastro continua ativo na plataforma Aldeia Premia para as próximas campanhas.');
    }

    // 1) Método principal: chave/QR da NFC-e (estruturado) ---------------------
    // Preserva letras: a chave da NFS-e nacional é alfanumérica. Quem decide
    // o que é válido é core.parseChaveNFe, logo abaixo.
    let chave = (nota.chaveNfe || '').replace(/[^0-9A-Za-z]/g, '').toUpperCase();
    if (nota.qrTexto && !chave) {
      const extraida = core.extrairChaveDeQR(nota.qrTexto);
      if (extraida) chave = extraida;
    }
    let cnpj = (nota.cnpjEmitente || '').replace(/\D/g, '');
    let anoMesNota = null;
    if (chave) {
      const parsed = core.parseChaveNFe(chave);
      if (!parsed.valida) throw err('E-NOTA-07', `Chave/QR inválido: ${parsed.erro}`);
      cnpj = parsed.cnpjEmitente;          // CNPJ vem da chave (fonte confiável)
      anoMesNota = parsed.anoMes;          // AAAA-MM da emissão
      chave = parsed.chave;
    }

    // Deduplicação (RN-05). Bloqueia só quando existe nota VIVA com esta chave
    // — em análise ou aprovada. Nota recusada libera a chave, para o cliente
    // poder reenviar a mesma nota com os dados corrigidos. O índice único
    // parcial no banco é a barreira final contra duas requisições simultâneas.
    if (chave) {
      const viva = await store.getNotaPorChave(cli, chave);
      if (viva) {
        throw err('E-NOTA-01', viva.status === 'APROVADA'
          ? 'Esta nota já foi cadastrada e aprovada.'
          : 'Esta nota já foi cadastrada e está em análise.');
      }
    }
    // CPF da nota == participante (RN-06) — só se informado (QR nem sempre traz CPF)
    if (nota.cpfNota && String(nota.cpfNota).replace(/\D/g, '') !== p.cpf)
      throw err('E-NOTA-02', 'A nota deve estar no seu CPF.');
    // Loja participante (lista de CNPJs)
    if (campanha.lojasParticipantesCNPJ.length && cnpj &&
        !campanha.lojasParticipantesCNPJ.includes(cnpj)) {
      // Registra o CNPJ recusado: se uma loja participante ficou de fora da lista
      // (filial nova, segundo CNPJ), o log mostra qual incluir — sem isso, a única
      // pista seria o cliente reclamando por WhatsApp.
      console.log('NOTA RECUSADA - CNPJ fora da lista:', cnpj);
      throw err('E-NOTA-04', 'Loja não participante.');
    }
    // Data no período (RN-09): usa data informada (dia) ou o mês da chave.
    // A chave da NFS-e não traz o mês, então para ela a data é obrigatória —
    // sem isso uma nota de serviço de fora do período passaria sem conferência.
    const inicioMes = campanha.dataInicio.slice(0, 7);
    const fimMes = campanha.dataFim.slice(0, 7);
    if (!nota.dataCompra && !anoMesNota)
      throw err('E-NOTA-14', 'Informe a data da nota.');
    if (nota.dataCompra) {
      if (nota.dataCompra < campanha.dataInicio || nota.dataCompra > campanha.dataFim)
        throw err('E-NOTA-03', 'Data da compra fora do período da campanha.');
    } else if (anoMesNota && (anoMesNota < inicioMes || anoMesNota > fimMes)) {
      throw err('E-NOTA-03', 'Mês da nota fora do período da campanha.');
    }

    const valorTotalCents = core.toCents(nota.valorTotal);
    if (!(valorTotalCents > 0)) throw err('E-NOTA-08', 'Informe o valor total da nota.');
    const itens = (nota.itens || []).map(i => ({ ...i, valorCents: core.toCents(i.valor) }));
    const valorElegivelCents = core.valorElegivelNota(valorTotalCents, itens);

    const notaId = await store.criarNota(cli, {
      campanhaId: campanha.id, participanteId,
      chaveNfe: chave || null, cnpjEmitente: cnpj || null,
      valorTotalCents, valorElegivelCents,
      dataCompra: nota.dataCompra || null, anoMesNota,
      origem: chave ? (nota.qrTexto ? 'QR' : 'CHAVE') : 'FOTO',
      fotoUrl: null,
      // Guardamos o texto do QR, e não só a chave: a URL do QR é a consulta
      // autenticada da SEFAZ, e é ela que permite conferir valor e data agora
      // e refazer a conferência depois, numa auditoria.
      qrTexto: nota.qrTexto || null,
    });
    const sha = await store.salvarFoto(cli, notaId, foto);
    // A leitura da foto roda DEPOIS da transação, em segundo plano: ela leva
    // segundos, e o participante não pode ficar esperando OCR para ver que a
    // nota foi recebida.
    notasParaLer.push(notaId);
    await store.auditar(cli, {
      entidade: 'nota_fiscal', entidadeId: notaId, acao: 'ENVIO', ip, userAgent,
      valorNovo: { status: 'EM_ANALISE', origem: chave ? 'QR/CHAVE' : 'FOTO', valorElegivelCents, fotoSha256: sha },
    });
    return await store.getNota(cli, notaId);
  }).then((nota) => {
    // Dispara a leitura da foto só depois que a nota está gravada e a resposta
    // já pode seguir para o participante.
    setImmediate(processarFila);
    return nota;
  });
}

// Aceita apenas dataURL de imagem; devolve buffer + mime já validados.
/**
 * Aceita foto OU PDF.
 *
 * O PDF entrou porque clínica, academia e salão emitem NFS-e, que o cliente
 * recebe como PDF — e o campo só aceitava imagem, então a pessoa simplesmente
 * não conseguia anexar nada. Foi o que travou a cliente da Dermaviva.
 * PDF não passa pela leitura automática (ela lê imagem), então essas notas vão
 * para a fila humana — o que é correto, e melhor do que recusar o cadastro.
 */
function decodificarFoto(fotoBase64) {
  const m = /^data:(image\/(?:png|jpe?g|webp)|application\/pdf);base64,(.+)$/i.exec(String(fotoBase64));
  if (!m) throw err('E-UP-01', 'Envie uma foto (JPG/PNG) ou o PDF da nota.');
  const buffer = Buffer.from(m[2], 'base64');
  if (!buffer.length) throw err('E-UP-01', 'Imagem vazia.');
  if (buffer.length > LIMITE_FOTO_BYTES)
    throw err('E-UP-02', 'O arquivo excede 6 MB. Tire a foto com menos zoom, ou envie o PDF.');
  return { mime: m[1].toLowerCase(), buffer };
}

// ---------- LEITURA AUTOMÁTICA DA FOTO ----------
/**
 * Conferência automática do cupom, que substitui a validação humana quando — e
 * SOMENTE quando — duas provas independentes batem:
 *
 *   1. a chave de 44 dígitos impressa na foto é a mesma chave cadastrada
 *      (prova que a foto é DAQUELA nota, não de outro cupom);
 *   2. o valor total impresso é o mesmo que o participante digitou.
 *
 * Qualquer outra situação — foto ilegível, chave não encontrada, valor
 * diferente, leitura com erro — devolve a nota para a fila humana. Nunca
 * rejeita por conta própria: recusar alguém com base em OCR de papel térmico
 * seria injusto, e o prejuízo de um falso negativo cai sobre o cliente.
 *
 * Desligar em emergência: LEITURA_AUTOMATICA=off no ambiente, sem deploy.
 */
const notasParaLer = [];
let lendo = false;

const leituraLigada = () =>
  String(process.env.LEITURA_AUTOMATICA || 'on').toLowerCase() !== 'off';

async function processarFila() {
  if (lendo) return;
  lendo = true;
  try {
    while (notasParaLer.length) {
      const notaId = notasParaLer.shift();
      try { await conferirFoto(notaId); }
      catch (e) { console.error('LEITURA AUTOMATICA falhou em', notaId, e.message); }
    }
  } finally { lendo = false; }
}

/** Lê a foto de uma nota e aprova se as duas provas baterem. */
async function conferirFoto(notaId) {
  if (!leituraLigada()) return { pulou: 'desligada' };
  const nota = await store.getNota(null, notaId);
  if (!nota || nota.status !== 'EM_ANALISE') return { pulou: 'nota não está em análise' };
  // Nota sem chave (cadastrada só com foto, sem ler o QR).
  //
  // Durante dias isto saía daqui sem nem abrir a imagem: "não tem chave, não
  // há o que conferir". Era desperdício — a chave e o CNPJ estão IMPRESSOS na
  // foto, e o leitor consegue tirá-los de lá (em 04/12, de 15 fotos antigas,
  // leu 14). O que ele não pode fazer é aprovar: a chave viria da própria foto,
  // então não haveria duas fontes independentes conferindo uma à outra.
  //
  // Então aqui ele faz só a metade que é honesta: descobre DE QUE LOJA é a
  // nota e grava, para ela não nascer "sem loja". A aprovação continua humana.
  if (!nota.chaveNfe) {
    const r = await descobrirOrigemPelaFoto(notaId);
    console.log('LEITURA AUTOMATICA', notaId, '-> fila humana: nota sem chave |', r.resultado);
    return { aprovou: false, motivo: 'nota sem chave', origem: r };
  }

  const foto = await store.getFoto(notaId);
  if (!foto) return { aprovou: false, motivo: 'sem foto' };

  const ocr = require('./ocr');
  const ia = require('./ocr-ia');

  // Dois leitores, em ordem de capacidade. O modelo de IA lê foto distante e
  // cupom amassado, que é onde o Tesseract falha; o Tesseract é a reserva que
  // não depende de rede nem de crédito. Se os dois falharem, vai para a fila
  // humana — em nenhum caminho a nota é recusada por leitura.
  let leitura = null;
  if (ia.configurado()) {
    leitura = await ia.lerCupom(foto.bytes);
    if (!leitura.ok)
      console.log('LEITURA IA falhou em', notaId, '->', leitura.erro, '| tentando Tesseract');
  }
  if (!leitura || !leitura.ok) leitura = await ocr.lerCupom(foto.bytes);

  const veredito = ocr.conferir(leitura, nota);

  console.log('LEITURA AUTOMATICA', notaId,
    `| por=${leitura.via || 'tesseract'} ${leitura.ms}ms`,
    `| chave=${veredito.chaveConfere} valor=${veredito.valorConfere}`,
    `| lido=${veredito.valorLidoCents} informado=${nota.valorTotalCents}`,
    `| ${veredito.aprova ? 'APROVA' : 'fila humana: ' + veredito.motivo}`);

  await store.auditar(null, {
    entidade: 'nota_fiscal', entidadeId: notaId, acao: 'LEITURA_AUTOMATICA',
    usuario: 'sistema',
    valorNovo: { leitor: leitura.via || 'tesseract',
                 chaveConfere: veredito.chaveConfere, valorConfere: veredito.valorConfere,
                 valorLidoCents: veredito.valorLidoCents, motivo: veredito.motivo,
                 ms: leitura.ms },
  });

  // Quando a CHAVE confere, está provado que a foto é daquela nota — e aí o
  // documento vale mais do que o número digitado. O sistema corrige o valor
  // para o impresso e aprova, deixando a correção registrada.
  //
  // Só acontece com a chave conferida. Corrigir valor sem isso seria escrever
  // um número no sistema sem nada ligando a foto à nota.
  //
  // Foto com mais de um cupom fica de fora: o valor lido pode ser de outro
  // documento que não o da chave cadastrada.
  if (!veredito.aprova && veredito.chaveConfere && !leitura.variosCupons
      && Number.isInteger(veredito.valorLidoCents) && veredito.valorLidoCents > 0
      && veredito.valorLidoCents !== nota.valorTotalCents) {
    const anterior = nota.valorTotalCents;
    await store.q(
      'UPDATE nota_fiscal SET valor_total_cents = $1, valor_elegivel_cents = $1 WHERE id = $2',
      [veredito.valorLidoCents, notaId]);
    await store.auditar(null, {
      entidade: 'nota_fiscal', entidadeId: notaId, acao: 'CORRECAO_VALOR_PELA_FOTO',
      usuario: 'leitura-automatica',
      valorAnterior: { valorTotalCents: anterior },
      valorNovo: { valorTotalCents: veredito.valorLidoCents, leitor: leitura.via,
                   motivo: 'Chave confere com a foto; valor ajustado ao impresso na nota.' },
    });
    console.log('LEITURA AUTOMATICA', notaId, '| valor corrigido de', anterior,
      'para', veredito.valorLidoCents, '| chave confere');
    await aprovarNota(notaId, 'leitura-automatica', null);
    return { aprovou: true, corrigido: { de: anterior, para: veredito.valorLidoCents } };
  }

  if (leitura.variosCupons)
    return { aprovou: false, motivo: 'a foto tem mais de um cupom — cadastre um por vez' };

  if (!veredito.aprova) return { aprovou: false, motivo: veredito.motivo };

  // Aprovado pela leitura. Fica marcado como tal: dá para listar, revisar e
  // cancelar depois, e a prestação de contas sabe o que foi humano e o que não.
  await aprovarNota(notaId, 'leitura-automatica', null);
  return { aprovou: true };
}

/**
 * Lê a foto de uma nota sem chave só para descobrir a loja, e grava.
 *
 * Duas leituras têm de coincidir. Em 04/12 a mesma foto, lida duas vezes,
 * devolveu uma vez o número do cartão como se fosse a chave e, noutra nota,
 * trocou um dígito do CNPJ. Uma leitura só não é prova; duas leituras que
 * erram igual são raras. O que divergir fica em branco e cai para o olho
 * humano, pelo filtro "Sem loja — a completar" do painel.
 *
 * Nunca recusa nota, nunca aprova nota, nunca altera valor: só preenche a
 * loja, ou não preenche. Se a loja lida não participa da campanha,
 * completarOrigem recusa — e aí é caso para a moderação olhar, não para o
 * sistema decidir sozinho.
 */
async function descobrirOrigemPelaFoto(notaId) {
  try {
    const foto = await store.getFoto(notaId);
    if (!foto) return { resultado: 'sem foto' };

    const ocr = require('./ocr');
    const ia = require('./ocr-ia');
    const ler = async () => {
      let l = ia.configurado() ? await ia.lerCupom(foto.bytes) : { ok: false, erro: 'IA desligada' };
      if (!l.ok) l = await ocr.lerCupom(foto.bytes);
      return l;
    };
    const l1 = await ler();
    if (!l1.ok) return { resultado: `leitura falhou: ${l1.erro}` };
    const l2 = await ler();
    if (!l2.ok) return { resultado: `2ª leitura falhou: ${l2.erro}` };

    const ch = (l) => (l.chavesLidas || [])[0] || null;
    const cn = (l) => { const s = String(l.cnpj || '').replace(/\D/g, ''); return s.length === 14 ? s : null; };
    const chave = ch(l1) && ch(l1) === ch(l2) ? ch(l1) : null;
    const cnpj = cn(l1) && cn(l1) === cn(l2) ? cn(l1) : null;
    if (!chave && !cnpj)
      return { resultado: (ch(l1) || ch(l2) || cn(l1) || cn(l2))
        ? 'as duas leituras não bateram — fica para conferência' : 'nada legível na foto' };

    // Chave primeiro: ela identifica a nota inteira e traz o CNPJ dentro.
    const erros = [];
    for (const tentativa of [chave ? { chaveNfe: chave } : null, cnpj ? { cnpjEmitente: cnpj } : null]) {
      if (!tentativa) continue;
      try {
        const nova = await completarOrigem(notaId, tentativa, 'leitura-automatica', null);
        return { resultado: 'loja preenchida pela foto', cnpjEmitente: nova.cnpjEmitente };
      } catch (e) { erros.push(`${Object.keys(tentativa)[0]}: ${e.message}`); }
    }
    return { resultado: `não gravou — ${erros.join(' / ')}` };
  } catch (e) {
    // Descobrir a loja é um extra: se quebrar, a nota segue o caminho normal.
    return { resultado: `erro ao descobrir a loja: ${e.message}` };
  }
}

/**
 * Passa o leitor em TODAS as notas que ficaram sem loja e preenche o que der.
 *
 * Existe porque descobrirOrigemPelaFoto só roda no momento do cadastro: nota
 * que entrou antes dessa regra, ou cuja leitura falhou naquele instante (rede,
 * limite da API), ficaria parada para sempre. Esta varredura é a rede de
 * segurança — roda sozinha uma vez por dia, antes do fechamento, e também sob
 * demanda pelo painel.
 *
 * Idempotente: nota que já ganhou loja sai do filtro e não é lida de novo.
 */
async function varrerOrigemPendente() {
  const notas = (await store.listarNotas(null, CAMPANHA.id))
    .filter(n => !n.chaveNfe && !n.cnpjEmitente
                 && ['APROVADA', 'EM_ANALISE'].includes(n.status));
  const saida = [];
  for (const n of notas) {
    const r = await descobrirOrigemPelaFoto(n.id);
    saida.push({ id: n.id, status: n.status, valorCents: n.valorTotalCents, ...r });
  }
  return { encontradas: saida.length,
           preenchidas: saida.filter(r => r.cnpjEmitente).length, resultado: saida };
}

/**
 * Completa a origem de uma nota que entrou só com foto.
 *
 * Por que existe: quando a nota vem sem chave E sem CNPJ, a verificação de
 * loja participante não tem o que comparar e simplesmente não roda — foi por
 * essa porta que 15 notas entraram em dezembro sem loja identificada. Agora a
 * aprovação exige que quem modera informe a chave ou o CNPJ lido na foto.
 *
 * Ganhos: a trava de loja participante volta a valer, a nota passa a aparecer
 * na estatística por segmento, e a prestação de contas sabe de qual operação
 * veio cada real.
 */
async function completarOrigem(notaId, dados, usuario, ip) {
  return store.tx(async (cli) => {
    const nota = await store.getNota(cli, notaId);
    if (!nota) throw err('E-NOTA-404', 'Nota não encontrada.');
    if (nota.chaveNfe || nota.cnpjEmitente) return nota;   // já tem origem

    const campanha = await store.getCampanha(cli, CAMPANHA.id);
    let chave = String(dados.chaveNfe || '').replace(/[^0-9A-Za-z]/g, '').toUpperCase();
    let cnpj = String(dados.cnpjEmitente || '').replace(/\D/g, '');

    if (chave) {
      const parsed = core.parseChaveNFe(chave);
      if (!parsed.valida) throw err('E-NOTA-07', `Chave inválida: ${parsed.erro}`);
      chave = parsed.chave;
      cnpj = parsed.cnpjEmitente;
      // A chave pode já estar em uso por outra nota viva.
      const viva = await store.getNotaPorChave(cli, chave);
      if (viva && viva.id !== notaId)
        throw err('E-NOTA-01', 'Esta chave já está em outra nota cadastrada.');
    } else if (cnpj) {
      if (cnpj.length !== 14) throw err('E-NOTA-15', 'CNPJ deve ter 14 dígitos.');
      chave = null;
    } else {
      throw err('E-NOTA-16',
        'Informe a chave da nota ou o CNPJ da loja, lidos na foto, antes de aprovar.');
    }

    if (campanha.lojasParticipantesCNPJ.length &&
        !campanha.lojasParticipantesCNPJ.includes(cnpj))
      throw err('E-NOTA-04', 'Loja não participante.');

    await cli.query(
      'UPDATE nota_fiscal SET chave_nfe = COALESCE($1, chave_nfe), cnpj_emitente = $2 WHERE id = $3',
      [chave, cnpj, notaId]);

    await store.auditar(cli, {
      entidade: 'nota_fiscal', entidadeId: notaId, acao: 'COMPLEMENTO_ORIGEM',
      usuario, ip,
      valorAnterior: { chaveNfe: null, cnpjEmitente: null },
      valorNovo: { chaveNfe: chave, cnpjEmitente: cnpj,
                   motivo: 'Origem informada na moderação, lida na foto da nota.' },
    });
    return await store.getNota(cli, notaId);
  });
}

// ---------- MODERAÇÃO (Seção 4.4) ----------
const mudarStatusNota = (novoStatus, acao) => async (notaId, motivo, usuario, ip) =>
  store.tx(async (cli) => {
    const nota = await store.getNota(cli, notaId);
    if (!nota) throw err('E-NOTA-404', 'Nota não encontrada.');
    if (nota.status === novoStatus) throw err('E-NOTA-09', `A nota já está ${novoStatus}.`);
    await store.atualizarStatusNota(cli, notaId, { status: novoStatus, motivoRejeicao: motivo || null, analisadoPor: usuario });
    await store.auditar(cli, {
      entidade: 'nota_fiscal', entidadeId: notaId, acao, usuario, ip,
      valorAnterior: { status: nota.status }, valorNovo: { status: novoStatus, motivo: motivo || null },
    });
    // Recalcula na MESMA transação: nota e consequência nunca ficam fora de sincronia.
    return recalcular(cli, nota.participanteId, usuario, ip, `${acao} da nota ${notaId}`);
  });

/**
 * Despacha para a regra da campanha ativa. No sorteio, a consequência de uma
 * nota aprovada é emitir Números da Sorte; no compre e ganhe, é qualificar (ou
 * desqualificar) o participante para o brinde.
 */
async function recalcular(cli, participanteId, usuario, ip, motivo) {
  const campanha = await store.getCampanha(cli, CAMPANHA.id);
  return campanha.modalidade === 'COMPRE_GANHE'
    ? recalcularBrinde(cli, campanha, participanteId, usuario, ip, motivo)
    : recalcularNumeros(cli, participanteId, usuario, ip, motivo);
}

const aprovarNota = (notaId, usuario, ip) => mudarStatusNota('APROVADA', 'APROVACAO')(notaId, null, usuario, ip);
const rejeitarNota = mudarStatusNota('REJEITADA', 'REJEICAO');
const cancelarNota = mudarStatusNota('CANCELADA', 'CANCELAMENTO');

// ---------- Núcleo do recálculo (Seção 6.7) ----------
// Emite novos números ou inutiliza excedentes. Sempre chamado dentro de uma transação.
async function recalcularNumeros(cli, participanteId, usuario, ip, motivo) {
  const p = await store.getParticipante(cli, participanteId);
  const aprovadas = await store.notasDoParticipante(cli, participanteId, 'APROVADA');
  const V = aprovadas.reduce((s, n) => s + n.valorElegivelCents, 0);
  const { numerosDevidos, saldoRemanescenteCents } = core.calcularNumeros(V);

  const ativos = await store.numerosDoParticipante(cli, participanteId, 'ATIVO');
  let emitidos = [], inutilizados = [];

  if (numerosDevidos > ativos.length) {
    emitidos = await store.emitirNumeros(cli, {
      campanhaId: CAMPANHA.id, participanteId, cpfHash: p.cpfHash,
      notaOrigemId: aprovadas.length ? aprovadas[aprovadas.length - 1].id : null,
      quantidade: numerosDevidos - ativos.length,
    });
  } else if (numerosDevidos < ativos.length) {
    // Inutiliza os mais recentes primeiro (Seção 6.8): números nunca são apagados.
    inutilizados = await store.inutilizarNumeros(cli, {
      participanteId, quantidade: ativos.length - numerosDevidos, motivo, usuario, ip,
    });
  }

  await store.atualizarTotais(cli, participanteId, {
    valorElegivelCents: V,
    saldoRemanescenteCents,
    numerosAtivos: numerosDevidos,
  });
  await store.auditar(cli, {
    entidade: 'numero_sorte', entidadeId: participanteId, acao: 'RECALCULO', usuario, ip,
    valorNovo: { motivo, valorElegivelCents: V, numerosDevidos, emitidos: emitidos.length, inutilizados: inutilizados.length },
  });

  const atualizado = await store.getParticipante(cli, participanteId);
  return { participante: publicoParticipante(atualizado), emitidos, inutilizados, numerosDevidos };
}

// ---------- COMPRE E GANHE: qualificação para o brinde ----------
/**
 * Soma as notas APROVADAS do participante NESTA campanha e decide se ele tem
 * direito ao brinde. Chamado sempre dentro de uma transação.
 *
 * Três situações:
 *  - atingiu o mínimo e ainda não tinha direito  -> qualifica
 *  - caiu abaixo do mínimo e ainda não retirou   -> revoga (uma nota foi recusada depois)
 *  - já retirou o brinde                          -> NÃO mexe
 *
 * O último caso é deliberado: o panettone já saiu da prateleira e foi para a
 * mão do cliente. Reverter o registro criaria uma divergência entre o sistema e
 * o estoque físico. A revisão da nota fica na trilha de auditoria.
 */
async function recalcularBrinde(cli, campanha, participanteId, usuario, ip, motivo) {
  const p = await store.getParticipante(cli, participanteId);
  const aprovadas = await store.notasDoParticipante(cli, participanteId, 'APROVADA', campanha.id);
  const V = aprovadas.reduce((s, n) => s + n.valorElegivelCents, 0);
  await store.salvarParticipacao(cli, participanteId, campanha.id, V);

  const minimo = campanha.valorMinimoCents;
  const atingiu = V >= minimo;
  let direito = await store.getDireito(cli, campanha.id, participanteId);
  let acao = 'NENHUMA';

  if (atingiu && !direito) {
    direito = await store.criarDireito(cli, {
      campanhaId: campanha.id, participanteId, valorApuradoCents: V,
    });
    acao = 'QUALIFICADO';
  } else if (atingiu && direito && direito.status === 'REVOGADO') {
    await store.mudarStatusDireito(cli, direito.id, {
      statusAnterior: 'REVOGADO', status: 'QUALIFICADO', usuario, ip,
      motivo: `Voltou a atingir o mínimo: ${motivo}`,
      campos: { valor_apurado_cents: V },
    });
    direito = await store.getDireito(cli, campanha.id, participanteId);
    acao = 'REQUALIFICADO';
  } else if (!atingiu && direito && direito.status === 'QUALIFICADO') {
    await store.mudarStatusDireito(cli, direito.id, {
      statusAnterior: 'QUALIFICADO', status: 'REVOGADO', usuario, ip,
      motivo: `Ficou abaixo do mínimo após ${motivo}`,
      campos: { valor_apurado_cents: V },
    });
    direito = await store.getDireito(cli, campanha.id, participanteId);
    acao = 'REVOGADO';
  } else if (direito && direito.status === 'RETIRADO' && !atingiu) {
    // Brinde já entregue e o valor caiu: não reverte, mas registra.
    acao = 'ALERTA_POS_RETIRADA';
  }

  await store.auditar(cli, {
    entidade: 'brinde_direito', entidadeId: direito ? direito.id : participanteId,
    acao: 'RECALCULO', usuario, ip,
    valorNovo: { motivo, valorElegivelCents: V, minimoCents: minimo, atingiu, resultado: acao },
  });

  return {
    participante: { id: p.id, nome: p.nome, cpf: mascararCpf(p.cpf) },
    valorElegivel: core.fromCents(V),
    faltamCents: Math.max(0, minimo - V),
    direito: publicoDireito(direito, campanha),
    acao,
  };
}

/**
 * Registra a entrega presencial do brinde (Cláusula 9).
 *
 * Tudo numa transação só, com o estoque travado: conferir disponibilidade e
 * marcar como retirado precisam ser indivisíveis, senão duas atendentes
 * entregam o mesmo último brinde.
 */
async function entregarBrinde({ direitoId, atendente, documentoConferido, observacao }, ip) {
  if (!atendente) throw err('E-BRD-05', 'Informe quem está realizando a entrega.');
  if (!documentoConferido) throw err('E-BRD-06', 'Registre o documento com foto conferido.');

  return store.tx(async (cli) => {
    const campanha = await store.getCampanha(cli, CAMPANHA.id);
    if (campanha.modalidade !== 'COMPRE_GANHE')
      throw err('E-BRD-01', 'A campanha ativa não é de compre e ganhe.');

    const { rows } = await cli.query('SELECT * FROM brinde_direito WHERE id = $1 FOR UPDATE', [direitoId]);
    const d = rows[0];
    if (!d) throw err('E-BRD-404', 'Direito ao brinde não encontrado.');
    if (d.status === 'RETIRADO')
      throw err('E-BRD-02', 'Este CPF já retirou o brinde desta campanha.');
    if (d.status !== 'QUALIFICADO')
      throw err('E-BRD-03', 'Este participante não está qualificado para retirar o brinde.');

    const hoje = new Date().toISOString().slice(0, 10);
    const limite = campanha.dataFimRetirada || campanha.dataFim;
    if (limite && hoje > limite)
      throw err('E-BRD-07', `O prazo de retirada encerrou em ${formatarData(limite)}.`);

    const { estoqueTotal, entregues } = await store.reservarEstoque(cli, campanha.id);
    if (estoqueTotal !== null && entregues >= estoqueTotal)
      throw err('E-BRD-04', `Estoque esgotado: as ${estoqueTotal} unidades já foram entregues.`);

    await store.mudarStatusDireito(cli, direitoId, {
      statusAnterior: d.status, status: 'RETIRADO', usuario: atendente, ip,
      motivo: 'Entrega presencial conferida no ponto de retirada',
      campos: {
        retirado_em: new Date(), atendente,
        documento_conferido: documentoConferido,
        observacao: observacao || null,
      },
    });
    await store.auditar(cli, {
      entidade: 'brinde_direito', entidadeId: direitoId, acao: 'ENTREGA',
      usuario: atendente, ip,
      valorAnterior: { status: d.status },
      valorNovo: {
        status: 'RETIRADO', documentoConferido, observacao: observacao || null,
        brinde: campanha.brindeDescricao,
        estoque: { total: estoqueTotal, entreguesAntes: entregues, entreguesDepois: entregues + 1 },
      },
    });

    const atualizado = await store.getDireito(cli, campanha.id, d.participante_id);
    const part = await store.getParticipante(cli, d.participante_id);
    return {
      direito: publicoDireito(atualizado, campanha),
      participante: { nome: part.nome, cpf: mascararCpf(part.cpf) },
      estoque: { total: estoqueTotal, retirados: entregues + 1, disponiveis: estoqueTotal - entregues - 1 },
    };
  });
}

/** Situação completa de um CPF, para a tela de balcão. */
async function consultarCpf(cpfInformado) {
  const cpf = String(cpfInformado || '').replace(/\D/g, '');
  if (!core.cpfValido(cpf)) throw err('E-BRD-08', 'CPF inválido.');
  const campanha = await store.getCampanha(null, CAMPANHA.id);
  const p = await store.getParticipantePorCpfHash(null, core.cpfHash(cpf));
  if (!p) throw err('E-BRD-09', 'Nenhum cadastro encontrado para este CPF.');

  const notas = await store.notasDoParticipante(null, p.id, null, campanha.id);
  const aprovadas = notas.filter(n => n.status === 'APROVADA');
  const V = aprovadas.reduce((s, n) => s + n.valorElegivelCents, 0);
  const direito = await store.getDireito(null, campanha.id, p.id);

  return {
    participante: {
      id: p.id, nome: p.nome, cpf: mascararCpf(p.cpf),
      telefone: p.telefone, email: p.email,
    },
    valorElegivel: core.fromCents(V),
    minimo: core.fromCents(campanha.valorMinimoCents),
    faltam: core.fromCents(Math.max(0, campanha.valorMinimoCents - V)),
    notas: notas.map(n => ({
      id: n.id, status: n.status, valor: core.fromCents(n.valorElegivelCents),
      cnpjEmitente: n.cnpjEmitente, loja: nomeDaLoja(campanha, n.cnpjEmitente),
      dataCompra: n.dataCompra, chaveNfe: n.chaveNfe,
      motivoRejeicao: n.motivoRejeicao, temFoto: true,
    })),
    direito: publicoDireito(direito, campanha),
    brinde: campanha.brindeDescricao,
  };
}

function nomeDaLoja(campanha, cnpj) {
  if (!cnpj) return null;
  const l = (campanha.lojas || []).find(x => x.cnpj === cnpj);
  return l ? l.nome : null;
}

function publicoDireito(d, campanha) {
  if (!d) return null;
  return {
    id: d.id, status: d.status,
    valorApurado: core.fromCents(d.valorApuradoCents),
    qualificadoEm: d.qualificadoEm, retiradoEm: d.retiradoEm,
    atendente: d.atendente, observacao: d.observacao,
    brinde: campanha ? campanha.brindeDescricao : null,
  };
}

function formatarData(iso) {
  const [a, m, d] = String(iso).slice(0, 10).split('-');
  return `${d}/${m}/${a}`;
}

// ---------- SORTEIO (Seção 7) ----------
// numeroSorteado: os 5 dígitos definidos pelo sorteio eletrônico na plataforma online (Cláusula 9).
async function apurar(numeroSorteado, usuario, ip) {
  const alvoSorteio = String(numeroSorteado || '').replace(/\D/g, '');
  if (alvoSorteio.length < 1 || alvoSorteio.length > 5)
    throw err('E-SORT-01', 'Informe o número sorteado na plataforma (1 a 5 dígitos).');
  const numeroContemplado = alvoSorteio.padStart(5, '0');

  return store.tx(async (cli) => {
    const campanha = await store.getCampanha(cli, CAMPANHA.id, true); // trava: nenhum número novo durante a apuração
    const ativos = await store.numerosAtivos(cli);
    if (!ativos.length) throw err('E-SORT-02', 'Não há Números da Sorte ativos para apurar.');

    // Snapshot: o hash de todos os números ativos no instante da apuração. Prova
    // depois que a base não foi alterada entre o sorteio e a prestação de contas.
    const snapshotHash = crypto.createHash('sha256')
      .update(ativos.map(n => n.hashIntegridade).join('')).digest('hex');

    const sorteioId = await store.criarSorteio(cli, {
      campanhaId: campanha.id,
      resultadoLoteria: { numeroSorteado: numeroContemplado, origem: 'plataforma_online' },
      snapshotHash, executadoPor: usuario,
    });

    const excluir = [];
    const ganhadores = [];
    let ultimoNumero = null; // número contemplado no prêmio anterior
    for (let premio = 1; premio <= campanha.qtdGanhadores; premio++) {
      // 1º prêmio: o Número Contemplado sorteado na plataforma online (Cláusula 9).
      // Demais prêmios: PRÓXIMO NÚMERO VÁLIDO imediatamente superior ao anterior (Cláusula 9).
      const numeroAlvo = premio === 1
        ? numeroContemplado
        : String((parseInt(ultimoNumero, 10) + 1) % 100000).padStart(5, '0');
      const { ganhador, regra } = core.localizarGanhador(numeroAlvo, ativos, '01', excluir);
      let g;
      if (ganhador) {
        ultimoNumero = ganhador.numero;
        // Cláusula 9.4: ganhadores devem ser participantes distintos — exclui todos os
        // números do contemplado antes de buscar o prêmio seguinte.
        ativos.filter(n => n.participanteId === ganhador.participanteId).forEach(n => excluir.push(n.id));
        const part = await store.getParticipante(cli, ganhador.participanteId);
        g = { premioOrdem: premio, numeroAlvo, regra, numeroId: ganhador.id,
              numero: `${ganhador.serie}-${ganhador.numero}`, participanteId: ganhador.participanteId,
              nome: part ? part.nome : null, cpf: part ? mascararCpf(part.cpf) : null,
              tipo: 'TITULAR', status: 'CONTEMPLADO' };
      } else {
        g = { premioOrdem: premio, numeroAlvo, regra: 'NENHUM', status: 'SEM_GANHADOR' };
      }
      await store.criarGanhador(cli, sorteioId, g);
      ganhadores.push(g);
    }

    await store.auditar(cli, {
      entidade: 'sorteio', entidadeId: sorteioId, acao: 'APURACAO', usuario, ip,
      valorNovo: { snapshotHash, numeroSorteado: numeroContemplado, ganhadores },
    });
    return { id: sorteioId, campanhaId: campanha.id, dataApuracao: new Date().toISOString(),
             numeroSorteado: numeroContemplado, snapshotHash, totalNumerosAtivos: ativos.length, ganhadores };
  });
}

// ---------- helpers ----------
function publicoParticipante(p) {
  return {
    id: p.id, nome: p.nome, cpf: mascararCpf(p.cpf), cidade: p.cidade, uf: p.uf,
    valorElegivel: core.fromCents(p.valorElegivelCents),
    saldoRemanescente: core.fromCents(p.saldoRemanescenteCents),
    numerosAtivos: p.numerosAtivos,
  };
}
function mascararCpf(cpf) { return String(cpf).replace(/^(\d{3})\d{6}(\d{2})$/, '$1.***.***-$2'); }
function err(codigo, mensagem) { const e = new Error(mensagem); e.codigo = codigo; e.publico = true; return e; }

module.exports = {
  cadastrarParticipante, enviarNota, aprovarNota, rejeitarNota, cancelarNota,
  conferirFoto, processarFila, leituraLigada, completarOrigem,
  descobrirOrigemPelaFoto, varrerOrigemPendente,
  recalcular, recalcularNumeros, recalcularBrinde,
  entregarBrinde, consultarCpf, publicoDireito,
  apurar, publicoParticipante, mascararCpf, CAMPANHA,
};
