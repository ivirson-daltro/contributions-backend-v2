const assert = require("node:assert/strict");
const { test } = require("node:test");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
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
const { permissionsForRoles } = require("../dist/common/authorization/permissions");
const {
  defaultLevel, effectiveLevel, mfaRoles, overridesFromRows, permissionsForRole, requiresMfa, resolvePermissions, seesAllEbdClasses,
} = require("../dist/common/authorization/role-access");
const { TenantContext } = require("../dist/common/tenant/tenant-context");
const { SettingsService } = require("../dist/modules/settings/settings.service");
const { SettingsController } = require("../dist/modules/settings/settings.controller");
const { roleAccessSchema } = require("../dist/modules/settings/role-access.dto");
const { REQUIRED_PERMISSIONS_KEY } = require("../dist/common/authorization/require-permissions.decorator");

const sorted = (list) => [...list].sort();

test("secretário: membresia, atas e documentos; painel e EBD só para consulta (padrão)", () => {
  const secretary = permissionsForRoles(["SECRETARY"]);
  assert.ok(secretary.includes("dashboard:read"));
  assert.ok(secretary.includes("members:write") && secretary.includes("members:manage"));
  assert.ok(secretary.includes("documents:write"));
  assert.ok(!secretary.some((permission) => permission.startsWith("contributions")));
  assert.ok(!secretary.some((permission) => /^(expenses|payables|month|fees|audit)/.test(permission)));
  assert.deepEqual(secretary.filter((permission) => permission.startsWith("ebd:")).sort(), ["ebd:read", "ebd:report"]);
  assert.deepEqual(
    ["dashboard", "members", "contributions", "documents", "ebd"].map((key) => defaultLevel("SECRETARY", key)),
    ["READ", "WRITE", "NONE", "WRITE", "READ"],
  );
});

test("sem ajuste vale exatamente o padrão do perfil, inclusive as nuances", () => {
  for (const role of ["TENANT_ADMIN", "TREASURER", "SECRETARY", "FISCAL", "PRESIDENT", "RELIGIOUS_EDUCATION", "EBD_SUPERINTENDENT", "EBD_TEACHER"]) {
    assert.deepEqual(sorted(permissionsForRole(role, {})), sorted(permissionsForRoles([role])), role);
    assert.deepEqual(resolvePermissions([role]), permissionsForRoles([role]), role);
  }
  // tesoureiro cadastra membros com nome e tipo (members:manage sem members:write)
  assert.ok(!permissionsForRole("TREASURER").includes("members:write"));
});

test("ajustes por módulo: sem acesso, só ver e ver e alterar", () => {
  const overrides = {
    SECRETARY: { contributions: "READ", dashboard: "NONE", ebd: "WRITE" },
    FISCAL: { members: "WRITE", contributions: "NONE" },
    PRESIDENT: { closings: "READ", ebd: "NONE" },
    TREASURER: { members: "READ" },
  };
  const secretary = permissionsForRole("SECRETARY", overrides);
  assert.ok(secretary.includes("contributions:read") && !secretary.includes("contributions:write"));
  assert.ok(!secretary.includes("dashboard:read"));
  assert.ok(["ebd:manage", "ebd:attendance", "ebd:lookup-members", "ebd:edit-member"].every((p) => secretary.includes(p)));

  const fiscal = permissionsForRole("FISCAL", overrides);
  assert.ok(fiscal.includes("members:write") && fiscal.includes("members:manage") && fiscal.includes("members:read-detail"));
  assert.ok(!fiscal.includes("contributions:read"));

  const president = permissionsForRole("PRESIDENT", overrides);
  assert.ok(president.includes("month:read") && !president.includes("month:reopen"), "só ver retira a reabertura");
  assert.ok(!president.some((p) => p.startsWith("ebd:")), "sem acesso retira também ebd:notes-read-all");

  const treasurer = permissionsForRole("TREASURER", overrides);
  assert.ok(treasurer.includes("members:read-list") && !treasurer.includes("members:manage"));
  assert.ok(treasurer.includes("catalogs:write"), "permissões fora dos módulos seguem o padrão");

  // o administrador não é configurável
  assert.deepEqual(sorted(permissionsForRole("TENANT_ADMIN", { TENANT_ADMIN: { contributions: "NONE" } })),
    sorted(permissionsForRoles(["TENANT_ADMIN"])));
  assert.equal(effectiveLevel("TENANT_ADMIN", "contributions", { TENANT_ADMIN: { contributions: "NONE" } }), "WRITE");
});

test("quem ganha um módulo financeiro ou de membros recebe os cadastros auxiliares para os formulários", () => {
  const teacher = permissionsForRole("EBD_TEACHER", { EBD_TEACHER: { members: "READ" } });
  assert.ok(teacher.includes("members:read-list") && teacher.includes("catalogs:read"));
  assert.ok(!permissionsForRole("EBD_TEACHER").includes("catalogs:read"));
});

test("recorte da EBD: professor só as próprias classes, mesmo com acesso ampliado", () => {
  assert.equal(seesAllEbdClasses(["SECRETARY"]), true);
  assert.equal(seesAllEbdClasses(["SECRETARY"], { SECRETARY: { ebd: "NONE" } }), false);
  assert.equal(seesAllEbdClasses(["FISCAL"], { FISCAL: { ebd: "READ" } }), true);
  assert.equal(seesAllEbdClasses(["EBD_TEACHER"], { EBD_TEACHER: { ebd: "WRITE" } }), false);
  assert.equal(seesAllEbdClasses(["TREASURER"]), false);
});

test("contexto da requisição aplica os ajustes da igreja", () => {
  const context = new TenantContext();
  context.run("req", () => {
    context.setTenant({ tenantId: "t", userId: "u", roles: ["SECRETARY"],
      roleAccess: { SECRETARY: { contributions: "WRITE" } } });
    const current = context.current();
    assert.ok(current.permissions.includes("contributions:write"));
    assert.equal(current.ebdAllClasses, true);
    assert.equal("roleAccess" in current, false);
  });
});

test("linhas gravadas inválidas são ignoradas", () => {
  assert.deepEqual(overridesFromRows([
    { role: "SECRETARY", module: "contributions", level: "READ" },
    { role: "TENANT_ADMIN", module: "contributions", level: "NONE" },
    { role: "SECRETARY", module: "inexistente", level: "READ" },
    { role: "FISCAL", module: "members", level: "TOTAL" },
  ]), { SECRETARY: { contributions: "READ" } });
});

test("contrato: só perfis configuráveis, módulos conhecidos e WRITE só onde há alteração", () => {
  assert.equal(roleAccessSchema.safeParse({ access: { SECRETARY: { contributions: "READ" } } }).success, true);
  assert.equal(roleAccessSchema.safeParse({ access: { TENANT_ADMIN: { contributions: "NONE" } } }).success, false);
  assert.equal(roleAccessSchema.safeParse({ access: { SECRETARY: { financeiro: "READ" } } }).success, false);
  assert.equal(roleAccessSchema.safeParse({ access: { SECRETARY: { dashboard: "WRITE" } } }).success, false);
  assert.equal(roleAccessSchema.safeParse({ access: { SECRETARY: { ebd: "TOTAL" } } }).success, false);
  for (const method of ["getRoleAccess", "updateRoleAccess"]) {
    assert.deepEqual(Reflect.getMetadata(REQUIRED_PERMISSIONS_KEY, SettingsController.prototype[method]), ["tenant-settings:write"]);
  }
});

function transactions(run, contexts = []) {
  const db = new Kysely({ dialect: new PostgresDialect({ pool: {} }) });
  const executor = new Proxy(db.getExecutor(), {
    get(target, property) {
      if (property === "executeQuery") return run;
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return { withTenantTx: async (context, callback) => {
    contexts.push(context);
    return callback({ getExecutor: () => executor });
  } };
}

test("gravação guarda só o que difere do padrão, devolve a matriz e audita", async () => {
  let rows = [{ role: "FISCAL", module: "members", level: "WRITE" }];
  const inserted = [];
  const audits = [];
  const service = new SettingsService(transactions(async ({ sql, parameters }) => {
    if (sql.includes("from tenant_settings") && sql.includes("for update")) return { rows: [{}] };
    if (sql.includes("select role, module, level from tenant_role_access")) return { rows };
    if (sql.includes("delete from tenant_role_access")) { rows = []; return { rows: [] }; }
    if (sql.includes("insert into tenant_role_access")) {
      const [, role, module, level] = parameters;
      inserted.push([role, module, level]);
      rows.push({ role, module, level });
      return { rows: [] };
    }
    throw new Error(`Consulta inesperada: ${sql}`);
  }), { record: async (_trx, entry) => { audits.push(entry); } });

  const before = await service.getRoleAccess("t", "u");
  assert.equal(before.access.FISCAL.members, "WRITE");
  assert.equal(before.defaults.FISCAL.members, "READ");
  assert.equal(before.access.SECRETARY.contributions, "NONE");
  assert.equal(before.roles.includes("TENANT_ADMIN"), false);
  assert.deepEqual(before.modules.find((item) => item.key === "dashboard"), { key: "dashboard", hasWrite: false });

  const view = await service.updateRoleAccess("t", "u", { access: {
    SECRETARY: { contributions: "READ", members: "WRITE" },
    FISCAL: { members: "READ" },
  } });
  assert.deepEqual(inserted, [["SECRETARY", "contributions", "READ"]], "iguais ao padrão não são gravados");
  assert.equal(view.access.SECRETARY.contributions, "READ");
  assert.equal(view.access.FISCAL.members, "READ");
  assert.equal(audits[0].action, "TENANT_ROLE_ACCESS_UPDATED");
  assert.equal(audits[0].before.access.FISCAL.members, "WRITE");
  assert.equal(audits[0].after.access.SECRETARY.contributions, "READ");
});

test("migração: tabela com RLS por igreja e leitura nas igrejas do usuário", async () => {
  const { PGlite } = require("@electric-sql/pglite");
  const db = new PGlite();
  const T1 = "a0000000-0000-4000-8000-000000000001";
  const T2 = "a0000000-0000-4000-8000-000000000002";
  const ANA = "e0000000-0000-4000-8000-000000000001";
  await db.exec(`
    create role ibg_api; create role anon; create role authenticated;
    create schema auth;
    create table auth.users (id uuid primary key);
    create function app_user_id() returns uuid language sql stable as $$ select nullif(current_setting('app.user_id', true), '')::uuid $$;
    create function app_tenant_id() returns uuid language sql stable as $$ select nullif(current_setting('app.tenant_id', true), '')::uuid $$;
    create table tenants (id uuid primary key);
    create table tenant_memberships (tenant_id uuid, user_id uuid);
    grant usage on schema public to ibg_api; grant usage on schema auth to ibg_api;
    grant select on tenant_memberships to ibg_api;
    insert into tenants values ('${T1}'), ('${T2}');
    insert into auth.users values ('${ANA}');
    insert into tenant_memberships values ('${T1}', '${ANA}');
  `);
  await db.exec(readFileSync(join(__dirname, "..", "supabase", "migrations", "20261203210000_tenant_role_access.sql"), "utf8"));
  await db.exec(`insert into tenant_role_access (tenant_id, role, module, level) values
    ('${T1}', 'SECRETARY', 'contributions', 'READ'), ('${T2}', 'FISCAL', 'members', 'WRITE')`);
  await assert.rejects(db.exec(`insert into tenant_role_access (tenant_id, role, module, level) values ('${T1}', 'SECRETARY', 'dashboard', 'WRITE')`));
  await assert.rejects(db.exec(`insert into tenant_role_access (tenant_id, role, module, level) values ('${T1}', 'TENANT_ADMIN', 'members', 'NONE')`));

  await db.exec(`set role ibg_api; select set_config('app.user_id', '${ANA}', false);`);
  const visible = await db.query("select tenant_id, role from tenant_role_access order by tenant_id");
  assert.deepEqual(visible.rows.map((row) => row.tenant_id), [T1], "só as igrejas do usuário");
  await db.exec(`select set_config('app.tenant_id', '${T1}', false)`);
  await assert.rejects(db.exec(`insert into tenant_role_access (tenant_id, role, module, level) values ('${T2}', 'SECRETARY', 'ebd', 'NONE')`));
  await db.exec(`delete from tenant_role_access where tenant_id = '${T2}'`);
  await db.exec("reset role");
  const all = await db.query("select count(*)::int as total from tenant_role_access");
  assert.equal(all.rows[0].total, 2, "a API não apaga ajustes de outra igreja");
});

test("MFA para os perfis que fazem escrita, seguindo os ajustes da igreja", () => {
  assert.deepEqual(mfaRoles(), ["TENANT_ADMIN", "TREASURER", "SECRETARY", "PRESIDENT", "EBD_SUPERINTENDENT", "EBD_TEACHER", "RELIGIOUS_EDUCATION"]);
  assert.equal(requiresMfa(permissionsForRole("FISCAL")), false);
  // liberar escrita para o fiscal passa a exigir MFA; tirar toda a escrita do secretário dispensa
  assert.ok(mfaRoles({ FISCAL: { expenses: "WRITE" } }).includes("FISCAL"));
  assert.ok(!mfaRoles({ SECRETARY: { members: "READ", documents: "READ" } }).includes("SECRETARY"));
  // a escala do mês também é escrita (F25)
  assert.ok(mfaRoles({ FISCAL: { schedule: "WRITE" } }).includes("FISCAL"));
  // contexto da requisição já resolve a exigência
  const context = new TenantContext();
  context.run("req", () => {
    context.setTenant({ tenantId: "t", userId: "u", roles: ["FISCAL"] });
    assert.equal(context.current().mfaRequired, false);
    context.setTenant({ tenantId: "t", userId: "u", roles: ["FISCAL"], roleAccess: { FISCAL: { payables: "WRITE" } } });
    assert.equal(context.current().mfaRequired, true);
  });
});

test("escala do mês: presidente e educação religiosa alteram; secretário, tesoureiro e fiscal consultam", () => {
  assert.deepEqual(
    ["TENANT_ADMIN", "PRESIDENT", "RELIGIOUS_EDUCATION", "SECRETARY", "TREASURER", "FISCAL", "EBD_SUPERINTENDENT", "EBD_TEACHER"]
      .map((role) => defaultLevel(role, "schedule")),
    ["WRITE", "WRITE", "WRITE", "READ", "READ", "READ", "NONE", "NONE"],
  );
  // o perfil novo só enxerga a escala por padrão; a igreja libera o resto em "Acesso dos perfis"
  assert.deepEqual(sorted(permissionsForRoles(["RELIGIOUS_EDUCATION"])), ["schedule:read", "schedule:write"]);
  assert.ok(permissionsForRole("RELIGIOUS_EDUCATION", { RELIGIOUS_EDUCATION: { members: "READ" } }).includes("members:read-list"));
});
