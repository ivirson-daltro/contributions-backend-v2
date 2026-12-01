const assert = require("node:assert/strict");
const { test } = require("node:test");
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
const { ClosingsService, toOverview } = require("../dist/modules/closings/closings.service");
const { ClosingsController } = require("../dist/modules/closings/closings.controller");
const {
  periodParamsSchema, setOpeningBalanceSchema, reopenMonthSchema, weekParamsSchema, setCashOnHandSchema, cashTransferSchema,
} = require("../dist/modules/closings/closings.dto");
const { REQUIRED_PERMISSIONS_KEY } = require("../dist/common/authorization/require-permissions.decorator");
const { ROLE_PERMISSIONS } = require("../dist/common/authorization/permissions");

const period = { year: 2026, month: 11 };
const baseRow = {
  today: "2026-11-12", is_current: true, is_future: false,
  closed_at: null, closed_by: null, reopened_at: null, reopen_reason: null,
  opening: "42350.00", opening_source: "CARRIED_OVER", adjustment_reason: null, inherited: false,
  income: "28450.00", income_count: 120, expense: "18320.00", expense_count: 30, cash_on_hand: "0",
  income_by_category: { OFFERING: "8500.00", TITHE: "21800.00" }, overdue: 2,
  any_earlier: true, previous_closed: true, later_closed: [], cascade_reopen: false, history: [],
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

function serviceWith(row, { roles = ["TENANT_ADMIN"], audits = [], queries = [] } = {}) {
  const executor = executorWith(async (query) => {
    queries.push(query.sql);
    if (query.sql.includes("with p as")) return { rows: [typeof row === "function" ? row(queries) : row] };
    if (query.sql.includes("returning closing_snapshot as snapshot")) {
      return { rows: [{ snapshot: { opening: 42350, income: 28450, expense: 18320, balance: 10130, accumulated: 52480 } }] };
    }
    if (query.sql.includes("returning prior.closing_snapshot")) return { rows: [{ snapshot: { accumulated: 1 } }] };
    if (query.sql.includes("'CARRIED_OVER')\n      on conflict")) return { rows: [{ id: "x", previous: null }] };
    return { rows: [] };
  });
  const transactions = { withTenantTx: async (_context, callback) => callback({ getExecutor: () => executor }) };
  const audit = { record: async (_trx, record) => { audits.push(record); } };
  const context = { current: () => ({ roles, membershipId: "00000000-0000-4000-8000-000000000001" }) };
  return new ClosingsService(transactions, audit, context);
}

test("valida contratos e permissões do fechamento mensal", () => {
  assert.equal(periodParamsSchema.safeParse({ year: "2026", month: "11" }).success, true);
  assert.equal(periodParamsSchema.safeParse({ year: "2026", month: "13" }).success, false);
  assert.equal(setOpeningBalanceSchema.safeParse({ amount: "42350.00" }).success, true);
  assert.equal(setOpeningBalanceSchema.safeParse({ amount: "-10.5", reason: "Conferência" }).success, true);
  assert.equal(setOpeningBalanceSchema.safeParse({ amount: "1.001" }).success, false);
  assert.equal(reopenMonthSchema.safeParse({ reason: "erro" }).success, false);
  assert.equal(reopenMonthSchema.safeParse({ reason: "Revisar lançamento", cascade: true }).success, true);
  assert.equal(weekParamsSchema.safeParse({ year: "2026", month: "11", weekStart: "2026-11-02" }).success, true);
  assert.equal(weekParamsSchema.safeParse({ year: "2026", month: "11", weekStart: "02/11/2026" }).success, false);
  assert.equal(setCashOnHandSchema.safeParse({ amount: "350.5", notes: null }).success, true);
  assert.equal(setCashOnHandSchema.safeParse({ amount: "-1" }).success, false);
  const transfer = { direction: "DEPOSIT", occurredOn: "2026-11-09", amount: "350.00" };
  assert.equal(cashTransferSchema.safeParse(transfer).success, true);
  assert.equal(cashTransferSchema.safeParse({ ...transfer, direction: "WITHDRAWAL", notes: null }).success, true);
  for (const invalid of [{ direction: "TRANSFER" }, { amount: "0.00" }, { amount: "-5" }, { occurredOn: "09/11/2026" }]) {
    assert.equal(cashTransferSchema.safeParse({ ...transfer, ...invalid }).success, false);
  }
  for (const [method, permission] of [
    ["current", "month:read"], ["get", "month:read"], ["setOpening", "month:set-opening-balance"],
    ["close", "month:close"], ["reopen", "month:reopen"],
    ["setCashOnHand", "month:set-cash-on-hand"], ["removeCashOnHand", "month:set-cash-on-hand"],
    ["createTransfer", "month:set-cash-on-hand"], ["updateTransfer", "month:set-cash-on-hand"], ["removeTransfer", "month:set-cash-on-hand"],
  ]) {
    assert.deepEqual(Reflect.getMetadata(REQUIRED_PERMISSIONS_KEY, ClosingsController.prototype[method]), [permission]);
  }
  assert.ok(ROLE_PERMISSIONS.FISCAL.includes("month:read"));
  assert.ok(!ROLE_PERMISSIONS.SECRETARY.includes("month:read"));
});

test("resumo calcula saldo do mês e acumulado sem presumir abertura zero", () => {
  const open = toOverview(period, baseRow);
  assert.equal(open.status, "OPEN");
  assert.equal(open.totals.balance, "10130.00");
  assert.equal(open.totals.accumulated, "52480.00");
  assert.deepEqual(open.opening.inheritedFrom, { year: 2026, month: 10 });
  assert.deepEqual(open.incomeByCategory.map((item) => item.category), ["TITHE", "OFFERING"]);
  assert.equal(open.canClose, true);

  const first = toOverview(period, { ...baseRow, opening: null, opening_source: null, any_earlier: false, previous_closed: false });
  assert.equal(first.checks.firstPeriod, true);
  assert.equal(first.totals.accumulated, null);
  assert.deepEqual(first.closeBlockers, ["OPENING_UNDEFINED"]);

  const gap = toOverview({ year: 2026, month: 1 }, { ...baseRow, previous_closed: false });
  assert.deepEqual(gap.checks.previousMonth, { year: 2025, month: 12, closed: false, required: true });
  assert.ok(gap.closeBlockers.includes("PREVIOUS_MONTH_OPEN"));
});

test("saldo em mãos calculado é parte do acumulado e a conferência mostra a diferença", () => {
  const cash = { opening_cash: "100.00", cash_in: "850.00", cash_out: "120.00", deposits: "500.00", withdrawals: "40.00", cash_on_hand: "370.00" };
  const weeks = [
    { start: "2026-11-02", end: "2026-11-08", amount: "365", expected: "370.00", notes: null, updatedAt: null, updatedBy: null, isFuture: false },
    { start: "2026-11-09", end: "2026-11-15", amount: null, expected: "370.00", notes: null, updatedAt: null, updatedBy: null, isFuture: false },
    { start: "2026-11-16", end: "2026-11-22", amount: null, expected: null, notes: null, updatedAt: null, updatedBy: null, isFuture: true },
  ];
  const open = toOverview(period, { ...baseRow, cash, cash_weeks: weeks });
  // Acumulado não soma o dinheiro em mãos de novo: ele já está nas entradas
  assert.equal(open.totals.accumulated, "52480.00");
  assert.equal(open.totals.cashOnHand, "370.00");
  assert.equal(open.totals.bank, "52110.00");
  assert.equal(open.opening.cash, "100.00");
  assert.deepEqual(open.cashOnHand, {
    legacy: false, opening: "100.00", cashIn: "850.00", cashOut: "120.00", deposits: "500.00", withdrawals: "40.00",
    total: "370.00", informedWeeks: 1,
    weeks: [
      { ...weeks[0], amount: "365.00", difference: "-5.00" },
      { ...weeks[1], difference: null },
      { ...weeks[2], difference: null },
    ],
  });

  // Fechamento antigo: só o total em mãos (que o acumulado gravado já somava); sem banco nem composição
  const legacy = toOverview(period, {
    ...baseRow, closed_at: "2026-11-30T21:00:00Z", cash: { cash_on_hand: "50.00" }, accumulated_snapshot: "52530.00", cash_weeks: weeks,
  });
  assert.equal(legacy.cashOnHand.legacy, true);
  assert.equal(legacy.totals.accumulated, "52530.00");
  assert.equal(legacy.totals.bank, null);
  assert.equal(legacy.cashOnHand.weeks[0].expected, null);
  assert.equal(legacy.cashOnHand.weeks[0].difference, null);

  const closed = toOverview(period, { ...baseRow, closed_at: "2026-11-30T21:00:00Z", cash, accumulated_snapshot: "52480.00" });
  assert.equal(closed.cashOnHand.legacy, false);
  assert.equal(closed.totals.bank, "52110.00");
});

test("fechamento grava foto, audita e encadeia a abertura do mês seguinte", async () => {
  const audits = [];
  const queries = [];
  await serviceWith(baseRow, { audits, queries }).close("t", "u", period);
  assert.ok(queries.some((sql) => sql.includes("for update")));
  assert.ok(queries.some((sql) => sql.includes("v2_month_snapshot")));
  assert.deepEqual(audits.map((item) => [item.action, item.entityId]), [
    ["MONTH_CLOSED", "2026-11"], ["OPENING_CARRIED_OVER", "2026-12"],
  ]);
  assert.equal(audits[1].after.amount, "52480.00");
  assert.equal(audits[1].source, "SYSTEM");
});

test("fechamento é bloqueado sem abertura, com mês anterior aberto ou mês futuro", async () => {
  await assert.rejects(serviceWith({ ...baseRow, opening: null, opening_source: null }).close("t", "u", period),
    (error) => error.getResponse().code === "OPENING_UNDEFINED");
  await assert.rejects(serviceWith({ ...baseRow, previous_closed: false }).close("t", "u", period),
    (error) => error.getStatus() === 409 && error.getResponse().code === "PREVIOUS_MONTH_OPEN");
  await assert.rejects(serviceWith({ ...baseRow, is_future: true, is_current: false }).close("t", "u", period),
    (error) => error.getResponse().code === "MONTH_IN_FUTURE");
});

test("ajuste de abertura exige motivo e marca origem ajustada", async () => {
  await assert.rejects(serviceWith(baseRow).setOpening("t", "u", period, { amount: "100.00" }),
    (error) => error.getResponse().code === "REASON_REQUIRED");
  const audits = [];
  await serviceWith(baseRow, { audits }).setOpening("t", "u", period, { amount: "42350", reason: "Conferência com a tesouraria" });
  assert.equal(audits[0].action, "OPENING_ADJUSTED");
  assert.deepEqual(audits[0].after, { amount: "42350.00", cash: "0.00", source: "ADJUSTED" });
  const cashAudits = [];
  await serviceWith({ ...baseRow, cash: { opening_cash: "120.00" } }, { audits: cashAudits })
    .setOpening("t", "u", period, { amount: "42350", reason: "Conferência com a tesouraria" });
  assert.equal(cashAudits[0].after.cash, "120.00", "sem informar a parte em mãos, mantém a atual");
  const splitAudits = [];
  await serviceWith(baseRow, { audits: splitAudits })
    .setOpening("t", "u", period, { amount: "42350", cash: "350.5", reason: "Conferência com a tesouraria" });
  assert.deepEqual(splitAudits[0].before, { amount: "42350.00", cash: "0.00", source: "CARRIED_OVER" });
  assert.equal(splitAudits[0].after.cash, "350.50");

  const firstAudits = [];
  await serviceWith({ ...baseRow, opening: null, opening_source: null, any_earlier: false, previous_closed: false }, { audits: firstAudits })
    .setOpening("t", "u", period, { amount: "1000.00" });
  assert.equal(firstAudits[0].action, "OPENING_SET");
  assert.equal(firstAudits[0].after.source, "MANUAL");

  await assert.rejects(serviceWith({ ...baseRow, closed_at: "2026-11-30T21:00:00Z" }).setOpening("t", "u", period, { amount: "1.00", reason: "Ajuste tardio" }),
    (error) => error.getResponse().code === "MONTH_CLOSED");
});

test("reabertura exige cascata habilitada e perfil administrador quando há meses posteriores fechados", async () => {
  const closedRow = { ...baseRow, closed_at: "2026-10-31T21:42:00Z", later_closed: [{ year: 2026, month: 12 }] };
  await assert.rejects(serviceWith(closedRow).reopen("t", "u", period, { reason: "Revisar lançamento" }),
    (error) => error.getResponse().code === "LATER_MONTH_CLOSED");
  await assert.rejects(serviceWith(closedRow).reopen("t", "u", period, { reason: "Revisar lançamento", cascade: true }),
    (error) => error.getStatus() === 403);
  await assert.rejects(
    serviceWith({ ...closedRow, cascade_reopen: true }, { roles: ["TREASURER"] }).reopen("t", "u", period, { reason: "Revisar lançamento", cascade: true }),
    (error) => error.getResponse().code === "CASCADE_REOPEN_NOT_ALLOWED");
  const audits = [];
  await serviceWith({ ...closedRow, cascade_reopen: true }, { audits }).reopen("t", "u", period, { reason: "Revisar lançamento", cascade: true });
  assert.deepEqual(audits.map((item) => item.entityId), ["2026-12", "2026-11"]);
  assert.ok(audits.every((item) => item.action === "MONTH_REOPENED" && item.reason === "Revisar lançamento"));

  await assert.rejects(serviceWith(baseRow).reopen("t", "u", period, { reason: "Revisar lançamento" }),
    (error) => error.getResponse().code === "MONTH_NOT_CLOSED");
});

test("ciclo real no Postgres: abertura manual, fechamento, encadeamento, travas e reabertura em cascata", async () => {
  const { readFileSync } = require("node:fs");
  const { join } = require("node:path");
  const { PGlite } = require("@electric-sql/pglite");
  const migrations = join(__dirname, "..", "supabase", "migrations");
  const cashMigration = readFileSync(join(migrations, "20261112150000_monthly_cash_on_hand.sql"), "utf8");
  const snapshotFn = /create function v2_month_snapshot\([\s\S]*?\n\$\$;/.exec(cashMigration)[0];
  const guardFn = /create or replace function v2_guard_closed_opening\(\)[\s\S]*?end \$\$;/.exec(cashMigration)[0];
  const db = new PGlite();
  await db.exec(`
    create table tenants (id uuid primary key, timezone text not null);
    create table tenant_settings (tenant_id uuid primary key, cascade_reopen boolean not null default false,
      week_starts_on int not null default 1);
    create table contributions (tenant_id uuid, amount numeric(14,2), occurred_on date, status text default 'ACTIVE',
      category_snapshot text, kind_snapshot text);
    create table expenses (tenant_id uuid, amount numeric(14,2), occurred_on date, status text default 'ACTIVE', category_id uuid,
      kind_snapshot text);
    create table payable_occurrences (tenant_id uuid, status text, due_date date);
    create table tenant_memberships (id uuid primary key, tenant_id uuid, user_id uuid);
    create table user_profiles (user_id uuid primary key, display_name text);
    create table audit_log (tenant_id uuid, created_at timestamptz default clock_timestamp(), actor_user_id uuid,
      action text, entity text, entity_id text, "after" jsonb, reason text, source text default 'APP');
    create table monthly_balances (
      id uuid primary key default gen_random_uuid(), tenant_id uuid not null, year int not null, month int not null,
      opening_balance numeric(14,2) not null default 0,
      opening_source text not null default 'MANUAL' check (opening_source in ('MANUAL','CARRIED_OVER','ADJUSTED')),
      adjustment_reason text, notes text, closed_at timestamptz, closed_by_membership_id uuid, closing_snapshot jsonb,
      reopened_at timestamptz, reopened_by uuid, reopen_reason text, cash_on_hand numeric(14,2),
      created_at timestamptz default now(), updated_at timestamptz default now(),
      constraint monthly_balances_period_uk unique (tenant_id, year, month),
      constraint monthly_balances_closed_ck check ((closed_at is null) = (closing_snapshot is null)));
    create function v2_guard_bypassed() returns boolean language sql stable as $$ select false $$;
  `);
  await db.exec(snapshotFn);
  await db.exec(guardFn);
  await db.exec("create trigger guard before update on monthly_balances for each row execute function v2_guard_closed_opening()");
  await db.exec(`
    create function app_user_id() returns uuid language sql stable as $$ select null::uuid $$;
    create function app_tenant_id() returns uuid language sql stable as $$ select null::uuid $$;
    create function v2_touch_updated_at() returns trigger language plpgsql as $$ begin new.updated_at = now(); return new; end $$;
    alter table monthly_balances add column cash_on_hand_notes text, add column cash_on_hand_by uuid,
      add column cash_on_hand_at timestamptz;
  `);
  const weeklyMigration = readFileSync(join(migrations, "20261130100000_weekly_cash_on_hand.sql"), "utf8")
    .replace(/alter table cash_on_hand_entries enable[\s\S]*?from anon, authenticated;\n/, "")
    .replace(/references tenants\(id\)/, "");
  await db.exec(weeklyMigration);
  const transfersMigration = readFileSync(join(migrations, "20261130140000_cash_transfers.sql"), "utf8")
    .replace(/alter table cash_transfers enable[\s\S]*?from anon, authenticated;\n/, "")
    .replace(/references tenants\(id\)/, "");
  await db.exec(transfersMigration);
  const calculatedMigration = readFileSync(join(migrations, "20261130160000_calculated_cash_on_hand.sql"), "utf8")
    .replace(/^(revoke|grant) [\s\S]*?;\n/gm, "");
  await db.exec(calculatedMigration);

  const tenant = "00000000-0000-4000-8000-000000000001";
  const user = "00000000-0000-4000-8000-000000000003";
  const membership = "00000000-0000-4000-8000-000000000005";
  await db.query("insert into tenants values ($1,'UTC')", [tenant]);
  await db.query("insert into tenant_settings values ($1,true)", [tenant]);
  await db.query("insert into tenant_memberships values ($1,$2,$3)", [membership, tenant, user]);
  await db.query("insert into user_profiles values ($1,'Ana Martins')", [user]);
  await db.query(`insert into contributions (tenant_id, amount, occurred_on, category_snapshot, kind_snapshot) values
    ($1, 1000, '2026-09-05', 'TITHE', 'PIX'), ($1, 300, '2026-09-06', 'OFFERING', 'CASH'),
    ($1, 999, '2026-09-07', 'TITHE', 'PIX'), ($1, 500, '2026-10-02', 'TITHE', 'PIX')`, [tenant]);
  await db.query("update contributions set status = 'VOIDED' where amount = 999");
  await db.query(`insert into expenses (tenant_id, amount, occurred_on, kind_snapshot) values
    ($1, 200, '2026-09-10', null), ($1, 50, '2026-10-03', 'PIX'), ($1, 40, '2026-10-10', 'CASH')`, [tenant]);
  await db.query("insert into payable_occurrences values ($1,'OPEN','2026-09-20'),($1,'PAID','2026-09-21')", [tenant]);

  const kysely = new Kysely({ dialect: new PostgresDialect({ pool: {} }) });
  const base = kysely.getExecutor();
  const executor = (conn) => new Proxy(base, {
    get(target, prop) {
      if (prop === "executeQuery") return async (compiled) => conn.query(compiled.sql, [...compiled.parameters]);
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const transactions = { withTenantTx: async (_context, callback) => db.transaction((tx) => callback({ getExecutor: () => executor(tx) })) };
  const audit = { record: async (trx, record) => {
    await trx.getExecutor().executeQuery({ sql: `insert into audit_log (tenant_id, actor_user_id, action, entity, entity_id, "after", reason, source)
      values ($1,$2,$3,$4,$5,$6,$7,$8)`, parameters: [tenant, user, record.action, record.entity, record.entityId,
      record.after === undefined ? null : JSON.stringify(record.after), record.reason ?? null, record.source ?? "APP"] });
  } };
  const context = { current: () => ({ roles: ["TENANT_ADMIN"], membershipId: membership }) };
  const service = new ClosingsService(transactions, audit, context);
  const sep = { year: 2026, month: 9 };
  const oct = { year: 2026, month: 10 };

  const empty = await service.overview(tenant, user, sep);
  assert.equal(empty.checks.firstPeriod, true);
  assert.equal(empty.opening.amount, null);
  assert.deepEqual(empty.closeBlockers, ["OPENING_UNDEFINED"]);

  await service.setOpening(tenant, user, sep, { amount: "100.00" });
  const closed = await service.close(tenant, user, sep);
  assert.equal(closed.status, "CLOSED");
  assert.equal(closed.closed.by, "Ana Martins");
  // R$ 300 das contribuições em dinheiro estão nas entradas e no saldo em mãos, sem contar duas vezes
  assert.deepEqual(closed.totals, {
    income: "1300.00", incomeCount: 2, expense: "200.00", expenseCount: 1, balance: "1100.00",
    cashOnHand: "300.00", accumulated: "1200.00", bank: "900.00",
  });
  assert.deepEqual({ ...closed.cashOnHand, weeks: undefined }, {
    legacy: false, opening: "0.00", cashIn: "300.00", cashOut: "0.00", deposits: "0.00", withdrawals: "0.00",
    total: "300.00", informedWeeks: 0, weeks: undefined,
  });
  const sepRow = (await db.query("select cash_on_hand::text as cash from monthly_balances where month = 9")).rows[0];
  assert.equal(sepRow.cash, "300.00");
  assert.equal(closed.checks.overduePayables, 1);
  assert.deepEqual(closed.incomeByCategory, [{ category: "TITHE", amount: "1000.00" }, { category: "OFFERING", amount: "300.00" }]);
  assert.deepEqual(closed.history.map((item) => item.action), ["MONTH_CLOSED", "OPENING_SET"]);

  const october = await service.overview(tenant, user, oct);
  assert.equal(october.opening.amount, "1200.00");
  assert.equal(october.opening.source, "CARRIED_OVER");
  assert.equal(october.opening.cash, "300.00", "o dinheiro em mãos de setembro abre outubro");
  assert.equal(october.totals.accumulated, "1610.00");
  assert.equal(october.totals.cashOnHand, "260.00", "R$ 40 pagos em dinheiro saem do saldo em mãos");
  assert.equal(october.totals.bank, "1350.00");
  assert.equal(october.canClose, true);
  assert.equal(october.history[0].action, "OPENING_CARRIED_OVER");
  assert.equal(october.history[0].source, "SYSTEM");

  await assert.rejects(service.setOpening(tenant, user, sep, { amount: "1.00", reason: "Tentativa no mês fechado" }),
    (error) => error.getResponse().code === "MONTH_CLOSED");

  // Conferência semanal: semanas recortadas ao mês (segunda-feira); o contado não muda totais,
  // só é comparado com o saldo em mãos calculado no fim de cada semana
  assert.deepEqual(october.cashOnHand.weeks.map((week) => [week.start, week.end, week.expected]), [
    ["2026-10-01", "2026-10-04", "300.00"], ["2026-10-05", "2026-10-11", "260.00"], ["2026-10-12", "2026-10-18", "260.00"],
    ["2026-10-19", "2026-10-25", "260.00"], ["2026-10-26", "2026-10-31", "260.00"],
  ]);
  await service.setCashOnHand(tenant, user, { ...oct, weekStart: "2026-10-05" }, { amount: "260" });
  await service.setCashOnHand(tenant, user, { ...oct, weekStart: "2026-10-12" }, { amount: "15.00", notes: "Culto de domingo" });
  const withCash = await service.setCashOnHand(tenant, user, { ...oct, weekStart: "2026-10-12" }, { amount: "250.50", notes: "Culto de domingo" });
  assert.equal(withCash.cashOnHand.total, "260.00");
  assert.equal(withCash.cashOnHand.informedWeeks, 2);
  assert.deepEqual(withCash.cashOnHand.weeks.slice(1, 3).map((week) => [week.amount, week.expected, week.difference]), [
    ["260.00", "260.00", "0.00"], ["250.50", "260.00", "-9.50"],
  ]);
  assert.equal(withCash.cashOnHand.weeks[2].updatedBy, "Ana Martins");
  assert.equal(withCash.totals.accumulated, "1610.00");
  assert.deepEqual(withCash.history.slice(0, 3).map((item) => item.action),
    ["CASH_ON_HAND_UPDATED", "CASH_ON_HAND_SET", "CASH_ON_HAND_SET"]);
  await assert.rejects(service.setCashOnHand(tenant, user, { ...oct, weekStart: "2026-10-06" }, { amount: "1" }),
    (error) => error.getResponse().code === "INVALID_WEEK");
  // Mês aberto não guarda total em mãos: é calculado na leitura e gravado no fechamento
  const octRow = async () => (await db.query("select cash_on_hand::text as cash from monthly_balances where month = 10")).rows[0];
  assert.equal((await octRow()).cash, null);
  await service.setCashOnHand(tenant, user, { year: 2026, month: 11, weekStart: "2026-11-02" }, { amount: "10" });

  await service.close(tenant, user, oct);
  assert.equal((await octRow()).cash, "260.00");
  const novRow = (await db.query(`select cash_on_hand::text as cash, opening_balance::text as opening, opening_cash::text as opening_cash
    from monthly_balances where month = 11`)).rows[0];
  assert.deepEqual(novRow, { cash: null, opening: "1610.00", opening_cash: "260.00" });
  await assert.rejects(service.setCashOnHand(tenant, user, { ...oct, weekStart: "2026-10-19" }, { amount: "1" }),
    (error) => error.getResponse().code === "MONTH_CLOSED");
  await assert.rejects(db.query(`insert into cash_on_hand_entries (tenant_id, year, month, week_start, amount)
    values ($1, 2026, 10, '2026-10-19', 1)`, [tenant]), /MONTH_CLOSED/);
  assert.equal((await service.overview(tenant, user, oct)).totals.cashOnHand, "260.00");
  await assert.rejects(service.reopen(tenant, user, sep, { reason: "Revisar lançamento" }),
    (error) => error.getResponse().code === "LATER_MONTH_CLOSED");

  const reopened = await service.reopen(tenant, user, sep, { reason: "Revisar lançamento", cascade: true });
  assert.equal(reopened.status, "OPEN");
  assert.equal(reopened.reopened.reason, "Revisar lançamento");
  assert.equal((await service.overview(tenant, user, oct)).status, "OPEN");
  const removed = await service.removeCashOnHand(tenant, user, { ...oct, weekStart: "2026-10-12" });
  assert.equal(removed.cashOnHand.informedWeeks, 1);
  assert.equal(removed.cashOnHand.total, "260.00");
  assert.equal((await octRow()).cash, null, "reabrir volta o mês ao cálculo ao vivo");
  await assert.rejects(service.removeCashOnHand(tenant, user, { ...oct, weekStart: "2026-10-12" }),
    (error) => error.getResponse().code === "CASH_ENTRY_NOT_FOUND");

  // Depósitos e saques mudam onde o dinheiro está, sem mexer em entradas, saídas ou acumulado
  const beforeTransfers = await service.overview(tenant, user, oct);
  await service.createTransfer(tenant, user, oct, { direction: "DEPOSIT", occurredOn: "2026-10-06", amount: "200", notes: " Banco do bairro " });
  const withTransfers = await service.createTransfer(tenant, user, oct, { direction: "WITHDRAWAL", occurredOn: "2026-10-08", amount: "35.50" });
  assert.equal(withTransfers.cashTransfers.deposits, "200.00");
  assert.equal(withTransfers.cashTransfers.withdrawals, "35.50");
  assert.deepEqual(withTransfers.cashTransfers.items.map((item) => [item.direction, item.amount, item.occurredOn, item.notes, item.updatedBy]), [
    ["DEPOSIT", "200.00", "2026-10-06", "Banco do bairro", "Ana Martins"],
    ["WITHDRAWAL", "35.50", "2026-10-08", null, "Ana Martins"],
  ]);
  // Acumulado e saldo do mês não mudam; o dinheiro só troca de lugar entre mãos e banco
  assert.deepEqual(
    { ...withTransfers.totals, cashOnHand: undefined, bank: undefined },
    { ...beforeTransfers.totals, cashOnHand: undefined, bank: undefined },
  );
  assert.equal(withTransfers.totals.cashOnHand, "95.50");
  assert.equal(withTransfers.totals.bank, "1514.50");
  assert.equal(withTransfers.cashOnHand.weeks[1].expected, "95.50");
  assert.deepEqual(withTransfers.history.slice(0, 2).map((item) => item.action), ["CASH_WITHDRAWAL_CREATED", "CASH_DEPOSIT_CREATED"]);
  const deposit = withTransfers.cashTransfers.items[0];
  const corrected = await service.updateTransfer(tenant, user, { ...oct, id: deposit.id },
    { direction: "DEPOSIT", occurredOn: "2026-10-07", amount: "250.00", notes: null });
  assert.equal(corrected.cashTransfers.deposits, "250.00");
  assert.equal(corrected.cashTransfers.items[0].occurredOn, "2026-10-07");
  for (const body of [
    { direction: "DEPOSIT", occurredOn: "2026-11-02", amount: "1" },
    { direction: "DEPOSIT", occurredOn: "2026-09-30", amount: "1" },
  ]) {
    await assert.rejects(service.createTransfer(tenant, user, oct, body), (error) => error.getResponse().code === "DATE_OUTSIDE_PERIOD");
  }
  await assert.rejects(service.updateTransfer(tenant, user, { ...sep, id: deposit.id }, { direction: "DEPOSIT", occurredOn: "2026-09-10", amount: "1" }),
    (error) => error.getResponse().code === "CASH_TRANSFER_NOT_FOUND");
  const withoutWithdrawal = await service.removeTransfer(tenant, user, { ...oct, id: withTransfers.cashTransfers.items[1].id });
  assert.equal(withoutWithdrawal.cashTransfers.withdrawals, "0.00");
  assert.equal(withoutWithdrawal.cashTransfers.items.length, 1);
  assert.equal(withoutWithdrawal.history[0].action, "CASH_TRANSFER_REMOVED");

  // Corrige setembro e fecha de novo: outubro (ainda herdado) recebe a nova abertura
  await db.query("insert into expenses (tenant_id, amount, occurred_on) values ($1, 100, '2026-09-15')", [tenant]);
  await service.close(tenant, user, sep);
  assert.equal((await service.overview(tenant, user, oct)).opening.amount, "1100.00");

  // Ajuste manual de outubro não é sobrescrito por um novo encadeamento
  const adjusted = await service.setOpening(tenant, user, oct, { amount: "1150.00", reason: "Conferência com a tesouraria" });
  assert.equal(adjusted.opening.source, "ADJUSTED");
  await service.reopen(tenant, user, sep, { reason: "Nova revisão do mês" });
  await service.close(tenant, user, sep);
  assert.equal((await service.overview(tenant, user, oct)).opening.amount, "1150.00");

  // Mês fechado: o serviço recusa e o banco também protege transferências do período
  await assert.rejects(service.createTransfer(tenant, user, sep, { direction: "DEPOSIT", occurredOn: "2026-09-10", amount: "1" }),
    (error) => error.getResponse().code === "MONTH_CLOSED");
  await assert.rejects(db.query(`insert into cash_transfers (tenant_id, direction, amount, occurred_on)
    values ($1, 'DEPOSIT', 1, '2026-09-10')`, [tenant]), /MONTH_CLOSED/);
  await service.close(tenant, user, oct);
  await assert.rejects(db.query("update cash_transfers set amount = 1 where id = $1", [deposit.id]), /MONTH_CLOSED/);
  await assert.rejects(db.query("delete from cash_transfers where id = $1", [deposit.id]), /MONTH_CLOSED/);
  assert.equal((await service.overview(tenant, user, oct)).cashTransfers.deposits, "250.00");
  await db.close();
});
