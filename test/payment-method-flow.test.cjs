// Meios de recebimento (contribuições) x meios de pagamento (despesas e baixas) — RN-5.6.
// 1) A migração separa os meios que já existem sem perder histórico.
// 2) Pela API real: catálogos separados, mesma descrição nos dois, cada lançamento só aceita o meio do seu lado.
const test = require("node:test");
const { before, after } = test;
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { fullDb } = require("./helpers/full-db.cjs");
const { startHarness } = require("./helpers/api-harness.cjs");
const { seedTenant } = require("./helpers/seed.cjs");

const MIGRATION = "20261207100000_payment_method_flow.sql";

test("migração: separa os meios já usados, preservando o histórico das despesas", { timeout: 180_000 }, async () => {
  const db = await fullDb({ before: MIGRATION });
  const tenant = "00000000-0000-4000-8000-0000000000a1";
  await db.query(`insert into tenants (id, slug, name, status, timezone) values ($1, 'igreja-m', 'Igreja M', 'ACTIVE', 'America/Sao_Paulo')`, [tenant]);
  await db.query(`select v2_seed_tenant_defaults($1)`, [tenant]);
  const method = async (description) => (await db.query(
    `select id from payment_methods where tenant_id = $1 and description = $2`, [tenant, description],
  )).rows[0].id;
  // Pix: contribuições e despesas · Dinheiro: só despesas · Cartão: só contribuições · Transferência: sem uso
  await db.query(`insert into payment_methods (tenant_id, description, kind) values ($1, 'Rendimentos automáticos', 'TRANSFER')`, [tenant]);
  const [pix, cash, card, transfer, income] = await Promise.all(
    ["Pix", "Dinheiro", "Cartão", "Transferência", "Rendimentos automáticos"].map(method),
  );
  const type = (await db.query(`select id from contribution_types where tenant_id = $1 and description = 'Oferta'`, [tenant])).rows[0].id;
  const category = (await db.query(`select id from expense_categories where tenant_id = $1 limit 1`, [tenant])).rows[0].id;
  for (const id of [pix, card, income]) {
    await db.query(
      `insert into contributions (tenant_id, contribution_type_id, payment_method_id, amount, occurred_on) values ($1, $2, $3, 10, '2026-11-02')`,
      [tenant, type, id],
    );
  }
  const expense = async (id) => (await db.query(
    `insert into expenses (tenant_id, description, amount, occurred_on, category_id, payment_method_id)
     values ($1, 'Despesa', 5, '2026-11-03', $2, $3) returning id`, [tenant, category, id],
  )).rows[0].id;
  const pixExpense = await expense(pix);
  const cashExpense = await expense(cash);
  // histórico: o kind do Pix mudou depois do lançamento; a despesa guardou o kind antigo
  await db.query(`update expenses set kind_snapshot = 'OTHER' where id = $1`, [pixExpense]);
  const versionBefore = (await db.query(`select version from expenses where id = $1`, [pixExpense])).rows[0].version;

  await db.exec(fs.readFileSync(path.join(__dirname, "../supabase/migrations", MIGRATION), "utf8"));

  const rows = (await db.query(
    `select description, flow from payment_methods where tenant_id = $1 order by description, flow`, [tenant],
  )).rows.map((row) => `${row.description}:${row.flow}`);
  assert.deepEqual(rows, [
    "Cartão:INCOME",                        // só contribuições
    "Dinheiro:EXPENSE",                     // só despesas
    "Pix:EXPENSE", "Pix:INCOME",            // os dois: ganha cópia de pagamento
    "Rendimentos automáticos:INCOME",       // só contribuições
    "Transferência:EXPENSE", "Transferência:INCOME", // sem uso: fica nos dois
  ]);

  const pixExpenseRow = (await db.query(
    `select e.payment_method_id, e.kind_snapshot, e.version, m.flow, m.description
       from expenses e join payment_methods m on m.id = e.payment_method_id where e.id = $1`, [pixExpense],
  )).rows[0];
  assert.notEqual(pixExpenseRow.payment_method_id, pix, "a despesa passa para a cópia de pagamento");
  assert.equal(pixExpenseRow.flow, "EXPENSE");
  assert.equal(pixExpenseRow.description, "Pix");
  assert.equal(pixExpenseRow.kind_snapshot, "OTHER", "kind histórico preservado");
  assert.equal(pixExpenseRow.version, versionBefore, "versão da despesa não muda");
  assert.equal((await db.query(`select payment_method_id from expenses where id = $1`, [cashExpense])).rows[0].payment_method_id, cash);
  const contributionFlows = (await db.query(
    `select distinct m.flow from contributions c join payment_methods m on m.id = c.payment_method_id where c.tenant_id = $1`, [tenant],
  )).rows.map((row) => row.flow);
  assert.deepEqual(contributionFlows, ["INCOME"]);

  // o banco recusa meio do lado errado
  await assert.rejects(db.query(
    `insert into contributions (tenant_id, contribution_type_id, payment_method_id, amount, occurred_on) values ($1, $2, $3, 1, '2026-11-04')`,
    [tenant, type, cash],
  ), /meio de recebimento/);
  await assert.rejects(expense(card), /meio de pagamento/);

  // igreja nova: os quatro meios padrão nos dois cadastros
  const fresh = "00000000-0000-4000-8000-0000000000a2";
  await db.query(`insert into tenants (id, slug, name, status, timezone) values ($1, 'igreja-n', 'Igreja N', 'ACTIVE', 'America/Sao_Paulo')`, [fresh]);
  await db.query(`select v2_seed_tenant_defaults($1)`, [fresh]);
  const seeded = (await db.query(`select flow, count(*)::int as n from payment_methods where tenant_id = $1 group by flow order by flow`, [fresh])).rows;
  assert.deepEqual(seeded, [{ flow: "EXPENSE", n: 4 }, { flow: "INCOME", n: 4 }]);
  await db.close();
});

let h;
let seed;

before(async () => {
  h = await startHarness();
  seed = await seedTenant(h, h.tenants.A);
}, { timeout: 180_000 });

after(async () => {
  await h?.close();
});

test("API: catálogos separados e cada lançamento só aceita o meio do seu lado", async () => {
  const tenant = h.tenants.A;
  const admin = tenant.users.TENANT_ADMIN;
  const treasurer = tenant.users.TREASURER;
  const list = async (catalog) => (await h.request("GET", `/settings/catalogs/${catalog}`, { as: admin, tenant })).data;

  // a mesma descrição pode existir nos dois cadastros
  const created = await h.request("POST", "/settings/catalogs/receipt-methods", {
    as: admin, tenant, body: { description: "Rendimentos automáticos na conta", kind: "TRANSFER" },
  });
  assert.equal(created.status, 201, JSON.stringify(created.data));
  const samePayment = await h.request("POST", "/settings/catalogs/payment-methods", {
    as: admin, tenant, body: { description: "Rendimentos automáticos na conta", kind: "TRANSFER" },
  });
  assert.equal(samePayment.status, 201, JSON.stringify(samePayment.data));
  const duplicate = await h.request("POST", "/settings/catalogs/receipt-methods", {
    as: admin, tenant, body: { description: "rendimentos automaticos na conta", kind: "TRANSFER" },
  });
  assert.equal(duplicate.status, 409);

  const receipts = await list("receipt-methods");
  const payments = await list("payment-methods");
  assert.ok(receipts.some((item) => item.id === created.data.id));
  assert.ok(!payments.some((item) => item.id === created.data.id));
  assert.ok(payments.some((item) => item.id === samePayment.data.id));

  // uso contado só do próprio lado
  assert.equal(receipts.find((item) => item.id === seed.receiptMethodId).usageCount > 0, true);
  assert.equal(payments.find((item) => item.id === seed.paymentMethodId).usageCount > 0, true);

  // um cadastro não altera nem exclui item do outro
  const crossEdit = await h.request("PUT", `/settings/catalogs/payment-methods/${created.data.id}`, {
    as: admin, tenant, body: { description: "Invasor" },
  });
  assert.equal(crossEdit.status, 404);
  const crossDelete = await h.request("DELETE", `/settings/catalogs/payment-methods/${created.data.id}`, { as: admin, tenant });
  assert.equal(crossDelete.status, 404);

  // listas dos formulários
  const formReceipts = (await h.request("GET", "/catalogs/receipt-methods", { as: treasurer, tenant })).data.data;
  const formPayments = (await h.request("GET", "/catalogs/payment-methods", { as: treasurer, tenant })).data.data;
  assert.ok(formReceipts.some((item) => item.id === created.data.id));
  assert.ok(!formPayments.some((item) => item.id === created.data.id));

  // contribuição com meio de pagamento e despesa com meio de recebimento são recusadas
  const date = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Sao_Paulo" }).format(new Date());
  const contribution = await h.request("POST", "/contributions", {
    as: treasurer, tenant, headers: { "idempotency-key": crypto.randomUUID() },
    body: { contributionTypeId: seed.contributionTypeId, paymentMethodId: seed.paymentMethodId, memberId: seed.memberId, amount: "1.00", occurredOn: date },
  });
  assert.equal(contribution.status, 422);
  assert.equal(contribution.data.code, "INVALID_REFERENCE");
  const expense = await h.request("POST", "/expenses", {
    as: treasurer, tenant, headers: { "idempotency-key": crypto.randomUUID() },
    body: { description: "x", amount: "1.00", occurredOn: date, categoryId: seed.categoryId, paymentMethodId: seed.receiptMethodId },
  });
  assert.equal(expense.status, 422);
  assert.equal(expense.data.code, "INVALID_REFERENCE");
});
