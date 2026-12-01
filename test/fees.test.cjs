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
const { FeesService, grossFee, applyRounding, toCents, formatCents } = require("../dist/modules/settings/fees.service");
const { CatalogsController } = require("../dist/modules/settings/catalogs.controller");
const { feeCalculationQuerySchema } = require("../dist/modules/settings/catalogs.dto");
const { REQUIRED_PERMISSIONS_KEY } = require("../dist/common/authorization/require-permissions.decorator");
const { ROLE_PERMISSIONS } = require("../dist/common/authorization/permissions");

const fee = (base, percent, rounding) => formatCents(applyRounding(grossFee(toCents(base), percent), rounding));

test("arredondamentos das taxas (RN-18.3) sem ponto flutuante", () => {
  assert.equal(fee("25400.00", "2.00", "HALF_UP_2"), "508.00");
  assert.equal(fee("25400.00", "2.00", "LEGACY_CENTS_09"), "508.09");
  assert.equal(fee("25400.00", "5", "HALF_UP_2"), "1270.00");
  assert.equal(fee("1043.00", "2", "LEGACY_CENTS_09"), "20.09"); // 20,86 → 20,09
  assert.equal(fee("0.00", "2", "HALF_UP_2"), "0.00");
  assert.equal(fee("0.00", "2", "LEGACY_CENTS_09"), "0.09");
  assert.equal(fee("0.25", "2", "HALF_UP_2"), "0.01"); // 0,005 → meio para cima
  assert.equal(fee("0.24", "2", "HALF_UP_2"), "0.00");
  assert.equal(fee("0.10", "0.1", "HALF_UP_2"), "0.00");
  assert.equal(fee("99999999999.99", "100", "HALF_UP_2"), "99999999999.99");
  assert.equal(fee("1234.56", "2.5", "HALF_UP_2"), "30.86"); // 30,864
  assert.equal(feeCalculationQuerySchema.safeParse({ year: "2026", month: "13" }).success, false);
  assert.deepEqual(Reflect.getMetadata(REQUIRED_PERMISSIONS_KEY, CatalogsController.prototype.calculateFees), ["fees:calculate"]);
  assert.deepEqual(Object.entries(ROLE_PERMISSIONS).filter(([, list]) => list.includes("fees:calculate")).map(([role]) => role),
    ["TENANT_ADMIN", "TREASURER"]);
});

test("cálculo real: base só com tipos marcados, regras ativas em ordem e total combinado", async () => {
  const { PGlite } = require("@electric-sql/pglite");
  const db = new PGlite();
  const T = "00000000-0000-4000-8000-000000000001";
  const OTHER = "00000000-0000-4000-8000-000000000002";
  await db.exec(`
    create table contribution_types (id uuid, tenant_id uuid, description text, category text, counts_for_fees boolean);
    create table contributions (tenant_id uuid, contribution_type_id uuid, amount numeric(14,2), occurred_on date, status text);
    create table fee_rules (id uuid default gen_random_uuid(), tenant_id uuid, name text, percent numeric(5,2), rounding text,
      active boolean, sort_order smallint);
    create table monthly_balances (tenant_id uuid, year int, month int, closed_at timestamptz);
  `);
  const types = {
    tithe: "00000000-0000-4000-8000-0000000000a1", offering: "00000000-0000-4000-8000-0000000000a2",
    construction: "00000000-0000-4000-8000-0000000000a3", missions: "00000000-0000-4000-8000-0000000000a4",
  };
  await db.query(`insert into contribution_types values
    ($1,$5,'Dízimo','TITHE',true), ($2,$5,'Oferta','OFFERING',true),
    ($3,$5,'Oferta de Construção','CONSTRUCTION_OFFERING',false), ($4,$5,'Missões','MISSIONS',false)`,
    [types.tithe, types.offering, types.construction, types.missions, T]);
  await db.query(`insert into contributions values
    ($1,$2,20000.00,'2026-11-03','ACTIVE'), ($1,$2,100.00,'2026-11-30','ACTIVE'), ($1,$2,999.00,'2026-11-10','VOIDED'),
    ($1,$2,500.00,'2026-10-31','ACTIVE'), ($1,$2,700.00,'2026-12-01','ACTIVE'),
    ($1,$3,5300.00,'2026-11-05','ACTIVE'), ($1,$4,2150.00,'2026-11-06','ACTIVE'), ($1,$5,900.00,'2026-11-07','ACTIVE'),
    ($6,$2,1000000.00,'2026-11-07','ACTIVE')`, [T, types.tithe, types.offering, types.construction, types.missions, OTHER]);
  await db.query(`insert into fee_rules (tenant_id, name, percent, rounding, active, sort_order) values
    ($1,'Plano Cooperativo',5,'HALF_UP_2',true,2), ($1,'ASBARE',2,'LEGACY_CENTS_09',true,1), ($1,'Inativa',50,'HALF_UP_2',false,0)`, [T]);
  await db.query("insert into monthly_balances values ($1, 2026, 11, now())", [T]);

  const kysely = new Kysely({ dialect: new PostgresDialect({ pool: {} }) });
  const base = kysely.getExecutor();
  const executor = (conn) => new Proxy(base, {
    get(target, prop) {
      if (prop === "executeQuery") return async (compiled) => conn.query(compiled.sql, [...compiled.parameters]);
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const transactions = { withTenantTx: async (_ctx, callback) => db.transaction((tx) => callback({ getExecutor: () => executor(tx) })) };
  const service = new FeesService(transactions);

  const result = await service.calculate(T, "u", { year: 2026, month: 11 });
  assert.equal(result.closed, true);
  assert.deepEqual(result.base.byType.map((line) => [line.description, line.total, line.count]),
    [["Dízimo", "20100.00", 2], ["Oferta", "5300.00", 1]]);
  assert.deepEqual([result.base.total, result.base.count], ["25400.00", 3]);
  assert.deepEqual(result.excluded.map((line) => [line.description, line.total]),
    [["Oferta de Construção", "2150.00"], ["Missões", "900.00"]]);
  assert.deepEqual(result.rules.map((rule) => [rule.name, rule.gross, rule.final]),
    [["ASBARE", "508.00", "508.09"], ["Plano Cooperativo", "1270.00", "1270.00"]]);
  assert.equal(result.total, "1778.09");

  const empty = await service.calculate(T, "u", { year: 2027, month: 1 });
  assert.deepEqual([empty.base.total, empty.closed, empty.rules.map((rule) => rule.final), empty.total],
    ["0.00", false, ["0.09", "0.00"], "0.09"]);
  await db.close();
});
