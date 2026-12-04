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
      usuario: 'sistema (correcao de 03/12/2026)',
      valorAnterior: { regra: 'chave unica entre TODAS as notas, inclusive recusadas' },
      valorNovo: {
        regra: 'chave unica apenas entre notas em analise ou aprovadas',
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
  // nota fiscal e tem direito — registrar como divulgacao esconderia da
  // prestação de contas exatamente o que ela precisa mostrar.
  //
  // Os valores abaixo vieram dos cupons fiscais, conferidos um a um:
  //   Maíra        NFC-e Mahai        R$ 315,68  (valor ja estava correto)
  //   Maria Clara  NFC-e Mahai        R$ 439,67  (cadastrou R$ 300,00)
  //   Daniel       NFC-e Aldeia Choc. R$ 168,40  (cadastrou R$ 1.658,40)
  const REGULARIZAR = [
    { nota: 'NF-63a0b2533fcc4635', cents: 31568, quem: 'Maira da Penha Moraes Ferreguetti' },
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
    if (nf[0].status === 'APROVADA') continue;              // ja regularizada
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
    // porque a entrega fisica ja aconteceu.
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
                    documento_conferido: 'Regularizacao administrativa - entrega ja realizada' },
        });
        console.log('MIGRACAO 4: regularizado —', r.quem);
      } else {
        console.log('MIGRACAO 4: nao qualificou apos a correcao —', r.quem, d && d.status);
      }
    });
  }
};
