const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { test } = require("node:test");
const { PGlite } = require("@electric-sql/pglite");
const { Kysely, PostgresDialect } = require("kysely");
const root = join(__dirname, "..");
Object.assign(process.env, {
  NODE_ENV: "test", SUPABASE_DB_URL: "postgresql://localhost/test", SUPABASE_DB_OWNER_URL: "postgresql://localhost/test",
  SUPABASE_URL: "https://example.test", SUPABASE_JWKS_URL: "https://example.test/jwks",
  SUPABASE_SERVICE_KEY: "test", APP_BASE_DOMAIN: "example.test",
});
require("reflect-metadata");
const { PayablesService } = require("../dist/modules/payables/payables.service");
const { OccurrencesService } = require("../dist/modules/payables/occurrences.service");
const { payableSchema, paymentSchema, payableAttachmentUploadSchema } = {
  ...require("../dist/modules/payables/payables.dto"),
  ...require("../dist/modules/attachments/attachments.dto"),
};
const { PayablesController, PayableOccurrencesController, PaymentsController } = require("../dist/modules/payables/payables.controller");
const { PayableAttachmentsController } = require("../dist/modules/attachments/payable-attachments.controller");
const { AttachmentsService } = require("../dist/modules/attachments/attachments.service");
const { REQUIRED_PERMISSIONS_KEY } = require("../dist/common/authorization/require-permissions.decorator");

test("contratos validam dados financeiros e permissões de contas", () => {
  const categoryId = "00000000-0000-4000-8000-000000000004";
  const monthly = { description: "Água", categoryId, type: "MONTHLY", dueDay: 31, startDate: "2024-01-01" };
  assert.equal(payableSchema.safeParse(monthly).success, true);
  assert.equal(payableSchema.safeParse({ ...monthly, dueDay: 32 }).success, false);
  assert.equal(payableSchema.safeParse({ ...monthly, amount: "0.00" }).success, false);
  assert.equal(payableSchema.safeParse({ ...monthly, startDate: "2024-02-30" }).success, false);
  assert.equal(payableSchema.safeParse({ ...monthly, endDate: "2023-12-31" }).success, false);
  assert.equal(payableSchema.safeParse({ ...monthly, type: "ONCE" }).success, false);
  assert.equal(paymentSchema.safeParse({ paidAt: "2024-01-01", amount: "1.01", categoryId, paymentMethodId: categoryId }).success, true);
  assert.equal(paymentSchema.safeParse({ paidAt: "2024-01-01", amount: "1.01", categoryId }).success, false);
  assert.equal(paymentSchema.safeParse({ paidAt: "2024-01-01", amount: "1.001", categoryId, paymentMethodId: categoryId }).success, false);
  assert.equal(paymentSchema.safeParse({ paidAt: "2024-01-01", amount: "1.00", categoryId, paymentMethodId: categoryId, attachmentIds: [categoryId, categoryId] }).success, false);
  for (const purpose of ["PAYABLE", "PAYMENT"]) {
    assert.equal(payableAttachmentUploadSchema.safeParse({ purpose, fileName: "a.pdf", mimeType: "application/pdf", sizeBytes: 10 }).success, true);
  }
  for (const [controller, method, permission] of [
    [PayablesController, "settings", "payables:read"], [PayablesController, "preview", "payables:write"], [PayablesController, "list", "payables:read"],
    [PayablesController, "get", "payables:read"], [PayablesController, "create", "payables:write"],
    [PayablesController, "update", "payables:write"], [PayablesController, "deactivate", "payables:write"],
    [PayablesController, "reactivate", "payables:write"], [PayableOccurrencesController, "list", "payables:read"],
    [PayableOccurrencesController, "get", "payables:read"], [PayableOccurrencesController, "cancel", "payables:write"],
    [PayableOccurrencesController, "pay", "payables:write"], [PaymentsController, "list", "payables:read"],
    [PaymentsController, "get", "payables:read"], [PaymentsController, "reverse", "payables:write"],
    [PayableAttachmentsController, "upload", "payables:write"], [PayableAttachmentsController, "url", "payables:read"],
    [PayableAttachmentsController, "remove", "payables:write"],
  ]) assert.deepEqual(Reflect.getMetadata(REQUIRED_PERMISSIONS_KEY, controller.prototype[method]), [permission]);
});

test("Swagger descreve os corpos e filtros dos novos endpoints", async () => {
  const { NestFactory } = require("@nestjs/core");
  const { SwaggerModule, DocumentBuilder } = require("@nestjs/swagger");
  const { AppModule } = require("../dist/app.module");
  const app = await NestFactory.create(AppModule, { logger: false });
  try {
    app.setGlobalPrefix("v1");
    const doc = SwaggerModule.createDocument(app, new DocumentBuilder().addBearerAuth().build());
    const create = doc.paths["/v1/payables"].post;
    assert.ok(create.parameters.some((parameter) => parameter.name === "Idempotency-Key" && parameter.required));
    assert.ok(create.requestBody.content["application/json"].schema.properties.dueDay);
    assert.ok(doc.paths["/v1/payables/preview"].post.requestBody.content["application/json"].schema.properties.startDate);
    assert.ok(doc.paths["/v1/payable-occurrences"].get.parameters.some((parameter) => parameter.name === "status"));
    assert.ok(doc.paths["/v1/payable-occurrences/{id}/payments"].post.requestBody.content["application/json"].schema.properties.categoryId);
    assert.ok(doc.paths["/v1/payments"].get);
    assert.ok(doc.paths["/v1/payments/{id}/reverse"].post);
    assert.ok(doc.paths["/v1/payable-attachments/uploads"].post.requestBody.content["application/json"].schema.properties.purpose);
  } finally {
    await app.close();
  }
});

test("ciclo financeiro preserva histórico e valida resumo, recibo, isolamento, idempotência e fechamento", async () => {
  const db = new PGlite();
  await db.exec(`
    create table tenants (id uuid primary key, timezone text not null);
    create table tenant_settings (tenant_id uuid primary key, payable_window_days int not null default 30,
      allow_future_dates boolean not null default false, attachment_max_files int default 5,
      attachment_max_mb int default 5);
    create table expense_categories (id uuid not null, tenant_id uuid not null, description text, active boolean, unique(tenant_id,id));
    create table expenses (id uuid default gen_random_uuid(), tenant_id uuid, description text, amount numeric(14,2),
      occurred_on date, category_id uuid, notes text, origin text, created_by uuid, status text default 'ACTIVE',
      voided_at timestamptz, voided_by uuid, void_reason text, unique (tenant_id,id));
    create table payment_methods (id uuid not null, tenant_id uuid not null, description text, kind text, active boolean, unique(tenant_id,id));
    create table contributions (id uuid primary key, tenant_id uuid, unique(tenant_id,id));
    create schema storage;
    create table storage.buckets (id text primary key, name text, public boolean, file_size_limit bigint);
    create table idempotency_keys (tenant_id uuid, key text, request_hash text, status_code int, response jsonb, primary key(tenant_id,key));
    create table closed_months (tenant_id uuid, year int, month int);
    create function v2_is_month_closed(uuid,date) returns boolean language sql stable as $$
      select exists(select 1 from closed_months where tenant_id=$1 and year=extract(year from $2) and month=extract(month from $2))
    $$;
    create function app_norm(text) returns text language sql immutable as $$ select lower($1) $$;
    create function v2_touch_updated_at() returns trigger language plpgsql as $$ begin new.updated_at=now(); return new; end $$;
    create function v2_bump_version() returns trigger language plpgsql as $$ begin new.version=old.version+1; return new; end $$;
  `);
  await db.exec(readFileSync(join(root, "supabase", "migrations", "20261112120005_payables_payments.sql"), "utf8"));
  await db.exec(readFileSync(join(root, "supabase", "migrations", "20261112120006_attachments.sql"), "utf8"));
  await db.exec(readFileSync(join(root, "supabase", "migrations", "20261126100000_expense_attachments.sql"), "utf8"));
  await db.exec("create trigger bump_payable before update on payables for each row execute function v2_bump_version()");
  await db.exec(readFileSync(join(root, "supabase", "migrations", "20261127100000_payables_payments.sql"), "utf8"));
  await db.exec(readFileSync(join(root, "supabase", "migrations", "20261130120000_expense_payment_method.sql"), "utf8"));
  const tenant = "00000000-0000-4000-8000-000000000001";
  const other = "00000000-0000-4000-8000-000000000002";
  const user = "00000000-0000-4000-8000-000000000003";
  const category = "00000000-0000-4000-8000-000000000004";
  const cash = "00000000-0000-4000-8000-00000000000a";
  const inactiveMethod = "00000000-0000-4000-8000-00000000000b";
  await db.query("insert into tenants values ($1,'UTC'),($2,'UTC')", [tenant, other]);
  await db.query("insert into tenant_settings(tenant_id,require_payment_receipt) values ($1,true),($2,true)", [tenant, other]);
  await db.query("insert into expense_categories values ($1,$2,'Serviços',true)", [category, tenant]);
  await db.query("insert into payment_methods values ($1,$3,'Dinheiro','CASH',true),($2,$3,'Cheque antigo','CHECK',false)", [cash, inactiveMethod, tenant]);
  const sqlCompiler = new Kysely({ dialect: new PostgresDialect({ pool: {} }) });
  const base = sqlCompiler.getExecutor();
  function executor(conn) {
    return new Proxy(base, {
      get(target, prop) {
        if (prop === "executeQuery") return async (compiled) => conn.query(compiled.sql, [...compiled.parameters]);
        const value = Reflect.get(target, prop, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  }
  const transactions = { withTenantTx: async (_context, callback) => db.transaction((tx) => callback({ getExecutor: () => executor(tx) })) };
  const audits = [];
  const audit = { record: async (_trx, record) => { audits.push(record); } };
  let rejectAttachment = false;
  const attachmentService = {
    confirmPayableAttachments: async () => {},
    confirmExpenseAttachments: async () => { if (rejectAttachment) throw new Error("upload inválido"); },
  };
  const service = new PayablesService(transactions, audit, attachmentService, new OccurrencesService(audit));
  const summaryTenant = "00000000-0000-4000-8000-000000000009";
  await db.query("insert into tenants values ($1,'UTC')", [summaryTenant]);
  await db.query("insert into tenant_settings(tenant_id) values ($1)", [summaryTenant]);
  const summaryDates = (await db.query(`
    select to_char(now() at time zone 'UTC', 'YYYY-MM-DD') as today,
      to_char(date_trunc('month', now() at time zone 'UTC') - interval '1 day', 'YYYY-MM-DD') as previous,
      to_char(date_trunc('month', now() at time zone 'UTC'), 'YYYY-MM-DD') as first,
      to_char(date_trunc('month', now() at time zone 'UTC') + interval '1 month - 1 day', 'YYYY-MM-DD') as last,
      to_char(date_trunc('month', now() at time zone 'UTC') + interval '1 month', 'YYYY-MM-DD') as next
  `)).rows[0];
  const summaryRows = [
    { date: summaryDates.previous, amount: "10.00", status: "OPEN" },
    { date: summaryDates.first, amount: "20.00", status: "OPEN" },
    { date: summaryDates.last, amount: "30.00", status: "OPEN" },
    { date: summaryDates.today, amount: "5.00", status: "OPEN" },
    { date: summaryDates.last, amount: null, status: "OPEN" },
    { date: summaryDates.next, amount: "40.00", status: "OPEN" },
    { date: summaryDates.previous, amount: "50.00", status: "PAID" },
    { date: summaryDates.first, amount: "60.00", status: "CANCELED" },
  ];
  for (const [index, row] of summaryRows.entries()) {
    const id = `10000000-0000-4000-8000-${String(index).padStart(12, "0")}`;
    await db.query("insert into payables (id, tenant_id, type, due_date, active) values ($1, $2, 'ONCE', $3, false)",
      [id, summaryTenant, row.date]);
    await db.query(`insert into payable_occurrences (tenant_id, payable_id, competence_year, competence_month, due_date, amount, status)
      values ($1, $2, extract(year from $3::date)::int, extract(month from $3::date)::int, $3::date, $4::numeric, $5)`,
    [summaryTenant, id, row.date, row.amount, row.status]);
  }
  const summary = await service.listOccurrences(summaryTenant, user, { pageSize: "1" });
  assert.equal(summary.data.length, 1);
  assert.equal(summary.meta.total, 6);
  assert.deepEqual(summary.meta.totals, {
    openCount: 5, openAmount: "65.00", overdueCount: 1 + Number(summaryDates.first < summaryDates.today),
  });
  const allStatuses = await service.listOccurrences(summaryTenant, user, { status: "ALL" });
  assert.equal(allStatuses.meta.total, 8);
  assert.deepEqual(allStatuses.meta.totals, summary.meta.totals);
  const paidOnly = await service.listOccurrences(summaryTenant, user, { status: "PAID" });
  assert.equal(paidOnly.meta.total, 1);
  assert.equal(paidOnly.meta.totals.openCount, 0);
  const monthOnly = await service.listOccurrences(summaryTenant, user, { from: summaryDates.first, to: summaryDates.last });
  assert.equal(monthOnly.meta.total, 4);
  assert.deepEqual(monthOnly.meta.totals, {
    openCount: 4, openAmount: "55.00", overdueCount: Number(summaryDates.first < summaryDates.today),
  });
  const pastOnly = await service.listOccurrences(summaryTenant, user, { from: summaryDates.previous, to: summaryDates.previous });
  assert.deepEqual(pastOnly.meta.totals, { openCount: 1, openAmount: "10.00", overdueCount: 1 });
  const futureOnly = await service.listOccurrences(summaryTenant, user, { from: summaryDates.next });
  assert.deepEqual(futureOnly.meta.totals, { openCount: 1, openAmount: "40.00", overdueCount: 0 });
  const untilPrevious = await service.listOccurrences(summaryTenant, user, { to: summaryDates.previous });
  assert.deepEqual(untilPrevious.meta.totals, { openCount: 1, openAmount: "10.00", overdueCount: 1 });
  const singlePayable = await service.listOccurrences(summaryTenant, user, {
    payableId: "10000000-0000-4000-8000-000000000000",
  });
  assert.deepEqual(singlePayable.meta.totals, { openCount: 1, openAmount: "10.00", overdueCount: 1 });
  assert.equal((await service.listOccurrences(other, user, {})).meta.total, 0);
  const body = { description: "Água", categoryId: category, amount: "20.00", type: "MONTHLY",
    dueDay: 31, startDate: "2024-01-01", notes: null };
  const payable = await service.create(tenant, user, "create-1", body);
  assert.equal(payable.amount, "20.00");
  assert.equal((await service.settings(tenant, user)).requirePaymentReceipt, true);
  assert.equal((await service.list(tenant, user, {})).meta.total, 1);
  assert.equal((await service.list(other, user, {})).meta.total, 0);
  await assert.rejects(service.create(other, user, "other-tenant", body), (e) => e.getResponse().code === "INVALID_REFERENCE");
  assert.deepEqual(await service.create(tenant, user, "create-1", body), payable);
  await assert.rejects(service.create(tenant, user, "create-1", { ...body, amount: "21.00" }), (e) => e.getResponse().code === "IDEMPOTENCY_KEY_REUSED");
  const feb = await db.query("select due_date::text from payable_occurrences where payable_id=$1 and competence_year=2024 and competence_month=2", [payable.id]);
  assert.equal(feb.rows[0].due_date, "2024-02-29");
  const all = await service.listOccurrences(tenant, user, { status: "ALL", pageSize: "100" });
  assert.ok(all.meta.total > 12);
  assert.ok(audits.some((record) => record.action === "PAYABLE_OCCURRENCES_GENERATED"));
  assert.equal((await service.listOccurrences(other, user, {})).meta.total, 0);
  await assert.rejects(service.listOccurrences(tenant, user, { to: "2200-01-01" }), (e) => e.getResponse().code === "OCCURRENCE_HORIZON_EXCEEDED");
  const occ = all.data[0];
  const payBody = { paidAt: "2024-01-15", amount: "22.50", categoryId: category, paymentMethodId: cash };
  await assert.rejects(service.pay(tenant, user, occ.id, "payment-1", payBody), (e) => e.getResponse().code === "PAYMENT_RECEIPT_REQUIRED");
  await db.query("update tenant_settings set require_payment_receipt=false where tenant_id=$1", [tenant]);
  await db.query("insert into closed_months values ($1,2024,1)", [tenant]);
  await assert.rejects(service.pay(tenant, user, occ.id, "payment-1", payBody), (e) => e.getResponse().code === "MONTH_CLOSED");
  await db.query("delete from closed_months");
  rejectAttachment = true;
  await assert.rejects(service.pay(tenant, user, occ.id, "payment-1", payBody), /upload inválido/);
  rejectAttachment = false;
  await assert.rejects(service.pay(tenant, user, occ.id, "payment-inactive-method", { ...payBody, paymentMethodId: inactiveMethod }),
    (e) => e.getResponse().code === "INVALID_REFERENCE");
  assert.equal((await db.query("select count(*)::int as count from expenses")).rows[0].count, 0);
  assert.equal((await db.query("select count(*)::int as count from idempotency_keys where key = 'payment-1'")).rows[0].count, 0);
  const payment = await service.pay(tenant, user, occ.id, "payment-1", payBody);
  assert.equal(payment.amount, "22.50");
  assert.equal(payment.status, "ACTIVE");
  assert.deepEqual(payment.paymentMethod, { id: cash, description: "Dinheiro", kind: "CASH" });
  const paidExpense = await db.query("select payment_method_id, kind_snapshot from expenses where id=$1", [payment.expenseId]);
  assert.deepEqual(paidExpense.rows[0], { payment_method_id: cash, kind_snapshot: "CASH" });
  assert.deepEqual(await service.pay(tenant, user, occ.id, "payment-1", payBody), payment);
  await assert.rejects(service.pay(tenant, user, occ.id, "payment-2", payBody), (e) => e.getResponse().code === "ALREADY_PAID");
  const list = await service.listPayments(tenant, user, {});
  assert.equal(list.meta.total, 1);
  assert.equal(list.meta.totals.activeAmount, "22.50");
  await db.query("insert into closed_months values ($1,2024,1)", [tenant]);
  await assert.rejects(service.reverse(tenant, user, payment.id, { reason: "Erro de registro" }), (e) => e.getResponse().code === "MONTH_CLOSED");
  await db.query("delete from closed_months");
  const reversed = await service.reverse(tenant, user, payment.id, { reason: "Erro de registro" });
  assert.equal(reversed.status, "REVERSED");
  assert.equal((await service.getOccurrence(tenant, user, occ.id)).status, "OPEN");
  const expense = await db.query("select status from expenses where id=$1", [payment.expenseId]);
  assert.equal(expense.rows[0].status, "VOIDED");
  const attempts = await Promise.allSettled([
    service.pay(tenant, user, occ.id, "payment-concurrent-1", payBody),
    service.pay(tenant, user, occ.id, "payment-concurrent-2", payBody),
  ]);
  assert.equal(attempts.filter((result) => result.status === "fulfilled").length, 1);
  assert.equal(attempts.filter((result) => result.status === "rejected" && result.reason.getResponse().code === "ALREADY_PAID").length, 1);
  const old = await db.query("select id, due_date::text from payable_occurrences where payable_id=$1 and status='OPEN' and due_date > current_date + interval '1 month' order by due_date limit 1", [payable.id]);
  assert.ok(old.rows[0]);
  const updated = await service.update(tenant, user, payable.id, { ...body, description: "Internet", dueDay: 25, version: payable.version });
  assert.equal(updated.version, 2);
  const oldPast = await service.getOccurrence(tenant, user, occ.id);
  assert.equal(oldPast.description, "Água");
  const future = await service.getOccurrence(tenant, user, old.rows[0].id);
  assert.equal(future.description, "Internet");
  assert.ok(future.dueDate.endsWith("-25"));
  const inactive = await service.setActive(tenant, user, payable.id, { version: updated.version }, false);
  assert.equal(inactive.active, false);
  assert.equal((await service.getOccurrence(tenant, user, old.rows[0].id)).status, "CANCELED");
  const active = await service.setActive(tenant, user, payable.id, { version: inactive.version }, true);
  assert.equal(active.active, true);
  assert.equal((await service.getOccurrence(tenant, user, old.rows[0].id)).status, "CANCELED");
  const cancelledAccount = await service.create(tenant, user, "once-cancel", {
    description: "Cobrança", categoryId: category, type: "ONCE", startDate: "2024-01-01", dueDate: "2024-01-05",
  });
  const cancelTarget = (await service.listOccurrences(tenant, user, { payableId: cancelledAccount.id })).data[0];
  assert.equal((await service.cancelOccurrence(tenant, user, cancelTarget.id, { reason: "Cobrança indevida" })).status, "CANCELED");
  await assert.rejects(service.cancelOccurrence(tenant, user, cancelTarget.id, { reason: "Cobrança indevida" }),
    (e) => e.getResponse().code === "OCCURRENCE_NOT_OPEN");
  assert.equal((await service.listOccurrences(tenant, user, { payableId: cancelledAccount.id, status: "ALL" })).meta.total, 1);
  const dates = (await db.query("select to_char(current_date,'YYYY-MM-DD') as today, to_char(current_date+60,'YYYY-MM-DD') as future")).rows[0];
  const preview = await service.preview(tenant, user, { dueDay: 31, startDate: dates.today });
  assert.equal(preview.length, 3);
  assert.ok(preview.every((item) => item.dueDate >= dates.today));
  let leapYear = Number(dates.today.slice(0, 4)) + 1;
  while (leapYear % 4 !== 0 || (leapYear % 100 === 0 && leapYear % 400 !== 0)) leapYear++;
  assert.equal((await service.preview(tenant, user, { dueDay: 31, startDate: `${leapYear}-02-01` }))[0].dueDate, `${leapYear}-02-29`);
  const once = await service.create(tenant, user, "once-1", {
    description: "Contrato", categoryId: category, type: "ONCE", startDate: dates.today, dueDate: dates.future,
  });
  const onceOccurrences = await service.listOccurrences(tenant, user, { payableId: once.id, status: "ALL" });
  assert.equal(onceOccurrences.meta.total, 1);
  const oncePayment = await service.pay(tenant, user, onceOccurrences.data[0].id, "once-payment",
    { paidAt: dates.today, amount: "1.00", categoryId: category, paymentMethodId: cash });
  const onceInactive = await service.setActive(tenant, user, once.id, { version: once.version }, false);
  await service.reverse(tenant, user, oncePayment.id, { reason: "Pagamento duplicado" });
  assert.equal((await service.getOccurrence(tenant, user, onceOccurrences.data[0].id)).status, "CANCELED");
  await service.setActive(tenant, user, once.id, { version: onceInactive.version }, true);
  assert.equal((await service.listOccurrences(tenant, user, { payableId: once.id, status: "ALL" })).meta.total, 1);
  const storage = new AttachmentsService(transactions, audit);
  const content = Buffer.from("%PDF-test");
  storage.client.storage.getBucket = async () => ({ data: { public: false, file_size_limit: 1024 }, error: null });
  storage.storage.info = async () => ({ data: { size: content.length, contentType: "application/pdf" }, error: null });
  storage.storage.download = async () => ({ data: new Blob([content]), error: null });
  storage.storage.createSignedUrl = async () => ({ data: { signedUrl: "https://example.test/download" }, error: null });
  const actual = new PayablesService(transactions, audit, storage, new OccurrencesService(audit));
  const contractId = "00000000-0000-4000-8000-000000000005";
  const receiptId = "00000000-0000-4000-8000-000000000006";
  for (const [id, purpose] of [[contractId, "PAYABLE"], [receiptId, "PAYMENT"]]) {
    await db.query(`insert into attachments (id, tenant_id, path, name, mime_type, size_bytes, purpose, created_by)
      values ($1,$2,$3,'arquivo.pdf','application/pdf',$4,$5,$6)`,
    [id, tenant, `tenants/${tenant}/${id}.pdf`, content.length, purpose, user]);
  }
  await db.query("update tenant_settings set require_payment_receipt=true where tenant_id=$1", [tenant]);
  const withContract = await actual.create(tenant, user, "once-with-contract", {
    description: "Internet", categoryId: category, type: "ONCE", startDate: dates.today, dueDate: dates.future,
    attachmentIds: [contractId],
  });
  assert.equal(withContract.attachments[0].id, contractId);
  await assert.rejects(storage.getPayableUrl(other, user, contractId), (e) => e.getResponse().code === "ATTACHMENT_NOT_FOUND");
  const initialOccurrence = (await actual.listOccurrences(tenant, user, { payableId: withContract.id })).data[0];
  const future2 = (await db.query("select to_char(current_date+95,'YYYY-MM-DD') as date")).rows[0].date;
  await actual.update(tenant, user, withContract.id, {
    description: "Internet", categoryId: category, type: "ONCE", startDate: dates.today, dueDate: future2, version: withContract.version,
  });
  const updatedOccurrences = await actual.listOccurrences(tenant, user, { payableId: withContract.id, status: "ALL" });
  assert.equal(updatedOccurrences.meta.total, 1);
  assert.equal(updatedOccurrences.data[0].id, initialOccurrence.id);
  assert.equal(updatedOccurrences.data[0].dueDate, future2);
  const target = updatedOccurrences.data[0];
  await assert.rejects(actual.pay(tenant, user, target.id, "wrong-receipt", {
    paidAt: dates.today, amount: "1.00", categoryId: category, paymentMethodId: cash, attachmentIds: [contractId],
  }), (e) => e.getResponse().code === "ATTACHMENT_INVALID");
  storage.storage.download = async () => ({ data: new Blob([Buffer.from("not-a-pdf")]), error: null });
  await assert.rejects(actual.pay(tenant, user, target.id, "bad-receipt", {
    paidAt: dates.today, amount: "1.00", categoryId: category, paymentMethodId: cash, attachmentIds: [receiptId],
  }), (e) => e.getResponse().code === "ATTACHMENT_INVALID");
  storage.storage.download = async () => ({ data: new Blob([content]), error: null });
  const paymentWithReceipt = await actual.pay(tenant, user, target.id, "receipt-payment", {
    paidAt: dates.today, amount: "1.00", categoryId: category, paymentMethodId: cash, attachmentIds: [receiptId],
  });
  assert.equal(paymentWithReceipt.attachments[0].id, receiptId);
  assert.equal((await storage.getPayableUrl(tenant, user, receiptId)).expiresIn, 900);
  await assert.rejects(storage.removePayableAttachment(tenant, user, receiptId), (e) => e.getResponse().code === "ATTACHMENT_NOT_FOUND");
  await storage.removePayableAttachment(tenant, user, contractId);
  assert.equal((await actual.get(tenant, user, withContract.id)).attachments.length, 0);
  await db.close();
});
