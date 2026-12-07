// Suíte de isolamento entre igrejas (especificação §4.4), sobre a API real e TODAS as migrations.
// - Tabelas: lidas do catálogo do banco (tabela nova com tenant_id entra sozinha e precisa de massa).
// - Rotas: lidas dos controllers (rota nova entra sozinha; rota com :id precisa de mapeamento abaixo).
// Banco descartável em memória (PGlite); o banco do .env nunca é usado.
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { after, before, describe, test } = require("node:test");
const { startHarness } = require("./helpers/api-harness.cjs");
const { seedTenant, today } = require("./helpers/seed.cjs");

let h;
let A;
let B;
const seed = {};

before(async () => {
  h = await startHarness();
  A = h.tenants.A;
  B = h.tenants.B;
  seed.A = await seedTenant(h, A);
  seed.B = await seedTenant(h, B);
}, { timeout: 180_000 });

after(async () => {
  await h?.close();
});

// ------------------------------------------------------------------ utilidades
async function tenantTables(db) {
  const result = await db.query(`
    select c.relname as name, c.relrowsecurity as rls, c.relispartition as partition
      from pg_class c
      join pg_namespace n on n.oid = c.relnamespace
     where n.nspname = 'public' and c.relkind in ('r', 'p')
       and exists (select 1 from pg_attribute a where a.attrelid = c.oid and a.attname = 'tenant_id' and not a.attisdropped)
     order by c.relname`);
  return result.rows;
}

async function privilege(db, table, kind) {
  const result = await db.query(`select has_table_privilege('ibg_api', $1, $2) as ok`, [`public.${table}`, kind]);
  return result.rows[0].ok;
}

/** Roda uma consulta como ibg_api dentro da igreja A e desfaz tudo no fim */
async function asApiInTenantA(sqlText, params = []) {
  await h.db.exec("begin");
  try {
    await h.db.query(`select set_config('app.tenant_id', $1, true), set_config('app.user_id', $2, true)`, [A.id, A.users.TENANT_ADMIN.id]);
    return { result: await h.db.query(sqlText, params) };
  } catch (error) {
    return { error };
  } finally {
    await h.db.exec("rollback");
  }
}

/** Impressão digital de todos os dados da igreja B (para provar que nada mudou) */
async function fingerprintB() {
  return h.asOwner(async (db) => {
    const parts = [];
    for (const table of await tenantTables(db)) {
      if (table.partition) continue;
      const result = await db.query(
        `select md5(coalesce(string_agg(to_jsonb(t)::text, '|' order by to_jsonb(t)::text), '')) as digest
           from ${table.name} t where tenant_id = $1`,
        [B.id],
      );
      parts.push(`${table.name}:${result.rows[0].digest}`);
    }
    const objects = [...h.supabase.objects.keys()].filter((key) => key.includes(B.id)).sort();
    parts.push(`storage:${objects.join(",")}`);
    return parts;
  });
}

// ------------------------------------------------------------------ banco
describe("isolamento no banco (RLS), toda tabela com tenant_id", () => {
  test("as consultas da API e da suíte rodam como ibg_api (sem BYPASSRLS)", async () => {
    const { result } = await asApiInTenantA(`select current_user as name, (select rolbypassrls from pg_roles where rolname = current_user) as bypass`);
    assert.deepEqual(result.rows[0], { name: "ibg_api", bypass: false });
  });

  test("sentinela: a suíte acusa uma tabela sem RLS", async () => {
    await h.asOwner((db) => db.exec("alter table contributions no force row level security; alter table contributions disable row level security"));
    try {
      const read = await asApiInTenantA(`select count(*)::int as n from contributions where tenant_id = $1`, [B.id]);
      assert.ok(read.result.rows[0].n > 0, "sem RLS, a igreja A deveria enxergar a B (a checagem seria inútil)");
    } finally {
      await h.asOwner((db) => db.exec("alter table contributions enable row level security"));
    }
    const back = await asApiInTenantA(`select count(*)::int as n from contributions where tenant_id = $1`, [B.id]);
    assert.equal(back.result.rows[0].n, 0);
  });

  test("cada tabela de igreja tem RLS ou nenhum acesso do ibg_api, e massa da igreja B", async () => {
    const problems = [];
    await h.asOwner(async (db) => {
      for (const table of await tenantTables(db)) {
        const canSelect = await privilege(db, table.name, "SELECT");
        if (!table.rls && canSelect) problems.push(`${table.name}: ibg_api lê a tabela e ela não tem RLS`);
        if (table.partition || !canSelect) continue;
        const rows = await db.query(`select count(*)::int as n from ${table.name} where tenant_id = $1`, [B.id]);
        if (rows.rows[0].n === 0) problems.push(`${table.name}: sem massa da igreja B (inclua na massa de test/helpers/seed.cjs)`);
      }
    });
    assert.deepEqual(problems, []);
  });

  test("como ibg_api na igreja A: não lê, não altera, não apaga e não insere linhas da igreja B", async () => {
    const problems = [];
    const tables = await h.asOwner((db) => tenantTables(db));
    for (const table of tables) {
      const canSelect = await h.asOwner((db) => privilege(db, table.name, "SELECT"));
      if (!canSelect) {
        const denied = await asApiInTenantA(`select 1 from ${table.name} limit 1`);
        if (!denied.error) problems.push(`${table.name}: deveria negar leitura`);
        continue;
      }
      const read = await asApiInTenantA(
        `select count(*) filter (where tenant_id = $1)::int as other, count(*) filter (where tenant_id is distinct from $2)::int as foreign_rows from ${table.name}`,
        [B.id, A.id],
      );
      if (read.error) problems.push(`${table.name}: leitura falhou (${read.error.message})`);
      else if (read.result.rows[0].other !== 0 || read.result.rows[0].foreign_rows !== 0) problems.push(`${table.name}: ibg_api na igreja A enxerga linhas de outra igreja`);

      const updated = await asApiInTenantA(`update ${table.name} set tenant_id = tenant_id where tenant_id = $1`, [B.id]);
      if (!updated.error && updated.result.affectedRows !== 0) problems.push(`${table.name}: update alcançou linhas da igreja B`);

      const deleted = await asApiInTenantA(`delete from ${table.name} where tenant_id = $1`, [B.id]);
      if (!deleted.error && deleted.result.affectedRows !== 0) problems.push(`${table.name}: delete alcançou linhas da igreja B`);

      if (table.partition) continue;
      const sample = await h.asOwner((db) => db.query(`select to_jsonb(t) as row from ${table.name} t where tenant_id = $1 limit 1`, [B.id]));
      if (!sample.rows[0]) continue;
      const columns = await h.asOwner((db) => db.query(
        `select a.attname as name, format_type(a.atttypid, a.atttypmod) as type
           from pg_attribute a
          where a.attrelid = $1::regclass and a.attnum > 0 and not a.attisdropped
            and a.attgenerated = '' and a.attidentity <> 'a'`,
        [`public.${table.name}`],
      ));
      const row = { ...sample.rows[0].row };
      if (columns.rows.some((column) => column.name === "id" && column.type === "uuid")) row.id = crypto.randomUUID();
      const names = columns.rows.map((column) => `"${column.name}"`).join(", ");
      const before = await h.asOwner((db) => db.query(`select count(*)::int as n from ${table.name} where tenant_id = $1`, [B.id]));
      const inserted = await asApiInTenantA(
        `insert into ${table.name} (${names}) select ${names} from jsonb_populate_record(null::public.${table.name}, $1::jsonb)`,
        [JSON.stringify(row)],
      );
      const afterCount = await h.asOwner((db) => db.query(`select count(*)::int as n from ${table.name} where tenant_id = $1`, [B.id]));
      if (!inserted.error) problems.push(`${table.name}: ibg_api na igreja A inseriu linha com tenant_id da igreja B`);
      if (afterCount.rows[0].n !== before.rows[0].n) problems.push(`${table.name}: contagem da igreja B mudou`);
    }
    assert.deepEqual(problems, []);
  });

  test("ibg_platform não lê nenhuma tabela de negócio (inclui atas, EBD e acesso dos perfis)", async () => {
    const problems = [];
    await h.asOwner(async (db) => {
      for (const table of await tenantTables(db)) {
        if (table.name === "platform_audit_log") continue;
        const result = await db.query(`select has_table_privilege('ibg_platform', $1, 'SELECT') as ok`, [`public.${table.name}`]);
        if (result.rows[0].ok) problems.push(table.name);
      }
    });
    assert.deepEqual(problems, []);
  });
});

// ------------------------------------------------------------------ HTTP
function tenantRoutes() {
  return h.routes().filter((route) => !route.isPublic && !route.tenantOptional);
}

function fillPath(path, values) {
  return path.replace(/:(\w+)/g, (_, name) => {
    if (!(name in values)) throw new Error(`parâmetro sem valor: ${name} em ${path}`);
    return encodeURIComponent(values[name]);
  });
}

/**
 * Rotas com identificador: de onde vem o ID da igreja B, a tabela (para ler a versão atual) e um corpo válido.
 * Os corpos usam as referências da igreja A e a versão real da linha da B, para que um vazamento resultasse em sucesso.
 */
function idRouteFixtures() {
  const a = seed.A;
  const b = seed.B;
  const date = today();
  const reason = { reason: "teste de isolamento" };
  return {
    "/contributions/:id": { id: b.contributionId, table: "contributions", PUT: (v) => ({ amount: "1.00", version: v }), DELETE: (v) => ({ voidReason: "teste de isolamento", version: v }) },
    "/expenses/:id": { id: b.expenseId, table: "expenses", PUT: (v) => ({ amount: "1.00", version: v }) },
    "/expenses/:id/void": { id: b.expenseId, table: "expenses", POST: (v) => ({ ...reason, version: v }) },
    "/attachments/:id/url": { id: b.attachmentId },
    "/attachments/:id": { id: b.attachmentId },
    "/payable-attachments/:id/url": { id: b.payableAttachmentId },
    "/payable-attachments/:id": { id: b.payableAttachmentId },
    "/audit/:id": { id: b.auditId },
    "/members/:id": { id: b.memberId, table: "members", PUT: () => ({ name: "Invasor" }) },
    "/payables/:id": { id: b.payableId, table: "payables", PUT: (v) => ({ description: "Invasor", categoryId: a.categoryId, amount: "1.00", type: "ONCE", dueDate: date, startDate: date, version: v }) },
    "/payables/:id/deactivate": { id: b.payableId, table: "payables", POST: (v) => ({ version: v }) },
    "/payables/:id/reactivate": { id: b.payableId, table: "payables", POST: (v) => ({ version: v }) },
    "/payable-occurrences/:id": { id: b.occurrenceId },
    "/payable-occurrences/:id/cancel": { id: b.occurrenceId, POST: () => reason },
    "/payable-occurrences/:id/payments": { id: b.occurrenceId, idempotent: true, POST: () => ({ paidAt: date, amount: "1.00", categoryId: a.categoryId, paymentMethodId: a.paymentMethodId }) },
    "/payments/:id": { id: b.paymentId },
    "/payments/:id/reverse": { id: b.paymentId, POST: () => reason },
    "/monthly-closings/:year/:month/cash-transfers/:id": { id: b.cashTransferId, params: { year: a.year, month: a.month }, PUT: () => ({ direction: "DEPOSIT", occurredOn: date, amount: "1.00" }) },
    "/settings/catalogs/:catalog/:id": { id: b.catalogItemId, params: { catalog: "expense-categories" }, PUT: () => ({ description: "Invasor" }) },
    "/team/invitations/:id/resend": { id: b.invitationId, POST: () => ({}) },
    "/team/invitations/:id/revoke": { id: b.invitationId, POST: () => ({}) },
    "/team/users/:id/roles": { id: B.users.TREASURER.membershipId, PUT: () => ({ roles: ["FISCAL"], ...reason }) },
    "/team/users/:id/status": { id: B.users.TREASURER.membershipId, PUT: () => ({ status: "SUSPENDED", ...reason }) },
    "/team/users/:id/member": { id: B.users.TREASURER.membershipId, PUT: () => ({ memberId: null }) },
    "/documents/minutes/:id": { id: b.minuteId, table: "minutes", PUT: (v) => ({ title: "Invasor", version: v }), query: (v) => `?version=${v}` },
    "/documents/minutes/:id/confirm": { id: b.minuteId, table: "minutes", POST: (v) => ({ version: v }) },
    "/documents/:fileId": { id: b.fileId },
    "/documents/:fileId/confirm": { id: b.fileId, POST: () => ({}) },
    "/documents/:fileId/url": { id: b.fileId },
    "/documents/:fileId/text": { id: b.fileId, query: () => "?from=1&to=1" },
    "/documents/:fileId/minutes": { id: b.fileId, POST: () => ({ title: "Invasor" }) },
    "/ebd/periods/:id": { id: b.periodId, table: "ebd_periods", PUT: () => ({ name: "Invasor", startsOn: `${a.year}-01-01`, endsOn: `${a.year}-12-31` }) },
    "/ebd/periods/:id/activate": { id: b.periodId, POST: () => ({}) },
    "/ebd/periods/:id/close": { id: b.periodId, POST: () => ({}) },
    "/ebd/periods/:id/reopen": { id: b.periodId, POST: () => reason },
    "/ebd/classes/:id": { id: b.classId, table: "ebd_classes", PUT: () => ({ name: "Invasor", kind: "SPECIAL" }) },
    "/ebd/classes/:id/teachers": { id: b.classId, PUT: () => ({ teachers: [] }) },
    "/ebd/classes/:id/summary": { id: b.classId },
    "/ebd/students/:id": { id: b.studentId, PUT: () => ({ name: "Invasor" }) },
    "/ebd/students/:id/member": { id: b.studentId, PUT: () => ({ name: "Invasor", birthDate: null, email: null }) },
    "/ebd/students/:id/progress": { id: b.studentId },
    "/ebd/students/:id/notes": { id: b.studentId, POST: () => ({ kind: "GENERAL", note: "Invasor" }) },
    "/ebd/enrollments/:id/transfer": { id: b.enrollmentId, POST: () => ({ classId: a.classId, on: date }) },
    "/ebd/enrollments/:id/withdraw": { id: b.enrollmentId, POST: () => ({ on: date }) },
    "/ebd/lessons/:id": { id: b.lessonId, table: "ebd_lessons", PUT: (v) => ({ lessonDate: date, title: "Invasor", version: v }) },
    "/ebd/lessons/:id/hold": { id: b.lessonId, POST: () => ({}) },
    "/ebd/lessons/:id/cancel": { id: b.lessonId, POST: () => reason },
    "/ebd/lessons/:id/attendance": { id: b.lessonId, PUT: () => ({ items: [] }) },
    "/ebd/notes/:id": { id: b.noteId, table: "ebd_student_notes", PUT: (v) => ({ kind: "GENERAL", note: "Invasor", version: v }), query: (v) => `?version=${v}` },
  };
}

const UUID_PARAM = /:(id|fileId|invitationId)\b/;

async function currentVersion(table, id) {
  if (!table) return 1;
  const result = await h.asOwner((db) => db.query(`select to_jsonb(t) ->> 'version' as version from ${table} t where id = $1`, [id]));
  return Number(result.rows[0]?.version ?? 1);
}

async function callForeign(route, fixture, as, tenant) {
  const version = await currentVersion(fixture.table, fixture.id);
  const params = { id: fixture.id, fileId: fixture.id, ...(fixture.params ?? {}) };
  const path = fillPath(route.path, params) + (fixture.query ? fixture.query(version) : "");
  const bodyBuilder = fixture[route.method];
  const body = route.method === "GET" ? undefined : bodyBuilder ? bodyBuilder(version) : {};
  const headers = route.idempotent || fixture.idempotent ? { "idempotency-key": crypto.randomUUID() } : {};
  return h.request(route.method, path, { as, tenant, body, headers });
}

describe("isolamento HTTP, toda rota de igreja", () => {
  test("usuário sem associação na igreja do cabeçalho recebe 404 em toda rota", async () => {
    const problems = [];
    const valuesB = { id: seed.B.contributionId, fileId: seed.B.fileId, year: seed.B.year, month: seed.B.month, weekStart: seed.B.weekStart, catalog: "expense-categories", invitationId: seed.B.invitationId };
    for (const route of tenantRoutes()) {
      const response = await h.request(route.method, fillPath(route.path, valuesB), {
        as: A.users.TENANT_ADMIN, tenant: B, body: route.method === "GET" ? undefined : {},
        headers: { "idempotency-key": crypto.randomUUID() },
      });
      if (response.status !== 404) problems.push(`${route.method} ${route.path} → ${response.status} ${response.data?.code ?? ""}`);
    }
    assert.deepEqual(problems, []);
  });

  test("toda rota com identificador tem caso de isolamento mapeado", () => {
    const fixtures = idRouteFixtures();
    const missing = tenantRoutes()
      .filter((route) => UUID_PARAM.test(route.path) && !fixtures[route.path])
      .map((route) => `${route.method} ${route.path}`);
    assert.deepEqual(missing, [], "rota nova com identificador: inclua o caso em idRouteFixtures()");
  });

  test("os identificadores da igreja B são válidos para a própria B (o 404 abaixo não é por ID inexistente)", async () => {
    const problems = [];
    const fixtures = idRouteFixtures();
    for (const route of tenantRoutes().filter((item) => item.method === "GET" && fixtures[item.path])) {
      const response = await callForeign(route, fixtures[route.path], B.users.TENANT_ADMIN, B);
      if (response.status !== 200) problems.push(`${route.method} ${route.path} → ${response.status} ${response.data?.code ?? ""}`);
    }
    assert.deepEqual(problems, []);
  });

  test("administrador da igreja A pedindo ID da igreja B recebe 404 e nada da B muda", async () => {
    const fixtures = idRouteFixtures();
    const before = await fingerprintB();
    const problems = [];
    for (const route of tenantRoutes().filter((item) => fixtures[item.path])) {
      const response = await callForeign(route, fixtures[route.path], A.users.TENANT_ADMIN, A);
      if (response.status !== 404) problems.push(`${route.method} ${route.path} → ${response.status} ${response.data?.code ?? ""} ${JSON.stringify(response.data?.errors ?? "")}`);
    }
    const afterPrint = await fingerprintB();
    const changed = afterPrint.filter((part, index) => part !== before[index]);
    assert.deepEqual(problems, []);
    assert.deepEqual(changed, [], "dados da igreja B mudaram");
  });

  test("referência cruzada: criar na igreja A apontando para cadastro da igreja B é recusado", async () => {
    const a = seed.A;
    const b = seed.B;
    const date = today();
    const admin = A.users.TENANT_ADMIN;
    const key = () => ({ "idempotency-key": crypto.randomUUID() });
    const schedulePath = `/schedule/${a.scheduleYear}/${a.scheduleMonth}`;
    const scheduleVersion = (await h.request("GET", schedulePath, { as: admin, tenant: A })).data.version;
    const cases = [
      ["POST", "/contributions", { contributionTypeId: a.contributionTypeId, paymentMethodId: a.receiptMethodId, memberId: b.memberId, amount: "1.00", occurredOn: date }, key()],
      ["POST", "/contributions", { contributionTypeId: b.contributionTypeId, paymentMethodId: a.receiptMethodId, memberId: a.memberId, amount: "1.00", occurredOn: date }, key()],
      ["POST", "/contributions", { contributionTypeId: a.contributionTypeId, paymentMethodId: b.receiptMethodId, memberId: a.memberId, amount: "1.00", occurredOn: date }, key()],
      ["POST", "/expenses", { description: "x", amount: "1.00", occurredOn: date, categoryId: b.categoryId, paymentMethodId: a.paymentMethodId }, key()],
      ["POST", "/expenses", { description: "x", amount: "1.00", occurredOn: date, categoryId: a.categoryId, paymentMethodId: a.paymentMethodId, attachmentIds: [b.attachmentId] }, key()],
      ["POST", "/payables", { description: "x", categoryId: b.categoryId, amount: "1.00", type: "ONCE", dueDate: date, startDate: date }, key()],
      ["POST", "/members", { name: "Cruzado", memberTypeId: b.memberTypeId }, {}],
      ["POST", "/team/invitations", { email: "cruzado@example.test", roles: ["FISCAL"], memberId: b.memberId }, {}],
      ["POST", "/ebd/students", { kind: "CHILD", name: "Criança", birthDate: `${Number(date.slice(0, 4)) - 8}-01-01`, guardianMemberId: b.memberId, guardianConsent: true }, {}],
      ["POST", "/ebd/enrollments", { studentId: a.studentId, classId: b.classId, periodId: a.periodId }, {}],
      ["POST", "/ebd/enrollments", { studentId: b.studentId, classId: a.classId, periodId: a.periodId }, {}],
      ["POST", "/ebd/lessons", { classId: b.classId, periodId: a.periodId, lessonDate: date }, {}],
      ["PUT", `/ebd/classes/${a.classId}/teachers`, { teachers: [{ memberId: b.teacherMemberId, role: "TEACHER" }] }, {}],
      ["POST", "/ebd/lessons", { classId: a.classId, periodId: a.periodId, lessonDate: date, taughtByMemberId: b.teacherMemberId }, {}],
      ["PUT", schedulePath, { version: scheduleVersion, services: [], events: [{ date, title: "Cruzado", ministryId: b.ministryId }] }, {}],
      ["PUT", schedulePath, { version: scheduleVersion, services: [{ date, regularServiceId: b.regularServiceId, leader: "Cruzado" }], events: [] }, {}],
    ];
    const before = await fingerprintB();
    const problems = [];
    for (const [method, path, body, headers] of cases) {
      const response = await h.request(method, path, { as: admin, tenant: A, body, headers });
      if (![404, 422].includes(response.status)) problems.push(`${method} ${path} ${JSON.stringify(body)} → ${response.status} ${response.data?.code ?? ""}`);
    }
    assert.deepEqual(problems, []);
    assert.deepEqual((await fingerprintB()).filter((part, index) => part !== before[index]), []);
  });
});
