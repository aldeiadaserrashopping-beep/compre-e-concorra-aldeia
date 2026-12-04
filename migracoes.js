'use strict';
/**
 * Correções pontuais aplicadas no boot. Todas IDEMPOTENTES: rodam uma vez,
 * fazem efeito, e nas subidas seguintes viram no-op. Não podem derrubar o boot:
 * erro aqui é logado e o sistema sobe.
 *
 * Histórico (campanha CAMP-ALDEIA-2026, encerrada — correções já aplicadas em
 * produção e removidas daqui para não rodar contra a campanha errada):
 *  - inclusão dos CNPJs da Óticas Diniz e do Boticário durante a campanha;
 *  - correção do valor da nota digitada como R$ 1,28 em vez de R$ 1.278,00.
 * Ambas permanecem registradas na trilha de auditoria.
 */

module.exports = async function migracoes(store) {
  // ---- 1) Atendente do balcão de retirada (Natal 2026) ----
  //
  // Criado só se BALCAO_SENHA estiver definida: sem a variável, nenhum usuário
  // de balcão existe, e a ausência é mais segura que uma senha padrão. A senha
  // é digitada pela equipe no painel do Render — nunca fica no código.
  if (process.env.BALCAO_SENHA) {
    const email = process.env.BALCAO_EMAIL || 'retirada@shoppingaldeiadaserra.com.br';
    const { rows } = await store.q('SELECT id FROM usuario WHERE lower(email) = lower($1)', [email]);
    if (!rows.length) {
      await store.q(
        `INSERT INTO usuario (id,nome,email,senha_hash,perfil,ativo) VALUES ($1,$2,$3,$4,'BALCAO',TRUE)`,
        ['U-BALCAO', 'Balcão de Retirada', email, store.hashSenha(process.env.BALCAO_SENHA)]);
      console.log('MIGRACAO: usuário do balcão criado —', email);
    }
  }

  // ---- 2) Prazo de retirada conforme o regulamento aprovado em 05/11 ----
  //
  // A campanha foi criada com retirada até 05/01/2027, que era a sugestão em
  // revisão. O regulamento aprovado manteve o encerramento em 31/12/2026
  // (Cláusulas 2 e 9). Parâmetro de campanha não muda por deploy — por isso a
  // correção vem por aqui, com registro na trilha de auditoria.
  const { rows: cam } = await store.q(
    `SELECT data_fim_retirada, versao_regulamento FROM campanha WHERE id = 'CAMP-NATAL-2026'`);
  if (cam.length && String(cam[0].data_fim_retirada) !== '2026-12-31') {
    const anterior = String(cam[0].data_fim_retirada);
    await store.q(
      `UPDATE campanha SET data_fim_retirada = '2026-12-31', versao_regulamento = 'natal-aprovado-05.11'
       WHERE id = 'CAMP-NATAL-2026'`);
    await store.auditar(null, {
      entidade: 'campanha', entidadeId: 'CAMP-NATAL-2026', acao: 'CORRECAO_PRAZO_RETIRADA',
      usuario: 'marketing@shoppingaldeiadaserra.com.br (regulamento aprovado em 05/11)',
      valorAnterior: { dataFimRetirada: anterior, versaoRegulamento: cam[0].versao_regulamento },
      valorNovo: {
        dataFimRetirada: '2026-12-31', versaoRegulamento: 'natal-aprovado-05.11',
        motivo: 'Regulamento aprovado mantém o encerramento da campanha e do resgate em 31/12/2026.',
      },
    });
    console.log(`MIGRACAO: prazo de retirada corrigido de ${anterior} para 2026-12-31`);
  }

  // ---- 3) Nota recusada libera a chave para reenvio (03/12/2026) ----
  //
  // O problema: chave_nfe tinha UNIQUE simples. Quando o cliente cadastrava a
  // nota errada e a moderação recusava, a chave ficava presa — e ao tentar
  // reenviar a MESMA nota corrigida, o banco barrava. Na prática a pessoa
  // ficava sem conseguir participar com uma nota legítima, e a equipe teve de
  // liberar panettones na mão.
  //
  // A correção troca o UNIQUE simples por um índice único PARCIAL: a chave só é
  // exclusiva entre notas vivas (em análise ou aprovada). Recusada e cancelada
  // saem da conta e liberam a chave.
  //
  // O que continua impossível é o que importa: duas notas VÁLIDAS com a mesma
  // chave. Inclusive ao reaprovar uma recusada antiga cuja chave já foi usada
  // de novo — o índice derruba a operação.
  const { rows: idx } = await store.q(
    `SELECT 1 FROM pg_indexes WHERE tablename = 'nota_fiscal' AND indexname = 'uq_chave_nfe_viva'`);
  if (!idx.length) {
    // 1. remove o UNIQUE antigo, qualquer que seja o nome que o Postgres deu
    const { rows: cons } = await store.q(
      `SELECT c.conname FROM pg_constraint c
         JOIN pg_class t ON t.oid = c.conrelid
         JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = ANY(c.conkey)
        WHERE t.relname = 'nota_fiscal' AND c.contype = 'u' AND a.attname = 'chave_nfe'`);
    for (const c of cons)
      await store.q(`ALTER TABLE nota_fiscal DROP CONSTRAINT "${c.conname}"`);

    // 2. cria o índice parcial. Se houver duplicata viva herdada, falha aqui e
    //    o erro aparece no log — melhor do que criar o índice sem a garantia.
    await store.q(
      `CREATE UNIQUE INDEX uq_chave_nfe_viva ON nota_fiscal (chave_nfe)
         WHERE chave_nfe IS NOT NULL AND status IN ('EM_ANALISE','APROVADA')`);

    await store.auditar(null, {
      entidade: 'nota_fiscal', entidadeId: 'ESQUEMA', acao: 'CORRECAO_UNICIDADE_CHAVE',
      usuario: 'sistema (correção de 03/12/2026)',
      valorAnterior: { regra: 'chave única entre TODAS as notas, inclusive recusadas' },
      valorNovo: {
        regra: 'chave única apenas entre notas em análise ou aprovadas',
        motivo: 'Nota recusada impedia o cliente de reenviar a mesma nota corrigida.',
        constraintsRemovidas: cons.map(c => c.conname),
      },
    });
    console.log('MIGRACAO: chave_nfe agora e unica so entre notas vivas —',
      `UNIQUE removido: ${cons.map(c => c.conname).join(', ') || 'nenhum'}`);
  }

  // ---- 4) Regularização das 3 entregas feitas na mão (03/12/2026) ----
  //
  // Consequência direta do defeito corrigido no item 3: três participantes
  // cadastraram a nota errada, foram recusados e NÃO conseguiram reenviar a
  // nota correta. A equipe entregou o panettone no balcão para não penalizar
  // quem tinha direito, mas a entrega ficou fora do sistema — o estoque
  // apontava 3 unidades a mais do que existia na prateleira.
  //
  // Aqui o registro é acertado com a realidade: a nota recusada é corrigida
  // pelo valor impresso no cupom (conferido na foto), aprovada, e o brinde
  // marcado como RETIRADO. NÃO é baixa administrativa: tem participante, tem
  // nota fiscal e tem direito — registrar como "divulgação" esconderia da
  // prestação de contas exatamente o que ela precisa mostrar.
  //
  // Os valores abaixo vieram dos cupons fiscais, conferidos um a um:
  //   Maíra        NFC-e Mahai        R$ 315,68  (valor já estava correto)
  //   Maria Clara  NFC-e Mahai        R$ 439,67  (cadastrou R$ 300,00)
  //   Daniel       NFC-e Aldeia Choc. R$ 168,40  (cadastrou R$ 1.658,40)
  const REGULARIZAR = [
    { nota: 'NF-63a0b2533fcc4635', cents: 31568, quem: 'Maíra da Penha Moraes Ferreguetti' },
    { nota: 'NF-5b948b4fcb83fe7f', cents: 43967, quem: 'Maria Clara Rocha Santos' },
    { nota: 'NF-d5790a9e7d7448a9', cents: 16840, quem: 'Daniel dos Santos Melo da silva' },
  ];
  const USUARIO = 'marketing@shoppingaldeiadaserra.com.br (regularizacao 03/12)';
  const svc = require('./service');
  const CAMP = require('./campanha.config');

  for (const r of REGULARIZAR) {
    const { rows: nf } = await store.q(
      'SELECT id, status, valor_total_cents, participante_id FROM nota_fiscal WHERE id = $1', [r.nota]);
    if (!nf.length) { console.log('MIGRACAO 4: nota nao encontrada, pulando —', r.nota); continue; }
    if (nf[0].status === 'APROVADA') continue;              // já regularizada
    if (nf[0].status !== 'REJEITADA') {
      console.log('MIGRACAO 4: nota nao esta recusada, pulando —', r.nota, nf[0].status);
      continue;
    }

    const anterior = nf[0].valor_total_cents;
    await store.q(
      `UPDATE nota_fiscal SET valor_total_cents = $1, valor_elegivel_cents = $1,
         status = 'APROVADA', motivo_rejeicao = NULL,
         analisado_por = $2, analisado_em = now() WHERE id = $3`,
      [r.cents, USUARIO, r.nota]);

    await store.auditar(null, {
      entidade: 'nota_fiscal', entidadeId: r.nota, acao: 'REGULARIZACAO',
      usuario: USUARIO,
      valorAnterior: { status: 'REJEITADA', valorTotalCents: anterior },
      valorNovo: {
        status: 'APROVADA', valorTotalCents: r.cents, participante: r.quem,
        motivo: 'Valor corrigido pelo cupom fiscal conferido. O participante nao conseguiu '
              + 'reenviar a nota por causa do defeito de unicidade da chave (item 3). '
              + 'O brinde ja havia sido entregue no balcao em 02/12.',
      },
    });

    // Recria o direito a partir das notas aprovadas e marca como retirado,
    // porque a entrega física já aconteceu.
    await store.tx(async (cli) => {
      const campanha = await store.getCampanha(cli, CAMP.id);
      await svc.recalcularBrinde(cli, campanha, nf[0].participante_id, USUARIO, null,
        'Regularizacao de entrega feita no balcao');
      const d = await store.getDireito(cli, campanha.id, nf[0].participante_id);
      if (d && d.status === 'QUALIFICADO') {
        await store.reservarEstoque(cli, campanha.id);
        await store.mudarStatusDireito(cli, d.id, {
          statusAnterior: d.status, status: 'RETIRADO', usuario: USUARIO, ip: null,
          motivo: 'Entrega realizada no balcao em 02/12, antes do registro no sistema',
          campos: { retirado_em: new Date(), atendente: USUARIO,
                    documento_conferido: 'Regularizacao administrativa — entrega ja realizada' },
        });
        console.log('MIGRACAO 4: regularizado —', r.quem);
      } else {
        console.log('MIGRACAO 4: nao qualificou apos a correcao —', r.quem, d && d.status);
      }
    });
  }

  // ---- 5) Foto com tres cupons cadastrada como uma nota so (04/12/2026) ----
  //
  // A participante fotografou tres cupons da Mahai lado a lado e cadastrou uma
  // nota so, com a chave do primeiro e o valor somado (R$ 375,00, enquanto a
  // soma real e R$ 376,86). O registro ficava contradizendo o documento: a
  // chave aponta para um cupom de R$ 140,69.
  //
  // Correcao: a nota existente passa a valer o cupom da sua propria chave, e os
  // outros dois entram como notas proprias, cada uma com a sua chave. As tres
  // chaves foram lidas da foto e conferidas pelo digito verificador.
  // Resultado para a cliente: R$ 376,86 — mais do que ela declarou.
  const BEATRIZ = 'NF-5e51679e2af72bd4';
  const { rows: bn } = await store.q(
    'SELECT id, participante_id, valor_total_cents, status, data_compra FROM nota_fiscal WHERE id = $1',
    [BEATRIZ]);
  if (bn.length && bn[0].valor_total_cents === 37500) {
    const participanteId = bn[0].participante_id;
    const data = bn[0].data_compra;
    const CNPJ = '34084985000526';
    const OUTROS = [
      { chave: '32261234084985000526650070000253471003896916', cents: 16038, cupom: '25347' },
      { chave: '32261234084985000526650070000253461003896811', cents: 7579,  cupom: '25348' },
    ];
    const USUARIO2 = 'marketing@shoppingaldeiadaserra.com.br (regularizacao 04/12)';

    await store.q(
      `UPDATE nota_fiscal SET valor_total_cents = 14069, valor_elegivel_cents = 14069,
         status = 'APROVADA', motivo_rejeicao = NULL, analisado_por = $1, analisado_em = now()
       WHERE id = $2`, [USUARIO2, BEATRIZ]);
    await store.auditar(null, {
      entidade: 'nota_fiscal', entidadeId: BEATRIZ, acao: 'REGULARIZACAO',
      usuario: USUARIO2,
      valorAnterior: { valorTotalCents: 37500, status: 'EM_ANALISE' },
      valorNovo: { valorTotalCents: 14069, status: 'APROVADA',
        motivo: 'A foto trazia tres cupons. Esta nota passa a valer o cupom da sua propria '
              + 'chave (25346, R$ 140,69); os outros dois foram cadastrados separadamente.' },
    });

    // A foto e a mesma para os tres: ela mostra os tres cupons.
    const foto = await store.getFoto(BEATRIZ);
    for (const o of OUTROS) {
      const { rows: ja } = await store.q('SELECT id FROM nota_fiscal WHERE chave_nfe = $1', [o.chave]);
      if (ja.length) continue;
      const novoId = await store.tx(async (cli) => {
        const id = await store.criarNota(cli, {
          campanhaId: CAMP.id, participanteId,
          chaveNfe: o.chave, cnpjEmitente: CNPJ,
          valorTotalCents: o.cents, valorElegivelCents: o.cents,
          dataCompra: data, anoMesNota: '2026-12', origem: 'CHAVE', fotoUrl: null, qrTexto: null,
        });
        if (foto) await store.salvarFoto(cli, id, { mime: foto.mime, buffer: foto.bytes });
        await cli.query(
          `UPDATE nota_fiscal SET status = 'APROVADA', analisado_por = $1, analisado_em = now()
           WHERE id = $2`, [USUARIO2, id]);
        await store.auditar(cli, {
          entidade: 'nota_fiscal', entidadeId: id, acao: 'REGULARIZACAO', usuario: USUARIO2,
          valorNovo: { chaveNfe: o.chave, valorTotalCents: o.cents, cupom: o.cupom,
            motivo: 'Cupom que estava na mesma foto da nota ' + BEATRIZ + ', cadastrado separadamente.' },
        });
        return id;
      });
      console.log('MIGRACAO 5: cupom', o.cupom, 'cadastrado como', novoId);
    }

    await store.tx(async (cli) => {
      const campanha = await store.getCampanha(cli, CAMP.id);
      await svc.recalcularBrinde(cli, campanha, participanteId, USUARIO2, null,
        'Regularizacao da foto com tres cupons');
    });
    console.log('MIGRACAO 5: Beatriz regularizada — 140,69 + 160,38 + 75,79 = 376,86');
  }
  // ---- 6) O UNIQUE antigo de chave_nfe ainda estava vivo (04/12/2026) ----
  //
  // O item 3 só removia o UNIQUE antigo DENTRO do "se o índice parcial ainda
  // não existe". Numa execução em que o índice parcial foi criado primeiro (ou
  // criado à mão), o bloco inteiro passou a ser pulado e a constraint antiga
  // "nota_fiscal_chave_nfe_key" continuou lá — com o efeito que o item 3
  // prometia ter acabado: nota recusada segue prendendo a chave, e quem foi
  // recusado continua sem conseguir recadastrar.
  //
  // Descoberto em 04/12 ao preencher a origem das notas sem loja: duas notas
  // bateram em "duplicate key ... nota_fiscal_chave_nfe_key", apontando para
  // notas REJEITADAS. Aqui a remoção é incondicional e idempotente: roda
  // sempre, não acha nada quando já está limpo.
  {
    const { rows: cons } = await store.q(
      `SELECT c.conname FROM pg_constraint c
         JOIN pg_class t ON t.oid = c.conrelid
         JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = ANY(c.conkey)
        WHERE t.relname = 'nota_fiscal' AND c.contype = 'u' AND a.attname = 'chave_nfe'`);
    // Índices únicos totais que não vieram de constraint (o parcial fica de fora
    // justamente por ser parcial — é ele que queremos manter).
    const { rows: idxs } = await store.q(
      `SELECT indexname FROM pg_indexes
        WHERE tablename = 'nota_fiscal' AND indexdef LIKE '%UNIQUE%'
          AND indexdef LIKE '%chave_nfe%' AND indexdef NOT LIKE '%WHERE%'`);
    const removidos = [];
    for (const c of cons) {
      await store.q(`ALTER TABLE nota_fiscal DROP CONSTRAINT "${c.conname}"`);
      removidos.push(c.conname);
    }
    for (const i of idxs) {
      if (removidos.includes(i.indexname)) continue;   // já caiu junto com a constraint
      await store.q(`DROP INDEX IF EXISTS "${i.indexname}"`);
      removidos.push(i.indexname);
    }
    // Garante que o parcial existe, caso alguma execução anterior tenha parado no meio.
    await store.q(
      `CREATE UNIQUE INDEX IF NOT EXISTS uq_chave_nfe_viva ON nota_fiscal (chave_nfe)
         WHERE chave_nfe IS NOT NULL AND status IN ('EM_ANALISE','APROVADA')`);

    if (removidos.length) {
      await store.auditar(null, {
        entidade: 'nota_fiscal', entidadeId: 'ESQUEMA', acao: 'CORRECAO_UNICIDADE_CHAVE',
        usuario: 'sistema (correcao de 04/12/2026)',
        valorAnterior: { regra: 'UNIQUE total sobrevivente em chave_nfe', removidos },
        valorNovo: { regra: 'chave unica apenas entre notas em analise ou aprovadas',
          motivo: 'O item 3 nao removia o UNIQUE quando o indice parcial ja existia.' },
      });
      console.log('MIGRACAO 6: UNIQUE total removido de chave_nfe —', removidos.join(', '));
    }
  }
};
