// Postgres local. DATABASE_URL troca o banco (o teste usa outro).
import pg from "pg";
import { REGRAS_PADRAO } from "./categorias.js";

pg.types.setTypeParser(1700, Number); // numeric
pg.types.setTypeParser(1082, v => v); // date fica 'AAAA-MM-DD', sem fuso

export function abrir(url = process.env.DATABASE_URL || "postgres://localhost/chosen_finance") {
  return new pg.Pool({ connectionString: url });
}

export async function migrar(db) {
  const { rows: [{ nova }] } = await db.query("select to_regclass('regra') is null as nova");
  await db.query(`
    create table if not exists transacao (
      id              text primary key,
      origem          text not null,
      data            date not null,
      descricao       text not null,
      valor           numeric(12,2) not null,  -- negativo = saída
      categoria_banco text,
      parcela_atual   int,
      parcela_total   int,
      arquivo         text,
      importado_em    timestamptz not null default now());
    create table if not exists regra (
      id        serial primary key,
      prioridade int not null,                  -- menor vence
      padrao    text not null,
      categoria text not null);
    create table if not exists cartao (
      id     serial primary key,
      nome   text not null unique,
      banco  text not null,
      cor    text not null default '#008F63',
      ativo  boolean not null default true);
    alter table transacao add column if not exists cartao_id int references cartao;
    alter table transacao add column if not exists vencimento date;  -- vencimento da fatura do cartão
    create table if not exists gasto_manual (
      id        serial primary key,
      data      date not null,
      descricao text not null,
      valor     numeric(12,2) not null check (valor > 0),  -- positivo = quanto saiu
      categoria text not null,
      criado_em timestamptz not null default now());
    alter table gasto_manual drop column if exists cartao_id;  -- gasto manual é sempre em dinheiro, sem cartão
    create table if not exists orcamento (
      categoria text primary key,
      limite    numeric(12,2) not null check (limite > 0));  -- por mês, sobre os gastos das faturas
    create table if not exists financiamento (
      id            serial primary key,
      descricao     text not null,
      valor         numeric(12,2) not null check (valor > 0),          -- por parcela
      parcela_total int not null check (parcela_total between 1 and 600),
      primeira      date not null);                                   -- mês da 1ª parcela (dia 1)
    alter table financiamento add column if not exists abatidas int not null default 0;  -- quitadas de trás para frente
    create table if not exists evento (                                  -- churrasco, viagem: gastos rachados entre os participantes
      id   serial primary key,
      nome text not null,
      data date not null);
    create table if not exists evento_pessoa (
      id        serial primary key,
      evento_id int not null references evento on delete cascade,
      nome      text not null,
      unique (evento_id, nome),
      unique (id, evento_id));
    create table if not exists evento_gasto (
      id        serial primary key,
      evento_id int not null references evento on delete cascade,
      descricao text not null,
      valor     numeric(12,2) not null check (valor > 0),
      pago_por  int not null,
      foreign key (pago_por, evento_id) references evento_pessoa (id, evento_id));  -- quem pagou é do mesmo evento
    alter table evento_pessoa add column if not exists grupo text;
    alter table evento add column if not exists ativo boolean not null default true;
    alter table evento add column if not exists pix_chave text;  -- cobrança por Pix: a chave de quem recebe
    alter table evento_gasto add column if not exists quantidade numeric(10,3) not null default 1 check (quantidade > 0);  -- valor é o total da linha
    -- o mesmo item (descrição sem caixa, mesmo pagador) é uma linha só: os repetidos de antes viram quantidade
    do $$ begin
      if to_regclass('evento_gasto_item') is null then
        with g as (select id, sum(quantidade) over w q, sum(valor) over w v, min(id) over w fica
                     from evento_gasto window w as (partition by evento_id, lower(descricao), pago_por)),
             d as (delete from evento_gasto e using g where e.id = g.id and g.id <> g.fica)
        update evento_gasto e set quantidade = g.q, valor = g.v from g where e.id = g.id and g.id = g.fica and g.q <> e.quantidade;
        create unique index evento_gasto_item on evento_gasto (evento_id, lower(descricao), pago_por);
      end if;
    end $$;
    alter table evento_pessoa add column if not exists peso numeric(6,3) not null default 1 check (peso > 0);  -- peso 2 paga o dobro de quem tem 1
    alter table evento add column if not exists pix_nome text;   -- participante que recebe o Pix  -- inativo = finalizado, sai da lista padrão       -- casal/família: cada um é uma parte, o acerto sai junto
    alter table evento add column if not exists acrescimo numeric(5,2) not null default 0 check (acrescimo >= 0 and acrescimo <= 100);  -- % cobrado a mais, fica com quem organiza
    alter table evento_gasto add column if not exists ativo boolean not null default true;  -- inativo fica na lista, fora da divisão (simular)
    create table if not exists evento_acerto (                           -- acertos da divisão já pagos
      id        serial primary key,
      evento_id int not null references evento on delete cascade,
      de        int not null,
      para      int not null,
      valor     numeric(12,2) not null check (valor > 0),
      foreign key (de, evento_id) references evento_pessoa (id, evento_id),
      foreign key (para, evento_id) references evento_pessoa (id, evento_id));`);
  if (nova) await salvarRegras(db, REGRAS_PADRAO);
  // cartões que já vinham das importações antes do cadastro existir
  await db.query(`
    insert into cartao (nome, banco, cor)
      select distinct replace(origem, ' cartão', ''), replace(origem, ' cartão', ''),
             case when origem ilike 'nubank%' then '#8A05BE' when origem ilike 'ita%' then '#EC7000' else '#008F63' end
        from transacao where origem like '% cartão' and cartao_id is null
    on conflict (nome) do nothing;
    update transacao t set cartao_id = c.id from cartao c
     where t.cartao_id is null and t.origem = c.nome || ' cartão';`);
}

/** Grava as transações ignorando as já importadas; devolve quantas eram novas. */
export async function salvar(db, transacoes, cartaoId = null) {
  if (!transacoes.length) return 0;
  const cols = ["id", "origem", "data", "descricao", "valor", "categoria_banco", "parcela_atual", "parcela_total", "arquivo", "vencimento"];
  const { rowCount } = await db.query(
    `insert into transacao (${cols}, cartao_id) select *, $11::int from unnest($1::text[], $2::text[], $3::date[], $4::text[], $5::numeric[],
       $6::text[], $7::int[], $8::int[], $9::text[], $10::date[]) on conflict (id) do nothing`,
    [...cols.map(c => transacoes.map(t => t[c])), cartaoId]);
  return rowCount;
}

/**
 * Importadas, com o nome do cartão como origem. Gasto manual tem visão própria e não entra aqui.
 * `mes` é o mês de pagamento: a fatura do cartão conta inteira no mês do vencimento,
 * mesmo com compras de meses anteriores.
 */
export const transacoes = async db => (await db.query(`
  select t.id, coalesce(c.nome, t.origem) as origem, t.data, to_char(coalesce(t.vencimento, t.data), 'YYYY-MM') as mes,
         t.descricao, t.valor, t.categoria_banco,
         t.parcela_atual, t.parcela_total, t.cartao_id, c.cor
    from transacao t left join cartao c on c.id = t.cartao_id
   order by t.data desc, t.id`)).rows;

export const importacoes = async db => (await db.query(`
  select t.arquivo, coalesce(c.nome, t.origem) as origem, c.cor, count(*)::int as lancamentos, min(t.data) as de, max(t.data) as ate,
         sum(-t.valor) filter (where t.valor < 0) as gasto, max(t.importado_em) as em
    from transacao t left join cartao c on c.id = t.cartao_id
   group by 1, 2, 3 order by em desc`)).rows;

/** Apaga os lançamentos de um arquivo, para reimportar no cartão certo. */
export const apagarImportacao = async (db, arquivo) =>
  (await db.query("delete from transacao where arquivo = $1", [arquivo])).rowCount;

export const cartoes = async db => (await db.query(`
  select c.*, (select count(*)::int from transacao where cartao_id = c.id) as lancamentos
    from cartao c order by ativo desc, nome`)).rows;

export async function salvarCartao(db, { id, nome, banco, cor, ativo }) {
  const v = [nome, banco, cor, ativo];
  return (await (id
    ? db.query("update cartao set nome = $1, banco = $2, cor = $3, ativo = $4 where id = $5 returning *", [...v, id])
    : db.query("insert into cartao (nome, banco, cor, ativo) values ($1, $2, $3, $4) returning *", v))).rows[0];
}

/** Só apaga cartão sem lançamentos; com histórico, o caminho é desativar. */
export const apagarCartao = async (db, id) =>
  (await db.query("delete from cartao c where id = $1 and not exists (select 1 from transacao where cartao_id = c.id)", [id])).rowCount;

export const gastosManuais = async db => (await db.query("select * from gasto_manual order by data desc, id desc")).rows;

export async function salvarGasto(db, { id, data, descricao, valor, categoria }) {
  const v = [data, descricao, valor, categoria];
  return (await (id
    ? db.query("update gasto_manual set data = $1, descricao = $2, valor = $3, categoria = $4 where id = $5 returning *", [...v, id])
    : db.query("insert into gasto_manual (data, descricao, valor, categoria) values ($1, $2, $3, $4) returning *", v))).rows[0];
}

export const apagarGasto = async (db, id) => (await db.query("delete from gasto_manual where id = $1", [id])).rowCount;

export const orcamentos = async db => (await db.query("select categoria, limite from orcamento order by categoria")).rows;

export const salvarOrcamento = async (db, { categoria, limite }) => (await db.query(
  "insert into orcamento (categoria, limite) values ($1, $2) on conflict (categoria) do update set limite = excluded.limite returning *",
  [categoria, limite])).rows[0];

export const apagarOrcamento = async (db, categoria) => (await db.query("delete from orcamento where categoria = $1", [categoria])).rowCount;

export const financiamentos = async db => (await db.query("select * from financiamento order by descricao")).rows;

export async function salvarFinanciamento(db, { id, descricao, valor, parcela_total, primeira, abatidas }) {
  const v = [descricao, valor, parcela_total, primeira, abatidas];
  return (await (id
    ? db.query("update financiamento set descricao = $1, valor = $2, parcela_total = $3, primeira = $4, abatidas = $5 where id = $6 returning *", [...v, id])
    : db.query("insert into financiamento (descricao, valor, parcela_total, primeira, abatidas) values ($1, $2, $3, $4, $5) returning *", v))).rows[0];
}

export const apagarFinanciamento = async (db, id) => (await db.query("delete from financiamento where id = $1", [id])).rowCount;

export const regras = async db =>
  (await db.query("select padrao, categoria from regra order by prioridade")).rows.map(r => [r.padrao, r.categoria]);

export const listaRegras = async db =>
  (await db.query("select id, padrao, categoria from regra order by prioridade")).rows;

export async function editarRegra(db, id, padrao, categoria) {
  new RegExp(padrao);
  return (await db.query("update regra set padrao = $2, categoria = $3 where id = $1", [id, padrao, categoria])).rowCount;
}

export const apagarRegra = async (db, id) => (await db.query("delete from regra where id = $1", [id])).rowCount;

/** Troca a prioridade com a vizinha de cima (`passo` < 0) ou de baixo. */
export async function moverRegra(db, id, passo) {
  await db.query(`
    with alvo as (select id, prioridade from regra where id = $1),
         viz as (select r.id, r.prioridade from regra r, alvo a
                  where (r.prioridade - a.prioridade) * $2 > 0
                  order by abs(r.prioridade - a.prioridade) limit 1)
    update regra r set prioridade = case when r.id = (select id from alvo) then (select prioridade from viz) else (select prioridade from alvo) end
     where r.id in ((select id from alvo), (select id from viz))`, [id, Math.sign(passo)]);
}

/** Substitui todas as regras; `lista` em ordem de prioridade. */
export async function salvarRegras(db, lista) {
  for (const [p] of lista) new RegExp(p);
  await emTransacao(db, async c => {
    await c.query("delete from regra");
    await c.query("insert into regra (prioridade, padrao, categoria) select * from unnest($1::int[], $2::text[], $3::text[])",
      [lista.map((_, i) => i), lista.map(r => r[0]), lista.map(r => r[1])]);
  });
}

async function emTransacao(db, fn) {
  const c = await db.connect();
  try {
    await c.query("begin");
    const r = await fn(c);
    await c.query("commit");
    return r;
  } catch (e) {
    await c.query("rollback");
    throw e;
  } finally {
    c.release();
  }
}

/** Regra criada pela tela vence todas as outras. */
export async function adicionarRegra(db, padrao, categoria) {
  new RegExp(padrao);
  await db.query("insert into regra (prioridade, padrao, categoria) select coalesce(min(prioridade), 0) - 1, $1, $2 from regra",
    [padrao, categoria]);
}

/** Eventos com participantes e gastos: volume pequeno, vai tudo de uma vez. */
export const eventos = async db => (await db.query(`
  select e.id, e.nome, e.data, e.ativo, e.pix_chave, e.pix_nome, e.acrescimo,
         coalesce((select json_agg(json_build_object('id', p.id, 'nome', p.nome, 'grupo', p.grupo, 'peso', p.peso) order by p.id) from evento_pessoa p where p.evento_id = e.id), '[]') as pessoas,
         coalesce((select json_agg(json_build_object('id', a.id, 'de', a.de, 'para', a.para, 'valor', a.valor) order by a.id)
                     from evento_acerto a where a.evento_id = e.id), '[]') as pagamentos,
         coalesce((select json_agg(json_build_object('id', g.id, 'descricao', g.descricao, 'quantidade', g.quantidade, 'valor', g.valor, 'pago_por', g.pago_por, 'ativo', g.ativo) order by g.id)
                     from evento_gasto g where g.evento_id = e.id), '[]') as gastos
    from evento e order by e.data desc, e.id desc`)).rows;

/** Participantes pelo nome ({ nome, grupo }): mantém os que continuam, cria os novos e tira os que saíram (se não pagaram nada). */
export const salvarEvento = (db, { id, nome, data, pessoas, pix_chave, pix_nome, acrescimo }) => emTransacao(db, async c => {
  const nomes = pessoas.map(p => p.nome), v = [nome, data, pix_chave, pix_nome, acrescimo];
  const ev = (await (id
    ? c.query("update evento set nome = $1, data = $2, pix_chave = $3, pix_nome = $4, acrescimo = $5 where id = $6 returning id", [...v, id])
    : c.query("insert into evento (nome, data, pix_chave, pix_nome, acrescimo) values ($1, $2, $3, $4, $5) returning id", v))).rows[0];
  if (!ev) throw Object.assign(new Error("evento não encontrado"), { status: 404 });
  // nome trocado no mesmo lugar da lista (mesma linha, mesma posição no casal) é a mesma pessoa: renomeia, gastos e acertos ficam
  const antes = (await c.query("select nome, grupo from evento_pessoa where evento_id = $1 order by id", [ev.id])).rows;
  const linhas = ps => [...new Set(ps.map(p => p.grupo ?? p.nome))].map(l => l.split(" + "));
  const velhos = new Set(antes.map(p => p.nome)), novas = linhas(pessoas);
  for (const [i, l] of linhas(antes).entries()) for (const [j, n] of l.entries()) {
    const novo = novas[i]?.[j];
    if (novo && !nomes.includes(n) && !velhos.has(novo))
      await c.query("update evento_pessoa set nome = $3 where evento_id = $1 and nome = $2", [ev.id, n, novo]);
  }
  try {
    await c.query("delete from evento_pessoa where evento_id = $1 and nome <> all($2::text[])", [ev.id, nomes]);
  } catch (e) {
    throw e.code === "23503" ? Object.assign(new Error("quem já pagou algum gasto ou acerto não pode sair do evento: troque o pagador ou exclua o gasto/acerto antes"), { status: 400 }) : e;
  }
  await c.query(`insert into evento_pessoa (evento_id, nome, grupo) select $1, n, g from unnest($2::text[], $3::text[]) as t(n, g)
                 on conflict (evento_id, nome) do update set grupo = excluded.grupo`, [ev.id, nomes, pessoas.map(p => p.grupo)]);
  return ev;
});

/** Troca o nome de um participante: os gastos e acertos ficam com ele, o casal e o recebedor do Pix acompanham. */
export const renomearPessoa = (db, { evento_id, id, nome }) => emTransacao(db, async c => {
  const antigo = (await c.query("select nome from evento_pessoa where id = $1 and evento_id = $2", [id, evento_id])).rows[0]?.nome;
  if (antigo === undefined) return false;
  try {
    await c.query("update evento_pessoa set nome = $3 where id = $2 and evento_id = $1", [evento_id, id, nome]);
  } catch (e) {
    throw e.code === "23505" ? Object.assign(new Error("já existe um participante com esse nome no evento"), { status: 400 }) : e;
  }
  await c.query(`update evento_pessoa set grupo = array_to_string(array_replace(string_to_array(grupo, ' + '), $2, $3), ' + ')
                  where evento_id = $1 and $2 = any(string_to_array(grupo, ' + '))`, [evento_id, antigo, nome]);
  await c.query("update evento set pix_nome = $3 where id = $1 and pix_nome = $2", [evento_id, antigo, nome]);
  return true;
});
export const pesoPessoa = async (db, { evento_id, id, peso }) => (await db.query("update evento_pessoa set peso = $3 where id = $2 and evento_id = $1", [evento_id, id, peso])).rowCount;
export const ativarEvento = async (db, id, ativo) => (await db.query("update evento set ativo = $2 where id = $1", [id, ativo])).rowCount;
export const apagarEvento = async (db, id) => (await db.query("delete from evento where id = $1", [id])).rowCount;

// item que já existe no evento (mesma descrição sem caixa e mesmo pagador) soma quantidade e valor em vez de repetir a linha
const SOMAR_ITEM = `on conflict (evento_id, lower(descricao), pago_por)
  do update set quantidade = evento_gasto.quantidade + excluded.quantidade, valor = evento_gasto.valor + excluded.valor`;

/** Editar troca a linha pelos valores novos; se a descrição nova já existe, junta nela. */
export const salvarGastoEvento = (db, { id, evento_id, descricao, quantidade, valor, pago_por }) => emTransacao(db, async c => {
  // editar não reativa: o gasto volta com o ativo que tinha
  const antes = id && (await c.query("delete from evento_gasto where id = $1 and evento_id = $2 returning ativo", [id, evento_id])).rows[0];
  if (id && !antes) throw Object.assign(new Error("gasto não encontrado"), { status: 404 });
  return (await c.query(`insert into evento_gasto (evento_id, descricao, quantidade, valor, pago_por, ativo) values ($1, $2, $3, $4, $5, $6) ${SOMAR_ITEM} returning *`,
    [evento_id, descricao, quantidade, valor, pago_por, antes?.ativo ?? true])).rows[0];
});

/** Itens de um recibo, todos pagos pela mesma pessoa: um insert só, entra tudo ou nada; repetidos no cupom já entram juntos. */
export const salvarGastosEvento = async (db, { evento_id, pago_por, itens }) => (await db.query(`
  insert into evento_gasto (evento_id, descricao, quantidade, valor, pago_por)
  select $1, (array_agg(d order by o))[1], count(*), sum(v), $4 from unnest($2::text[], $3::numeric[]) with ordinality as t(d, v, o) group by lower(d)
  ${SOMAR_ITEM}`,
  [evento_id, itens.map(i => i.descricao), itens.map(i => i.valor), pago_por])).rowCount;
export const salvarAcerto = async (db, { evento_id, de, para, valor }) => (await db.query(
  "insert into evento_acerto (evento_id, de, para, valor) values ($1, $2, $3, $4) returning *", [evento_id, de, para, valor])).rows[0];
export const apagarAcerto = async (db, id) => (await db.query("delete from evento_acerto where id = $1", [id])).rowCount;
/** Zera o evento: some com gastos e acertos, ficam nome, data e participantes. */
export const zerarEvento = async (db, id) => (await db.query(
  "with a as (delete from evento_acerto where evento_id = $1) delete from evento_gasto where evento_id = $1", [id])).rowCount;
export const ativarGastoEvento = async (db, id, ativo) => (await db.query("update evento_gasto set ativo = $2 where id = $1", [id, ativo])).rowCount;
export const apagarGastoEvento = async (db, id) => (await db.query("delete from evento_gasto where id = $1", [id])).rowCount;
