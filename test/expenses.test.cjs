const assert = require("node:assert/strict");
const { test } = require("node:test");
const { DatabaseSync } = require("node:sqlite");
const { Kysely, PostgresDialect } = require("kysely");

Object.assign(process.env, {
  NODE_ENV: "test",
  SUPABASE_DB_URL: "postgresql://localhost/test",
  SUPABASE_DB_OWNER_URL: "postgresql://localhost/test",
  SUPABASE_URL: "https://example.test",
  SUPABASE_JWKS_URL: "https://example.test/jwks",
  SUPABASE_SERVICE_KEY: "test",
  APP_BASE_DOMAIN: "example.test",
});
require("reflect-metadata");
const { ExpensesService } = require("../dist/modules/expenses/expenses.service");
const { expenseQuerySchema, createExpenseSchema, updateExpenseSchema, voidExpenseSchema, monthlyExpenseReportQuerySchema } =
  require("../dist/modules/expenses/expenses.dto");
const { expenseReportDocument, ExpensesReportService } = require("../dist/modules/expenses/expenses-report.service");
const { AttachmentsService, validAttachmentSignature } = require("../dist/modules/attachments/attachments.service");
const { AttachmentsCleanupService } = require("../dist/modules/attachments/attachments-cleanup.service");
const { attachmentUploadSchema } = require("../dist/modules/attachments/attachments.dto");
const { ExpensesController } = require("../dist/modules/expenses/expenses.controller");
const { AttachmentsController } = require("../dist/modules/attachments/attachments.controller");
const { REQUIRED_PERMISSIONS_KEY } = require("../dist/common/authorization/require-permissions.decorator");

const uuid = (digit) => `00000000-0000-4000-8000-00000000000${digit}`;
const payload = { description: "Água", amount: "315.50", occurredOn: "2026-11-12", categoryId: uuid(1), paymentMethodId: uuid(5) };
const detail = {
  id: uuid(2), description: "Água", amount: "315.50", occurredOn: "2026-11-12",
  category: { id: uuid(1), description: "Serviços" }, paymentMethod: { id: uuid(5), description: "Dinheiro", kind: "CASH" },
  notes: null, status: "ACTIVE",
  origin: "MANUAL", voidReason: null, attachmentsCount: 0, isMonthClosed: false, version: 1,
  attachments: [], payment: null, createdBy: null,
};

function executorWith(run) {
  const db = new Kysely({ dialect: new PostgresDialect({ pool: {} }) });
  return new Proxy(db.getExecutor(), {
    get(target, property) {
      if (property === "executeQuery") return run;
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

function transactionsWith(run) {
  const executor = executorWith(run);
  return { withTenantTx: async (_context, callback) => callback({ getExecutor: () => executor }) };
}

function expenseService(run, audit = { record: async () => {} }, attachments = { confirmExpenseAttachments: async () => {} }) {
  return new ExpensesService(transactionsWith(run), audit, attachments);
}

test("valida contratos e restringe leitura, escrita e relatório às permissões corretas", () => {
  assert.equal(createExpenseSchema.safeParse(payload).success, true);
  const { paymentMethodId: _method, ...withoutMethod } = payload;
  assert.equal(createExpenseSchema.safeParse(withoutMethod).success, false);
  assert.equal(updateExpenseSchema.safeParse({ version: 1, paymentMethodId: uuid(5) }).success, true);
  for (const amount of ["-1", "1.001", "1000000000000.00"]) {
    assert.equal(createExpenseSchema.safeParse({ ...payload, amount }).success, false);
  }
  assert.equal(createExpenseSchema.safeParse({ ...payload, occurredOn: "2026-02-30" }).success, false);
  assert.equal(createExpenseSchema.safeParse({ ...payload, attachmentIds: [uuid(3), uuid(3)] }).success, false);
  assert.equal(updateExpenseSchema.safeParse({ version: 1 }).success, false);
  assert.equal(voidExpenseSchema.safeParse({ version: 1, reason: "erro" }).success, false);
  assert.equal(expenseQuerySchema.safeParse({ from: "2026-11-02", to: "2026-11-01" }).success, false);
  assert.equal(monthlyExpenseReportQuerySchema.safeParse({ year: "2026", month: "13" }).success, false);
  assert.equal(attachmentUploadSchema.safeParse({ purpose: "EXPENSE", fileName: "a.pdf", mimeType: "application/pdf", sizeBytes: 10 }).success, true);
  assert.equal(attachmentUploadSchema.safeParse({ purpose: "EXPENSE", fileName: "a.exe", mimeType: "application/x-msdownload", sizeBytes: 10 }).success, false);
  for (const [controller, method, permission] of [
    [ExpensesController, "list", "expenses:read"], [ExpensesController, "get", "expenses:read"],
    [ExpensesController, "create", "expenses:write"], [ExpensesController, "update", "expenses:write"],
    [ExpensesController, "void", "expenses:write"], [ExpensesController, "report", "expenses-report:generate"],
    [AttachmentsController, "upload", "expenses:write"], [AttachmentsController, "url", "expenses:read"],
    [AttachmentsController, "remove", "expenses:write"],
  ]) {
    assert.deepEqual(Reflect.getMetadata(REQUIRED_PERMISSIONS_KEY, controller.prototype[method]), [permission]);
  }
});

test("Swagger registra endpoints de despesas, anexos, idempotência e relatório PDF", async () => {
  const { NestFactory } = require("@nestjs/core");
  const { SwaggerModule, DocumentBuilder } = require("@nestjs/swagger");
  const { AppModule } = require("../dist/app.module");
  const app = await NestFactory.create(AppModule, { logger: false });
  try {
    app.setGlobalPrefix("v1");
    const document = SwaggerModule.createDocument(app, new DocumentBuilder().addBearerAuth().build());
    assert.ok(document.paths["/v1/expenses"].get);
    const create = document.paths["/v1/expenses"].post;
    assert.ok(create.parameters.some((parameter) => parameter.name === "Idempotency-Key" && parameter.required));
    assert.ok(document.paths["/v1/expenses/{id}"].get);
    assert.ok(document.paths["/v1/expenses/{id}"].put);
    assert.ok(document.paths["/v1/expenses/{id}/void"].post);
    const report = document.paths["/v1/expenses/monthly-report"].get;
    assert.equal(report.responses["200"].content["application/pdf"].schema.format, "binary");
    assert.ok(document.paths["/v1/attachments/uploads"].post);
    assert.ok(document.paths["/v1/attachments/{id}/url"].get);
    assert.ok(document.paths["/v1/attachments/{id}"].delete);
  } finally {
    await app.close();
  }
});

test("listagem filtra igreja, categoria, origem e período; totais ignoram canceladas e paginação", async () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.function("app_norm", (value) => value === null ? null : value.toLowerCase());
    db.function("v2_is_month_closed", (tenant, date) => tenant === "tenant-a" && date.startsWith("2026-10") ? 1 : 0);
    db.exec(`
      create table expenses (id text, tenant_id text, description text, amount numeric, occurred_on text,
        category_id text, notes text, status text, origin text, void_reason text, version integer);
      create table expense_categories (id text, tenant_id text, description text);
      create table attachments (tenant_id text, expense_id text, status text);
      insert into expense_categories values ('cat', 'tenant-a', 'Serviços'), ('cat', 'tenant-b', 'Serviços');
      insert into expenses values
        ('a', 'tenant-a', 'Água', 100, '2026-11-01', 'cat', null, 'ACTIVE', 'MANUAL', null, 1),
        ('b', 'tenant-a', 'Água', 200, '2026-11-02', 'cat', null, 'ACTIVE', 'PAYABLE', null, 1),
        ('c', 'tenant-a', 'Água', 500, '2026-11-03', 'cat', null, 'VOIDED', 'MANUAL', 'Erro', 2),
        ('d', 'tenant-b', 'Água', 900, '2026-10-01', 'cat', null, 'ACTIVE', 'MANUAL', null, 1),
        ('e', 'tenant-a', 'Água', 700, '2026-10-31', 'cat', null, 'ACTIVE', 'MANUAL', null, 1);
      create table payment_methods (id text, tenant_id text, description text);
      insert into payment_methods values ('cash', 'tenant-a', 'Dinheiro');
      alter table expenses add column payment_method_id text;
      alter table expenses add column kind_snapshot text;
      update expenses set payment_method_id = 'cash', kind_snapshot = 'CASH' where id = 'a';
    `);
    const service = expenseService(async (compiled) => {
      const query = compiled.sql
        .replace(/\$\d+/g, "?")
        .replace(/::(?:uuid|date|text|jsonb)/g, "")
        .replace(/to_char\(e\.occurred_on, 'YYYY-MM-DD'\)/g, "e.occurred_on")
        .replace("v2_is_month_closed(e.tenant_id, e.occurred_on)", "json(case when v2_is_month_closed(e.tenant_id, e.occurred_on) then 'true' else 'false' end)")
        .replaceAll("jsonb_build_object", "json_object")
        .replaceAll("jsonb_agg(item order by ordinal)", "json_group_array(json(item) order by ordinal)");
      const row = db.prepare(query).get(...compiled.parameters);
      return { rows: [{ ...row, data: JSON.parse(row.data) }] };
    });
    const all = await service.list("tenant-a", "user", { from: "2026-11-01", to: "2026-11-30", status: "ALL", pageSize: "1" });
    assert.equal(all.data.length, 1);
    assert.equal(all.meta.total, 3);
    assert.deepEqual({ count: all.meta.totals.count, amount: Number(all.meta.totals.amount) }, { count: 2, amount: 300 });
    const manual = await service.list("tenant-a", "user", { categoryId: "cat", origin: "MANUAL", from: "2026-11-01", to: "2026-11-30" });
    assert.equal(manual.meta.total, 1);
    assert.equal(manual.data[0].id, "a");
    assert.equal(manual.data[0].isMonthClosed, false);
    assert.deepEqual(manual.data[0].paymentMethod, { id: "cash", description: "Dinheiro", kind: "CASH" });
    const other = await service.list("tenant-b", "user", {});
    assert.equal(other.meta.total, 1);
    assert.equal(other.data[0].id, "d");
    assert.equal(other.data[0].paymentMethod, null);
    assert.equal(other.data[0].isMonthClosed, false);
    const closed = await service.list("tenant-a", "user", { from: "2026-10-01", to: "2026-10-31" });
    assert.equal(closed.data[0].isMonthClosed, true);
  } finally {
    db.close();
  }
});

test("detalhe utiliza a mesma verificacao do mes da despesa", async () => {
  const service = expenseService(async ({ sql }) => {
    assert.match(sql, /'isMonthClosed', v2_is_month_closed\(e\.tenant_id, e\.occurred_on\)/);
    return { rows: [{ item: { ...detail, isMonthClosed: true } }] };
  });
  assert.equal((await service.get("tenant", "user", uuid(2))).isMonthClosed, true);
});

test("criação é idempotente, audita e rejeita valor zero ou datas inválidas", async () => {
  let stored;
  let writes = 0;
  let audits = 0;
  const service = expenseService(async ({ sql, parameters }) => {
    if (sql.includes("insert into idempotency_keys")) {
      if (stored) return { rows: [] };
      stored = { request_hash: parameters[2], status_code: null, response: null };
      return { rows: [{ key: "key" }] };
    }
    if (sql.includes("select request_hash")) return { rows: [stored] };
    if (sql.includes("from expense_categories")) return { rows: [{ id: uuid(1) }] };
    if (sql.includes("select id from payment_methods")) return { rows: [{ id: uuid(5) }] };
    if (sql.includes("from tenants")) return { rows: [{ allow_future_dates: false, today: "2026-11-20" }] };
    if (sql.includes("insert into expenses")) { writes++; return { rows: [{ id: uuid(2) }] }; }
    if (sql.includes(" as item") && sql.includes("from expenses e")) return { rows: [{ item: detail }] };
    if (sql.includes("v2_is_month_closed")) return { rows: [{ closed: false }] };
    if (sql.includes("update idempotency_keys")) {
      stored.status_code = 201; stored.response = JSON.parse(parameters[0]); return { rows: [] };
    }
    throw new Error(`Consulta inesperada: ${sql}`);
  }, { record: async () => { audits++; } });
  assert.deepEqual(await service.create("tenant", "user", "key", payload), detail);
  assert.deepEqual(await service.create("tenant", "user", "key", payload), detail);
  assert.equal(writes, 1);
  assert.equal(audits, 1);
  await assert.rejects(service.create("tenant", "user", "key", { ...payload, amount: "316.00" }),
    (error) => error.getResponse().code === "IDEMPOTENCY_KEY_REUSED");
  const rejecting = (settings) => expenseService(async ({ sql }) => {
    if (sql.includes("insert into idempotency_keys")) return { rows: [{ key: "new" }] };
    if (sql.includes("from expense_categories")) return { rows: settings.invalidCategory ? [] : [{ id: uuid(1) }] };
    if (sql.includes("select id from payment_methods")) return { rows: settings.invalidMethod ? [] : [{ id: uuid(5) }] };
    if (sql.includes("from tenants")) return { rows: [{ allow_future_dates: false, today: settings.today ?? "2026-11-20" }] };
    if (sql.includes("v2_is_month_closed")) return { rows: [{ closed: settings.closed ?? false }] };
    throw new Error(`Não deveria escrever: ${sql}`);
  });
  for (const [body, settings, code] of [
    [{ ...payload, amount: "0.00" }, {}, "INVALID_AMOUNT"],
    [payload, { invalidCategory: true }, "INVALID_REFERENCE"],
    [payload, { invalidMethod: true }, "INVALID_REFERENCE"],
    [payload, { today: "2026-11-01" }, "FUTURE_DATE_NOT_ALLOWED"],
    [payload, { closed: true }, "MONTH_CLOSED"],
  ]) {
    await assert.rejects(rejecting(settings).create("tenant", "user", "new", body), (error) => error.getResponse().code === code);
  }
});

test("edição e cancelamento recusam despesas de contas a pagar, canceladas e versões desatualizadas", async () => {
  for (const [overrides, code] of [
    [{ origin: "PAYABLE" }, "EXPENSE_FROM_PAYABLE"],
    [{ status: "VOIDED" }, "EXPENSE_VOIDED"],
    [{ version: 2 }, "VERSION_MISMATCH"],
  ]) {
    const service = expenseService(async ({ sql }) => {
      if (sql.includes("from expenses where")) return { rows: [{ ...detail, occurred_on: detail.occurredOn, category_id: uuid(1), ...overrides }] };
      throw new Error(`Não deveria escrever: ${sql}`);
    });
    await assert.rejects(service.update("tenant", "user", uuid(2), { version: 1, description: "Nova" }),
      (error) => error.getResponse().code === code);
    await assert.rejects(service.void("tenant", "user", uuid(2), { version: 1, reason: "Duplicada" }),
      (error) => error.getResponse().code === code);
  }
});

test("edição verifica mês antigo e novo e cancelamento preserva anexos", async () => {
  let closedDate;
  let writeSql;
  const service = expenseService(async ({ sql, parameters }) => {
    if (sql.includes("from expenses where")) return { rows: [{
      ...detail, occurred_on: detail.occurredOn, category_id: uuid(1),
    }] };
    if (sql.includes(" as item") && sql.includes("from expenses e")) {
      return { rows: [{ item: { ...detail, isMonthClosed: closedDate === detail.occurredOn } }] };
    }
    if (sql.includes("from expense_categories")) return { rows: [{ id: uuid(1) }] };
    if (sql.includes("from tenants")) return { rows: [{ allow_future_dates: false, today: "2026-12-30" }] };
    if (sql.includes("v2_is_month_closed")) return { rows: [{ closed: parameters[1] === closedDate }] };
    if (sql.includes("update expenses")) { writeSql = sql; return { rows: [{ id: uuid(2) }] }; }
    throw new Error(`Consulta inesperada: ${sql}`);
  });
  for (const date of ["2026-11-12", "2026-12-01"]) {
    closedDate = date;
    await assert.rejects(service.update("tenant", "user", uuid(2), { version: 1, occurredOn: "2026-12-01" }),
      (error) => error.getResponse().code === "MONTH_CLOSED");
  }
  closedDate = detail.occurredOn;
  await assert.rejects(service.void("tenant", "user", uuid(2), { version: 1, reason: "Duplicada" }),
    (error) => error.getResponse().code === "MONTH_CLOSED");
  closedDate = null;
  await service.void("tenant", "user", uuid(2), { version: 1, reason: "Duplicada" });
  assert.match(writeSql, /voided_at = now\(\)/);
  assert.doesNotMatch(writeSql, /delete|attachments/i);
});

test("mês fechado permite metadados e comprovantes, mas protege valor, data, categoria e meio de pagamento", async () => {
  let writes = 0;
  const audits = [];
  const confirmed = [];
  const closedDetail = { ...detail, isMonthClosed: true, category: null };
  const service = expenseService(async ({ sql, parameters }) => {
    if (sql.includes("from expenses where")) return { rows: [{
      ...detail, occurred_on: detail.occurredOn, category_id: null,
    }] };
    if (sql.includes(" as item") && sql.includes("from expenses e")) return { rows: [{ item: closedDetail }] };
    if (sql.includes("::numeric is distinct from")) return { rows: [{ changed: Number(parameters[0]) !== Number(parameters[1]) }] };
    if (sql.includes("update expenses")) { writes++; return { rows: [{ id: uuid(2) }] }; }
    throw new Error(`Consulta inesperada: ${sql}`);
  }, { record: async (_trx, record) => { audits.push(record); } }, {
    confirmExpenseAttachments: async (_trx, _tenant, _user, _expense, ids) => { confirmed.push(ids); },
  });

  await service.update("tenant", "user", uuid(2), {
    version: 1, description: "Corrigida", notes: "Observação", attachmentIds: [uuid(3)],
    amount: "315.5", occurredOn: detail.occurredOn,
  });
  assert.equal(writes, 1);
  assert.deepEqual(confirmed, [[uuid(3)]]);
  assert.equal(audits[0].action, "EXPENSE_UPDATED");
  assert.equal(audits[0].before.isMonthClosed, true);

  for (const change of [
    { amount: "316.00" }, { occurredOn: "2026-11-13" }, { categoryId: uuid(1) }, { paymentMethodId: uuid(5) },
  ]) {
    await assert.rejects(service.update("tenant", "user", uuid(2), { version: 1, notes: "Não deve salvar", ...change }),
      (error) => error.getResponse().code === "MONTH_CLOSED");
  }
  assert.equal(writes, 1);
  assert.equal(audits.length, 1);
});

test("edição grava o meio de pagamento, valida apenas quando muda e mantém despesas antigas sem meio", async () => {
  const writes = [];
  let methodLookups = 0;
  let activeMethod = true;
  const service = expenseService(async ({ sql, parameters }) => {
    if (sql.includes("from expenses where")) return { rows: [{
      ...detail, occurred_on: detail.occurredOn, category_id: uuid(1), payment_method_id: null,
    }] };
    if (sql.includes(" as item") && sql.includes("from expenses e")) return { rows: [{ item: { ...detail, paymentMethod: null } }] };
    if (sql.includes("from expense_categories")) return { rows: [{ id: uuid(1) }] };
    if (sql.includes("select id from payment_methods")) { methodLookups++; return { rows: activeMethod ? [{ id: uuid(5) }] : [] }; }
    if (sql.includes("from tenants")) return { rows: [{ allow_future_dates: false, today: "2026-11-20" }] };
    if (sql.includes("v2_is_month_closed")) return { rows: [{ closed: false }] };
    if (sql.includes("update expenses")) { writes.push({ sql, parameters }); return { rows: [{ id: uuid(2) }] }; }
    throw new Error(`Consulta inesperada: ${sql}`);
  });

  // Despesa antiga ("não informado") pode ser editada sem informar o meio
  await service.update("tenant", "user", uuid(2), { version: 1, description: "Água da sede" });
  assert.equal(methodLookups, 0);
  assert.match(writes[0].sql, /payment_method_id = \$\d+::uuid/);
  assert.ok(writes[0].parameters.includes(null));

  await service.update("tenant", "user", uuid(2), { version: 1, paymentMethodId: uuid(5) });
  assert.equal(methodLookups, 1);
  assert.ok(writes[1].parameters.includes(uuid(5)));

  activeMethod = false;
  await assert.rejects(service.update("tenant", "user", uuid(2), { version: 1, paymentMethodId: uuid(6) }),
    (error) => error.getResponse().code === "INVALID_REFERENCE");
  assert.equal(writes.length, 2);
});

test("assinaturas de arquivos e confirmação recusam anexos forjados ou de outros usuários", async () => {
  assert.equal(validAttachmentSignature("application/pdf", Buffer.from("%PDF-1.7")), true);
  assert.equal(validAttachmentSignature("application/pdf", Buffer.from("MZ executável")), false);
  assert.equal(validAttachmentSignature("image/png", Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])), true);
  assert.equal(validAttachmentSignature("image/jpeg", Buffer.from([255, 216, 255])), true);
  assert.equal(validAttachmentSignature("image/webp", Buffer.from("RIFF1234WEBP")), true);
  assert.equal(validAttachmentSignature("image/heic", Buffer.from("0000ftypheic")), true);
  let updateCount = 0;
  let validOwner = true;
  let file = Buffer.from("%PDF-1.7");
  const service = new AttachmentsService(transactionsWith(async ({ sql }) => {
    if (sql.includes("attachment_max_files")) return { rows: [{ max_files: 2, max_mb: 10, current_count: "0" }] };
    if (sql.includes("select id, path")) return { rows: validOwner ? [{
      id: uuid(3), path: "tenants/tenant/file.pdf", name: "file.pdf", mime_type: "application/pdf", size_bytes: 8,
    }] : [] };
    if (sql.includes("update attachments")) { updateCount++; return { rows: [] }; }
    throw new Error(`Consulta inesperada: ${sql}`);
  }), { record: async () => {} });
  service.assertPrivateBucket = async () => {};
  service.storage = {
    info: async () => ({ data: { size: 8, contentType: "application/pdf" }, error: null }),
    download: async () => ({ data: new Blob([file]), error: null }),
  };
  const trx = { getExecutor: () => executorWith(async ({ sql }) => {
    if (sql.includes("attachment_max_files")) return { rows: [{ max_files: 2, max_mb: 10, current_count: "0" }] };
    if (sql.includes("select id, path")) return { rows: validOwner ? [{
      id: uuid(3), path: "tenants/tenant/file.pdf", name: "file.pdf", mime_type: "application/pdf", size_bytes: 8,
    }] : [] };
    if (sql.includes("update attachments")) { updateCount++; return { rows: [] }; }
    throw new Error(`Consulta inesperada: ${sql}`);
  }) };
  await service.confirmExpenseAttachments(trx, "tenant", "user", uuid(2), [uuid(3)]);
  assert.equal(updateCount, 1);
  service.storage.info = async () => ({ data: { size: 8, contentType: "text/html" }, error: null });
  await assert.rejects(service.confirmExpenseAttachments(trx, "tenant", "user", uuid(2), [uuid(3)]),
    (error) => error.getResponse().code === "ATTACHMENT_INVALID");
  service.storage.info = async () => ({ data: { size: 8, contentType: "application/pdf" }, error: null });
  file = Buffer.from("MZ-12345");
  await assert.rejects(service.confirmExpenseAttachments(trx, "tenant", "user", uuid(2), [uuid(3)]),
    (error) => error.getResponse().code === "ATTACHMENT_INVALID");
  validOwner = false;
  await assert.rejects(service.confirmExpenseAttachments(trx, "tenant", "user", uuid(2), [uuid(3)]),
    (error) => error.getResponse().code === "ATTACHMENT_INVALID");
  assert.equal(updateCount, 1);
});

test("upload usa bucket privado, respeita tamanho da igreja e não permite extensão incompatível", async () => {
  let inserted;
  const service = new AttachmentsService(transactionsWith(async ({ sql, parameters }) => {
    if (sql.includes("select attachment_max_mb")) return { rows: [{ attachment_max_mb: 1 }] };
    if (sql.includes("insert into attachments")) { inserted = parameters; return { rows: [] }; }
    throw new Error(`Consulta inesperada: ${sql}`);
  }), { record: async () => {} });
  service.assertPrivateBucket = async () => {};
  service.storage = {
    createSignedUploadUrl: async (path, options) => {
      assert.deepEqual(options, { upsert: false });
      return { data: { signedUrl: "https://example.test/upload", token: "token", path }, error: null };
    },
  };
  const upload = await service.createUpload("tenant", "user", {
    purpose: "EXPENSE", fileName: "../../comprovante.pdf", mimeType: "application/pdf", sizeBytes: 1234,
  });
  assert.equal(upload.expiresIn, 7200);
  assert.equal(upload.uploadToken, "token");
  assert.match(upload.path, /^tenants\/tenant\/\d{4}\/[^/]+$/);
  assert.equal(inserted[1], "tenant");
  await assert.rejects(service.createUpload("tenant", "user", {
    purpose: "EXPENSE", fileName: "comprovante.exe", mimeType: "application/pdf", sizeBytes: 10,
  }), (error) => error.getResponse().code === "ATTACHMENT_INVALID");
  await assert.rejects(service.createUpload("tenant", "user", {
    purpose: "EXPENSE", fileName: "comprovante.pdf", mimeType: "application/pdf", sizeBytes: 1048577,
  }), (error) => error.getResponse().code === "ATTACHMENT_TOO_LARGE");
});

test("remoção de comprovante respeita origem do pagamento e status da despesa", async () => {
  for (const [expense, code] of [
    [{ origin: "PAYABLE", status: "ACTIVE" }, "EXPENSE_FROM_PAYABLE"],
    [{ origin: "MANUAL", status: "VOIDED" }, "EXPENSE_VOIDED"],
  ]) {
    const service = new AttachmentsService(transactionsWith(async ({ sql }) => {
      if (sql.includes("select expense_id from attachments")) return { rows: [{ expense_id: uuid(2) }] };
      if (sql.includes("from expenses")) return { rows: [expense] };
      throw new Error(`Não deveria remover: ${sql}`);
    }), { record: async () => {} });
    await assert.rejects(service.remove("tenant", "user", uuid(3)),
      (error) => error.getResponse().code === code);
  }
});

test("remoção lógica de comprovante de despesa ativa é auditada", async () => {
  const audits = [];
  const service = new AttachmentsService(transactionsWith(async ({ sql }) => {
    if (sql.includes("select expense_id from attachments")) return { rows: [{ expense_id: uuid(2) }] };
    if (sql.includes("from expenses")) return { rows: [{ origin: "MANUAL", status: "ACTIVE" }] };
    if (sql.includes("update attachments")) {
      assert.match(sql, /status = 'REMOVED'/);
      return { rows: [{ id: uuid(3) }] };
    }
    throw new Error(`Consulta inesperada: ${sql}`);
  }), { record: async (_trx, record) => { audits.push(record); } });
  await service.remove("tenant", "user", uuid(3));
  assert.deepEqual(audits, [{
    action: "ATTACHMENT_REMOVED", entity: "attachment", entityId: uuid(3), before: { expenseId: uuid(2) },
  }]);
});

test("limpeza remove somente upload expirado sem dono e não exclui registro se storage falhar", async () => {
  let deleted = 0;
  let row = { id: uuid(3), tenant_id: uuid(1), path: `tenants/${uuid(1)}/2026/file.pdf` };
  const executor = executorWith(async ({ sql, parameters }) => {
    if (sql.includes("select id, tenant_id, path")) {
      assert.match(sql, /created_at < now\(\) - interval '24 hours'/);
      assert.match(sql, /for update skip locked/);
      assert.match(sql, /expense_id is null/);
      return { rows: row ? [row] : [] };
    }
    if (sql.includes("delete from attachments")) {
      assert.deepEqual(parameters, [uuid(3), uuid(1)]);
      deleted++;
      return { rows: [{ id: uuid(3) }] };
    }
    throw new Error(`Consulta inesperada: ${sql}`);
  });
  const cleanup = new AttachmentsCleanupService();
  cleanup.database = { transaction: () => ({ execute: async (callback) => callback({ getExecutor: () => executor }) }) };
  const paths = [];
  assert.equal(await cleanup.cleanNext({ remove: async (items) => { paths.push(items); return { error: null }; } }), true);
  assert.deepEqual(paths, [[row.path]]);
  assert.equal(deleted, 1);
  await assert.rejects(cleanup.cleanNext({ remove: async () => ({ error: { message: "erro" } }) }), /Falha ao remover/);
  assert.equal(deleted, 1);
  row = { ...row, path: "tenants/other/file.pdf" };
  await assert.rejects(cleanup.cleanNext({ remove: async () => { throw new Error("Não deveria remover"); } }), /Caminho/);
  row = null;
  assert.equal(await cleanup.cleanNext({ remove: async () => ({ error: null }) }), false);
});

test("relatório exibe valores desconhecidos, saldos negativos e subtotais exatos", async () => {
  const data = {
    name: "Igreja", document: null, timezone: "America/Sao_Paulo", display_name: "Tesoureiro",
    opening_source: null, opening: null, income: "0.00", expense: "0.30", balance: "-0.30",
    cash_on_hand: null, final_balance: null, accumulated: null, closed: false, previous_invalid: false,
    income_by_category: {}, income_by_kind: {},
    expenses: [
      { date: "2026-11-01", description: "A", notes: null, category: "Serviços", amount: "0.10" },
      { date: "2026-11-30", description: "B", notes: null, category: "Serviços", amount: "0.20" },
    ],
  };
  const doc = expenseReportDocument(data, 2026, 11, "Tesoureiro", new Date("2026-11-25T12:00:00Z"), null);
  const text = JSON.stringify(doc);
  assert.match(text, /Não definida/);
  assert.match(text, /Não informado/);
  assert.match(text, /-R\$ 0,30/);
  assert.match(text, /R\$ 0,30/);
  assert.match(text, /01\/11\/2026/);
  assert.match(text, /30\/11\/2026/);
  const sections = doc.content.map((section) => JSON.stringify(section));
  const expensesIndex = sections.findIndex((section) => section.includes("Despesas por categoria"));
  const summaryIndex = sections.findIndex((section) => section.includes("RESUMO DO MÊS"));
  const incomeIndex = sections.findIndex((section) => section.includes("POR CATEGORIA"));
  const treasuryIndex = sections.findIndex((section) => section.includes("1º Tesoureiro(a)"));
  const councilIndex = sections.findIndex((section) => section.includes("Conselho Fiscal 1"));
  assert.ok(expensesIndex >= 0 && expensesIndex < summaryIndex);
  assert.ok(summaryIndex < incomeIndex && incomeIndex < treasuryIndex && treasuryIndex < councilIndex);
  assert.match(sections[treasuryIndex], /2º Tesoureiro\(a\)/);
  for (const member of [1, 2, 3, 4, 5]) assert.match(text, new RegExp(`Conselho Fiscal ${member}`));
  const empty = expenseReportDocument({ ...data, expenses: [] }, 2026, 11, "Tesoureiro", new Date(), null);
  assert.match(JSON.stringify(empty), /Sem despesas no período/);
  const emptySections = empty.content.map((section) => JSON.stringify(section));
  assert.ok(emptySections.findIndex((section) => section.includes("Sem despesas no período")) <
    emptySections.findIndex((section) => section.includes("RESUMO DO MÊS")));
  const report = new ExpensesReportService(transactionsWith(async ({ sql }) => {
    assert.match(sql, /e\.status = 'ACTIVE'/);
    assert.match(sql, /e\.occurred_on >= b\.first_day and e\.occurred_on < b\.next_month/);
    assert.match(sql, /closing_snapshot->>'accumulated'/);
    return { rows: [data] };
  }), { getForReport: async () => null });
  const pdf = await report.generate("tenant", { userId: "user", email: "user@example.test" }, { year: 2026, month: 11 });
  assert.equal(pdf.subarray(0, 5).toString(), "%PDF-");
  const invalid = new ExpensesReportService(transactionsWith(async () => ({
    rows: [{ ...data, closed: true, opening: null }],
  })), { getForReport: async () => null });
  await assert.rejects(invalid.generate("tenant", { userId: "user" }, { year: 2026, month: 11 }),
    (error) => error.getResponse().code === "EXPENSE_REPORT_UNAVAILABLE");
});
