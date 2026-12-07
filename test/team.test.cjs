const assert = require("node:assert/strict");
const { test } = require("node:test");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { createHash } = require("node:crypto");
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
const { TeamService } = require("../dist/modules/team/team.service");
const { TeamController } = require("../dist/modules/team/team.controller");
const { createInvitationSchema, updateRolesSchema, updateStatusSchema } = require("../dist/modules/team/team.dto");
const { REQUIRED_PERMISSIONS_KEY } = require("../dist/common/authorization/require-permissions.decorator");
const { ROLE_PERMISSIONS } = require("../dist/common/authorization/permissions");
const { mapDatabaseError } = require("../dist/common/http/db-error-mapper");

const migrations = join(__dirname, "..", "supabase", "migrations");
const TENANT = "00000000-0000-4000-8000-000000000001";
const OTHER_TENANT = "00000000-0000-4000-8000-000000000002";
const ANA = "00000000-0000-4000-8000-0000000000a1";
const RICARDO = "00000000-0000-4000-8000-0000000000b2";
const BEATRIZ = "00000000-0000-4000-8000-0000000000c3";
const M_ANA = "00000000-0000-4000-8000-00000000000a";
const M_RICARDO = "00000000-0000-4000-8000-00000000000b";
const M_BEATRIZ = "00000000-0000-4000-8000-00000000000c";
const MEMBER = "00000000-0000-4000-8000-0000000000d1";

test("contratos e permissões de usuários e convites", () => {
  assert.equal(createInvitationSchema.safeParse({ email: " Pessoa@Exemplo.com ", roles: ["TREASURER", "FISCAL"] }).data.email,
    "pessoa@exemplo.com");
  assert.equal(createInvitationSchema.safeParse({ email: "x@y.com", roles: [] }).success, false);
  assert.equal(createInvitationSchema.safeParse({ email: "x@y.com", roles: ["FISCAL", "FISCAL"] }).success, false);
  assert.equal(createInvitationSchema.safeParse({ email: "x@y.com", roles: ["ADMIN"] }).success, false);
  assert.equal(updateRolesSchema.safeParse({ roles: ["FISCAL"], reason: "ok" }).success, false);
  assert.equal(updateStatusSchema.safeParse({ status: "INVITED", reason: "Motivo válido" }).success, false);
  for (const method of ["overview", "createInvitation", "resendInvitation", "revokeInvitation", "updateRoles", "updateStatus", "linkMember"]) {
    assert.deepEqual(Reflect.getMetadata(REQUIRED_PERMISSIONS_KEY, TeamController.prototype[method]), ["users:manage"]);
  }
  for (const role of ["TREASURER", "SECRETARY", "FISCAL", "PRESIDENT"]) assert.ok(!ROLE_PERMISSIONS[role].includes("users:manage"));
  assert.equal(mapDatabaseError({ code: "23505", constraint: "invitations_one_pending" }).code, "INVITATION_PENDING");
  assert.equal(mapDatabaseError({ code: "23505", constraint: "tenant_memberships_member_uk" }).code, "MEMBER_ALREADY_LINKED");
});

async function setup() {
  const { PGlite } = require("@electric-sql/pglite");
  const db = new PGlite();
  const tenancy = readFileSync(join(migrations, "20261112120002_tenancy_access.sql"), "utf8");
  const guard = /create or replace function v2_guard_last_tenant_admin\(\)[\s\S]*?end \$\$;/.exec(tenancy)[0];
  const team = readFileSync(join(migrations, "20261201100000_team_access.sql"), "utf8")
    .replace(/^(revoke|grant) .*$/gm, "");
  await db.exec(`
    create schema auth;
    create table auth.users (id uuid primary key, email text);
    create table auth.mfa_factors (user_id uuid, status text);
    create function app_tenant_id() returns uuid language sql stable as $$ select nullif(current_setting('app.tenant_id', true), '')::uuid $$;
    create table tenants (id uuid primary key, status text not null default 'ACTIVE');
    create table tenant_settings (tenant_id uuid primary key);
    create table tenant_role_access (tenant_id uuid, role text, module text, level text);
    create table user_profiles (user_id uuid primary key, display_name text);
    create table members (id uuid primary key, tenant_id uuid, name text, status text default 'ACTIVE');
    create table tenant_memberships (
      id uuid primary key default gen_random_uuid(), tenant_id uuid not null, user_id uuid not null, member_id uuid,
      status text not null default 'ACTIVE' check (status in ('INVITED','ACTIVE','SUSPENDED','REMOVED')),
      created_at timestamptz not null default now(), updated_at timestamptz not null default now(),
      constraint tenant_memberships_user_uk unique (tenant_id, user_id));
    create unique index tenant_memberships_member_uk on tenant_memberships (tenant_id, member_id)
      where member_id is not null and status <> 'REMOVED';
    create table membership_roles (tenant_id uuid not null, membership_id uuid not null references tenant_memberships(id),
      role text not null, granted_by uuid, granted_at timestamptz default now(), primary key (membership_id, role));
    create table invitations (
      id uuid primary key default gen_random_uuid(), tenant_id uuid not null, email text not null, name text, member_id uuid,
      roles text[] not null, token_hash text not null unique, expires_at timestamptz not null, accepted_at timestamptz,
      accepted_user_id uuid, revoked_at timestamptz, created_by uuid, created_by_platform boolean not null default false,
      created_at timestamptz not null default clock_timestamp());
    create unique index invitations_one_pending on invitations (tenant_id, email) where accepted_at is null and revoked_at is null;
    create table audit_log (tenant_id uuid, actor_user_id uuid, action text, entity text, entity_id text,
      "before" jsonb, "after" jsonb, reason text, created_at timestamptz default clock_timestamp());
  `);
  await db.exec(guard);
  await db.exec(`
    create trigger trg_last_tenant_admin_roles before delete or update of role on membership_roles
      for each row execute function v2_guard_last_tenant_admin();
    create trigger trg_last_tenant_admin_memberships before delete or update of status on tenant_memberships
      for each row execute function v2_guard_last_tenant_admin();
  `);
  await db.exec(team);

  await db.query("insert into tenants (id) values ($1), ($2)", [TENANT, OTHER_TENANT]);
  await db.query("insert into tenant_settings (tenant_id) values ($1), ($2)", [TENANT, OTHER_TENANT]);
  await db.query(`insert into auth.users values ($1,'ana@exemplo.com'),($2,'ricardo@exemplo.com'),($3,'beatriz@exemplo.com')`,
    [ANA, RICARDO, BEATRIZ]);
  await db.query("insert into auth.mfa_factors values ($1,'verified'), ($2,'unverified')", [RICARDO, BEATRIZ]);
  await db.query(`insert into user_profiles values ($1,'Ana Martins'),($2,'Ricardo Almeida'),($3,'Beatriz Santos')`,
    [ANA, RICARDO, BEATRIZ]);
  await db.query(`insert into tenant_memberships (id, tenant_id, user_id) values ($1,$4,$5),($2,$4,$6),($3,$4,$7)`,
    [M_ANA, M_RICARDO, M_BEATRIZ, TENANT, ANA, RICARDO, BEATRIZ]);
  await db.query(`insert into membership_roles (tenant_id, membership_id, role) values
    ($1,$2,'TENANT_ADMIN'),($1,$3,'TREASURER'),($1,$3,'FISCAL'),($1,$4,'SECRETARY')`, [TENANT, M_ANA, M_RICARDO, M_BEATRIZ]);
  await db.query("insert into members (id, tenant_id, name) values ($1,$2,'Beatriz Santos')", [MEMBER, TENANT]);

  const kysely = new Kysely({ dialect: new PostgresDialect({ pool: {} }) });
  const base = kysely.getExecutor();
  const executor = (conn) => new Proxy(base, {
    get(target, prop) {
      if (prop === "executeQuery") return async (compiled) => conn.query(compiled.sql, [...compiled.parameters]);
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const transactions = {
    withTenantTx: async ({ tenantId }, callback) => db.transaction(async (tx) => {
      await tx.query("select set_config('app.tenant_id', $1, true)", [tenantId]);
      return callback({ getExecutor: () => executor(tx) });
    }),
  };
  const audit = { record: async (trx, record) => {
    await trx.getExecutor().executeQuery({ sql: `insert into audit_log (tenant_id, actor_user_id, action, entity, entity_id, "before", "after", reason)
      values ($1,$2,$3,$4,$5,$6,$7,$8)`, parameters: [TENANT, ANA, record.action, record.entity, record.entityId ?? null,
      record.before === undefined ? null : JSON.stringify(record.before),
      record.after === undefined ? null : JSON.stringify(record.after), record.reason ?? null] });
  } };
  return { db, service: new TeamService(transactions, audit) };
}

const code = (expected) => (error) => error.getResponse?.().code === expected || mapDatabaseError(error)?.code === expected;

test("ciclo real: lista, convites, perfis, situação, vínculo e proteção do último administrador", async () => {
  const { db, service } = await setup();

  const overview = await service.overview(TENANT, ANA);
  assert.deepEqual(overview.users.map((user) => [user.name, user.email, user.roles, user.mfaEnabled, user.isSelf]), [
    ["Ana Martins", "ana@exemplo.com", ["TENANT_ADMIN"], false, true],
    ["Beatriz Santos", "beatriz@exemplo.com", ["SECRETARY"], false, false],
    ["Ricardo Almeida", "ricardo@exemplo.com", ["FISCAL", "TREASURER"], true, false],
  ]);
  // MFA para os perfis que alteram algo; o fiscal (só consulta) fica de fora
  assert.deepEqual(overview.requireMfaRoles, ["TENANT_ADMIN", "TREASURER", "SECRETARY", "PRESIDENT", "EBD_SUPERINTENDENT", "EBD_TEACHER", "RELIGIOUS_EDUCATION"]);
  assert.equal(overview.invitationTtlDays, 7);

  // Convite: token só aparece uma vez, banco guarda o hash
  const created = await service.createInvitation(TENANT, ANA, { email: "julia@exemplo.com", name: "Júlia Ribeiro", roles: ["SECRETARY"] });
  assert.match(created.token, /^invite_/);
  assert.equal(created.invitation.status, "PENDING");
  assert.equal(created.invitation.createdBy, "Ana Martins");
  const stored = (await db.query("select token_hash from invitations where id = $1", [created.invitation.id])).rows[0];
  assert.equal(stored.token_hash, createHash("sha256").update(created.token).digest("hex"));
  await assert.rejects(service.createInvitation(TENANT, ANA, { email: "julia@exemplo.com", roles: ["FISCAL"] }), code("INVITATION_PENDING"));
  await assert.rejects(service.createInvitation(TENANT, ANA, { email: "RICARDO@exemplo.com", roles: ["FISCAL"] }), code("ALREADY_HAS_ACCESS"));

  // Reenvio troca o link e renova a validade
  await db.query("update invitations set expires_at = now() - interval '1 day' where id = $1", [created.invitation.id]);
  assert.equal((await service.overview(TENANT, ANA)).invitations[0].status, "EXPIRED");
  const resent = await service.resendInvitation(TENANT, ANA, created.invitation.id);
  assert.notEqual(resent.token, created.token);
  assert.equal(resent.invitation.status, "PENDING");
  assert.equal((await db.query("select count(*)::int as n from invitations where token_hash = $1",
    [createHash("sha256").update(created.token).digest("hex")])).rows[0].n, 0);

  // Convites da plataforma são somente leitura; de outra igreja não aparecem
  await db.query(`insert into invitations (tenant_id, email, roles, token_hash, expires_at, created_by_platform)
    values ($1,'admin@exemplo.com','{TENANT_ADMIN}','h1', now() + interval '7 days', true),
           ($2,'outra@exemplo.com','{FISCAL}','h2', now() + interval '7 days', false)`, [TENANT, OTHER_TENANT]);
  const withPlatform = await service.overview(TENANT, ANA);
  assert.deepEqual(withPlatform.invitations.map((item) => [item.email, item.createdByPlatform]),
    [["admin@exemplo.com", true], ["julia@exemplo.com", false]]);
  await assert.rejects(service.revokeInvitation(TENANT, ANA, withPlatform.invitations[0].id), code("PLATFORM_INVITATION_READONLY"));
  await service.revokeInvitation(TENANT, ANA, created.invitation.id);
  await assert.rejects(service.resendInvitation(TENANT, ANA, created.invitation.id), code("INVITATION_NOT_FOUND"));

  // Perfis: o administrador pode alterar os próprios perfis, mas não deixar a igreja sem administrador (D10)
  await assert.rejects(service.updateRoles(TENANT, ANA, M_ANA, { roles: ["FISCAL"], reason: "Tentativa própria" }), code("LAST_TENANT_ADMIN"));
  const promoted = await service.updateRoles(TENANT, ANA, M_RICARDO, {
    roles: ["TENANT_ADMIN", "TREASURER", "FISCAL"], reason: "Ricardo passa a apoiar a administração",
  });
  assert.deepEqual(promoted.roles, ["FISCAL", "TENANT_ADMIN", "TREASURER"]);
  const audit = (await db.query("select action, reason, \"before\", \"after\" from audit_log where action = 'membership.roles_changed'")).rows[0];
  assert.deepEqual([audit.reason, audit.before.roles, audit.after.roles],
    ["Ricardo passa a apoiar a administração", ["FISCAL", "TREASURER"], ["FISCAL", "TENANT_ADMIN", "TREASURER"]]);

  // Último administrador ativo é protegido pelo banco (Ana é a única fora o Ricardo)
  await service.updateStatus(TENANT, ANA, M_RICARDO, { status: "SUSPENDED", reason: "Afastamento temporário" });
  const suspended = (await service.overview(TENANT, ANA)).users.find((user) => user.membershipId === M_RICARDO);
  assert.deepEqual([suspended.status, suspended.statusReason], ["SUSPENDED", "Afastamento temporário"]);
  await assert.rejects(service.updateRoles(TENANT, RICARDO, M_ANA, { roles: ["FISCAL"], reason: "Remover a última administradora" }),
    code("LAST_TENANT_ADMIN"));
  await assert.rejects(service.updateStatus(TENANT, RICARDO, M_ANA, { status: "SUSPENDED", reason: "Suspender a última" }),
    code("LAST_TENANT_ADMIN"));
  await service.updateStatus(TENANT, ANA, M_RICARDO, { status: "ACTIVE", reason: "Retorno às atividades" });

  // Vínculo com cadastro de membro: um por associação ativa
  const linked = await service.linkMember(TENANT, ANA, M_BEATRIZ, { memberId: MEMBER });
  assert.deepEqual(linked.member, { id: MEMBER, name: "Beatriz Santos", status: "ACTIVE" });
  await assert.rejects(service.linkMember(TENANT, ANA, M_RICARDO, { memberId: MEMBER }), code("MEMBER_ALREADY_LINKED"));
  await assert.rejects(service.createInvitation(TENANT, ANA, { email: "nova@exemplo.com", roles: ["FISCAL"], memberId: MEMBER }),
    code("MEMBER_ALREADY_LINKED"));
  assert.equal((await service.linkMember(TENANT, ANA, M_BEATRIZ, { memberId: null })).member, null);

  // Remoção tira o acesso e os perfis; a pessoa pode ser convidada de novo
  const removed = await service.updateStatus(TENANT, ANA, M_BEATRIZ, { status: "REMOVED", reason: "Saiu da secretaria" });
  assert.equal(removed.status, "REMOVED");
  assert.equal((await service.overview(TENANT, ANA)).users.some((user) => user.membershipId === M_BEATRIZ), false);
  assert.equal((await db.query("select count(*)::int as n from membership_roles where membership_id = $1", [M_BEATRIZ])).rows[0].n, 0);
  await service.createInvitation(TENANT, ANA, { email: "beatriz@exemplo.com", roles: ["FISCAL"] });
  await assert.rejects(service.updateStatus(TENANT, ANA, M_BEATRIZ, { status: "ACTIVE", reason: "Reativar removida" }), code("USER_NOT_FOUND"));
  await db.close();
});
