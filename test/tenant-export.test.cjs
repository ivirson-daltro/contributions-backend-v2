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
const ExcelJS = require("exceljs");
const { TenantExportService } = require("../dist/modules/tenant/tenant-export.service");
const { SettingsController } = require("../dist/modules/settings/settings.controller");
const { tenantExportQuerySchema } = require("../dist/modules/tenant/tenant.dto");
const { REQUIRED_PERMISSIONS_KEY } = require("../dist/common/authorization/require-permissions.decorator");
const { ROLE_PERMISSIONS } = require("../dist/common/authorization/permissions");

const TENANT = "00000000-0000-4000-8000-000000000001";
const OTHER = "00000000-0000-4000-8000-000000000002";
const USER = "00000000-0000-4000-8000-0000000000a1";

test("contrato da exportação", () => {
  assert.deepEqual(Reflect.getMetadata(REQUIRED_PERMISSIONS_KEY, SettingsController.prototype.exportData), ["data:export"]);
  assert.ok(ROLE_PERMISSIONS.TENANT_ADMIN.includes("data:export"));
  assert.equal(tenantExportQuerySchema.parse({}).includeMembers, true);
  assert.equal(tenantExportQuerySchema.parse({ includeMembers: "false" }).includeMembers, false);
  assert.equal(tenantExportQuerySchema.safeParse({ includeMembers: "talvez" }).success, false);
});

async function setup() {
  const { PGlite } = require("@electric-sql/pglite");
  const db = new PGlite();
  await db.exec(`
    create table tenants (id uuid primary key, slug text, name text, document text, timezone text,
                          address_zip_code text, address_street text, address_number text, address_complement text, address_neighborhood text, address_city text, address_state text, pastor_name text, phone text, email text);
    create table user_profiles (user_id uuid primary key, display_name text);
    create table member_types (id uuid primary key default gen_random_uuid(), tenant_id uuid, description text, active boolean default true);
    create table contribution_types (id uuid primary key default gen_random_uuid(), tenant_id uuid, description text, category text, active boolean default true);
    create table payment_methods (id uuid primary key default gen_random_uuid(), tenant_id uuid, description text, kind text, active boolean default true, flow text not null default 'INCOME');
    create table expense_categories (id uuid primary key default gen_random_uuid(), tenant_id uuid, description text, active boolean default true);
    create table members (
      id uuid primary key default gen_random_uuid(), tenant_id uuid, name text, member_type_id uuid, status text default 'ACTIVE',
      phone text, email text, gender text, birth_date date, entry_date date, baptism_date date, zip_code text, street text,
      number text, complement text, neighborhood text, city text, state text, consent_at timestamptz,
      created_at timestamptz default now(), deleted_at timestamptz);
    create table contributions (
      id uuid primary key default gen_random_uuid(), tenant_id uuid, member_id uuid, contribution_type_id uuid,
      payment_method_id uuid, amount numeric(14,2), occurred_on date, observation text, status text default 'ACTIVE',
      voided_at timestamptz, void_reason text, category_snapshot text, kind_snapshot text, created_at timestamptz default now());
    create table expenses (
      id uuid primary key default gen_random_uuid(), tenant_id uuid, description text, amount numeric(14,2), occurred_on date,
      category_id uuid, payment_method_id uuid, kind_snapshot text, notes text, status text default 'ACTIVE', voided_at timestamptz,
      void_reason text, origin text default 'MANUAL', created_at timestamptz default now());
    create table payables (
      id uuid primary key default gen_random_uuid(), tenant_id uuid, description text, type text, category_id uuid,
      amount numeric(14,2), due_day int, due_date date, start_date date, end_date date, active boolean default true,
      notes text, created_at timestamptz default now());
    create table payable_occurrences (
      id uuid primary key default gen_random_uuid(), tenant_id uuid, payable_id uuid, competence_year int, competence_month int,
      due_date date, amount numeric(14,2), status text default 'OPEN', cancel_reason text, description_snapshot text);
    create table payments (
      id uuid primary key default gen_random_uuid(), tenant_id uuid, occurrence_id uuid, paid_at date, paid_amount numeric(14,2),
      notes text, status text default 'ACTIVE', reverse_reason text, created_at timestamptz default now());
    create table monthly_balances (
      id uuid primary key default gen_random_uuid(), tenant_id uuid, year int, month int, opening_balance numeric(14,2),
      opening_source text, opening_cash numeric(14,2), cash_on_hand numeric(14,2), adjustment_reason text, notes text,
      closed_at timestamptz, reopened_at timestamptz, reopen_reason text);
    create table cash_on_hand_entries (tenant_id uuid, week_start date, amount numeric(14,2), notes text);
    create table ministries (id uuid primary key default gen_random_uuid(), tenant_id uuid, description text, active boolean default true);
    create table regular_services (id uuid primary key default gen_random_uuid(), tenant_id uuid, name text, weekday smallint, starts_at time, active boolean default true, has_message boolean default true, in_schedule boolean default true, sort_order int default 0);
    create table schedule_entries (
      id uuid primary key default gen_random_uuid(), tenant_id uuid, year int, month int, kind text, entry_date date, starts_at time, title text, tag text,
      ministry_id uuid, leader text, speaker text, notes text, sort_order int default 0);
    create table cash_transfers (tenant_id uuid, direction text, amount numeric(14,2), occurred_on date, notes text, created_at timestamptz default now());

    insert into tenants values ('${TENANT}', 'igreja-teste', 'Igreja Teste', '12345678000190', 'America/Sao_Paulo',
                                '40010000', 'Rua A', '1', null, 'Centro', 'Salvador', 'BA', 'Pr. Fulano', '7133334444', 'igreja@example.test'),
                               ('${OTHER}', 'outra', 'Outra', null, 'America/Sao_Paulo', null, null, null, null, null, null, null, null, null, null);
    insert into user_profiles values ('${USER}', 'Ana Tesoureira');
    insert into member_types (id, tenant_id, description) values ('00000000-0000-4000-8000-0000000000e1', '${TENANT}', 'Membro');
    insert into contribution_types (id, tenant_id, description, category) values ('00000000-0000-4000-8000-0000000000e2', '${TENANT}', 'Dízimo', 'TITHE');
    insert into payment_methods (id, tenant_id, description, kind) values ('00000000-0000-4000-8000-0000000000e3', '${TENANT}', 'Pix da igreja', 'PIX');
    insert into expense_categories (id, tenant_id, description) values ('00000000-0000-4000-8000-0000000000e4', '${TENANT}', 'Energia');
    insert into members (id, tenant_id, name, member_type_id, birth_date, consent_at)
      values ('00000000-0000-4000-8000-0000000000d1', '${TENANT}', 'João da Silva', '00000000-0000-4000-8000-0000000000e1', '1990-01-31', '2026-03-01 15:30:00+00'),
             ('00000000-0000-4000-8000-0000000000d2', '${OTHER}', 'Intruso', '00000000-0000-4000-8000-0000000000e1', null, null);
    insert into contributions (tenant_id, member_id, contribution_type_id, payment_method_id, amount, occurred_on, category_snapshot, kind_snapshot)
      values ('${TENANT}', '00000000-0000-4000-8000-0000000000d1', '00000000-0000-4000-8000-0000000000e2', '00000000-0000-4000-8000-0000000000e3', 1234.56, '2026-11-01', 'TITHE', 'PIX');
    insert into contributions (tenant_id, member_id, contribution_type_id, payment_method_id, amount, occurred_on, category_snapshot, kind_snapshot, status, voided_at, void_reason)
      values ('${TENANT}', null, '00000000-0000-4000-8000-0000000000e2', '00000000-0000-4000-8000-0000000000e3', 10, '2026-11-02', 'TITHE', 'PIX', 'VOIDED', now(), 'Duplicado');
    insert into expenses (tenant_id, description, amount, occurred_on, category_id) values ('${TENANT}', 'Conta de luz', 300, '2026-11-05', '00000000-0000-4000-8000-0000000000e4');
    insert into payables (id, tenant_id, description, type, amount, due_day) values ('00000000-0000-4000-8000-0000000000f1', '${TENANT}', 'Aluguel', 'MONTHLY', 1500, 10);
    insert into payable_occurrences (id, tenant_id, payable_id, competence_year, competence_month, due_date, amount, status)
      values ('00000000-0000-4000-8000-0000000000f2', '${TENANT}', '00000000-0000-4000-8000-0000000000f1', 2026, 11, '2026-11-10', 1500, 'PAID');
    insert into payments (tenant_id, occurrence_id, paid_at, paid_amount) values ('${TENANT}', '00000000-0000-4000-8000-0000000000f2', '2026-11-09', 1500);
    insert into monthly_balances (tenant_id, year, month, opening_balance, opening_source, opening_cash) values ('${TENANT}', 2026, 11, 100, 'MANUAL', 50);
    insert into cash_on_hand_entries values ('${TENANT}', '2026-11-01', 80, null);
    insert into cash_transfers (tenant_id, direction, amount, occurred_on) values ('${TENANT}', 'DEPOSIT', 200, '2026-11-03');
    insert into ministries (id, tenant_id, description) values ('00000000-0000-4000-8000-0000000000f1', '${TENANT}', 'Ministério de oração'),
                                                           ('00000000-0000-4000-8000-0000000000f2', '${OTHER}', 'Outro');
    insert into regular_services (tenant_id, name, weekday, starts_at, has_message, in_schedule) values ('${TENANT}', 'Culto da noite', 0, '19:00', false, true), ('${OTHER}', 'Outro', 3, '20:00', true, false);
    insert into schedule_entries (tenant_id, year, month, kind, entry_date, starts_at, title, tag, ministry_id, leader, speaker) values
      ('${TENANT}', 2026, 11, 'SERVICE', '2026-11-01', '19:00', 'Culto da noite', 'CEIA', null, 'Ir. Fulano', 'Pr. Sicrano'),
      ('${TENANT}', 2026, 11, 'EVENT', '2026-11-07', null, 'Caminhada de oração', null, '00000000-0000-4000-8000-0000000000f1', null, null),
      ('${TENANT}', 2026, 11, 'REMINDER', null, null, 'Trazer alimentos', null, null, null, null),
      ('${OTHER}', 2026, 11, 'EVENT', '2026-11-07', null, 'Outra', null, '00000000-0000-4000-8000-0000000000f2', null, null);
  `);

  const base = new Kysely({ dialect: new PostgresDialect({ pool: {} }) }).getExecutor();
  const executor = (conn) => new Proxy(base, {
    get(target, prop) {
      if (prop === "executeQuery") return async (compiled) => conn.query(compiled.sql, [...compiled.parameters]);
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const transactions = { withTenantTx: async (_context, callback) => db.transaction((tx) => callback({ getExecutor: () => executor(tx) })) };
  const audits = [];
  const audit = { record: async (_trx, record) => { audits.push(record); } };
  return { service: new TenantExportService(transactions, audit), audits };
}

async function read(buffer) {
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(buffer);
  return workbook;
}

test("gera planilha com uma aba por entidade, isolada por igreja", async () => {
  const { service, audits } = await setup();
  const file = await service.generate(TENANT, { userId: USER, email: "ana@example.test" }, { includeMembers: true });

  assert.match(file.filename, /^exportacao-igreja-teste-\d{4}-\d{2}-\d{2}\.xlsx$/);
  const workbook = await read(file.buffer);
  assert.deepEqual(workbook.worksheets.map((sheet) => sheet.name), [
    "Resumo", "Membros", "Contribuições", "Despesas", "Contas a pagar", "Parcelas e pagamentos",
    "Fechamentos mensais", "Saldo em mãos semanal", "Depósitos e saques", "Escala do mês", "Cultos regulares", "Cadastros auxiliares",
  ]);

  const summary = workbook.getWorksheet("Resumo");
  assert.equal(summary.getCell("B2").value, "Igreja Teste");
  // CNPJ com máscara e cabeçalho da igreja (RN-1.8) logo depois
  assert.deepEqual([3, 4, 5, 6, 7].map((row) => [summary.getCell(`A${row}`).value, summary.getCell(`B${row}`).value]), [
    ["CNPJ", "12.345.678/0001-90"], ["Endereço", "Rua A, 1, Centro, Salvador–BA, CEP: 40010-000"], ["Pastor", "Pr. Fulano"],
    ["Telefone", "(71) 3333-4444"], ["E-mail", "igreja@example.test"],
  ]);
  assert.equal(summary.getCell("B9").value, "Ana Tesoureira");

  const members = workbook.getWorksheet("Membros");
  assert.equal(members.rowCount, 2, "membro de outra igreja não pode vazar");
  assert.equal(members.getCell("A2").value, "João da Silva");
  assert.equal(members.getCell("G2").value.toISOString(), "1990-01-31T00:00:00.000Z");
  assert.equal(members.getCell("Q2").value.toISOString(), "2026-03-01T12:30:00.000Z", "timestamp no fuso da igreja");

  const contributions = workbook.getWorksheet("Contribuições");
  assert.equal(contributions.rowCount, 3);
  assert.equal(contributions.getCell("B2").value, "João da Silva");
  assert.equal(contributions.getCell("D2").value, "Dízimos");
  assert.equal(contributions.getCell("F2").value, "Pix");
  assert.equal(contributions.getCell("G2").value, 1234.56);
  assert.equal(contributions.getCell("I3").value, "Cancelado");
  assert.equal(contributions.getCell("K3").value, "Duplicado");

  const occurrences = workbook.getWorksheet("Parcelas e pagamentos");
  assert.equal(occurrences.getCell("B2").value, "11/2026");
  assert.equal(occurrences.getCell("H2").value, 1500);

  assert.equal(workbook.getWorksheet("Cadastros auxiliares").rowCount, 6, "inclui o ministério");
  // escala do mês (F25): só a igreja da requisição
  const schedule = workbook.getWorksheet("Escala do mês");
  assert.equal(schedule.rowCount, 4);
  assert.deepEqual(["A", "C", "D", "E", "F", "G", "H", "I"].map((column) => schedule.getCell(`${column}2`).value ?? null),
    ["2026-11", "Culto regular", "19:00", "Culto da noite", "CEIA", null, "Ir. Fulano", "Pr. Sicrano"]);
  // lembrete: sem data, no fim do mês
  assert.deepEqual(["A", "B", "C", "E"].map((column) => schedule.getCell(`${column}4`).value ?? null), ["2026-11", null, "Lembrete", "Trazer alimentos"]);
  assert.equal(schedule.getCell("G3").value, "Ministério de oração");
  const regular = workbook.getWorksheet("Cultos regulares");
  assert.equal(regular.rowCount, 2);
  assert.deepEqual(regular.getRow(2).values.slice(1, 7), ["Culto da noite", "Domingo", "19:00", "Sim", "Não", "Sim"]);
  assert.equal(audits.length, 1);
  assert.equal(audits[0].action, "TENANT_EXPORT_REQUESTED");
  assert.equal(audits[0].after.includeMembers, true);
  assert.equal(audits[0].after.rows["Contribuições"], 2);
});

test("sem membros: omite a aba e o nome do membro nas contribuições", async () => {
  const { service } = await setup();
  const file = await service.generate(TENANT, { userId: USER }, { includeMembers: false });
  const workbook = await read(file.buffer);

  assert.equal(workbook.getWorksheet("Membros"), undefined);
  const contributions = workbook.getWorksheet("Contribuições");
  const headers = contributions.getRow(1).values.filter(Boolean);
  assert.ok(!headers.includes("Membro"));
  assert.equal(contributions.getCell("B2").value, "Dízimo");
});
