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
  CORS_ORIGINS: "http://localhost:4200,https://app.example.test",
});
require("reflect-metadata");
const { PlatformService } = require("../dist/modules/platform/platform.service");
const {
  changeAdminAccessSchema, inviteGlobalAdminSchema, platformAuditQuerySchema, setTenantStatusSchema,
} = require("../dist/modules/platform/platform.dto");
const { mapDatabaseError } = require("../dist/common/http/db-error-mapper");

const migrations = join(__dirname, "..", "supabase", "migrations");
const MARINA = "e0000000-0000-4000-8000-000000000001";
const PAULO = "e0000000-0000-4000-8000-000000000002";
const LUIZA = "e0000000-0000-4000-8000-000000000003";
const NEW_USER = "e0000000-0000-4000-8000-000000000009";
const TENANT = "a0000000-0000-4000-8000-000000000001";

test("contratos do console da plataforma", () => {
  assert.equal(setTenantStatusSchema.safeParse({ status: "CANCELLED", reason: "curto" }).success, true);
  assert.equal(setTenantStatusSchema.safeParse({ status: "CANCELLED", reason: "x" }).success, false);
  assert.equal(setTenantStatusSchema.safeParse({ status: "DELETED", reason: "Motivo válido" }).success, false);
  assert.equal(inviteGlobalAdminSchema.parse({ name: "Helena", email: " Helena@Exemplo.com " }).email, "helena@exemplo.com");
  assert.equal(changeAdminAccessSchema.safeParse({ action: "DELETE", reason: "Motivo válido" }).success, false);
  assert.equal(platformAuditQuerySchema.safeParse({ cursor: "2026-12-01T10:00:00.000Z|e0000000-0000-4000-8000-000000000001" }).success, true);
  assert.equal(platformAuditQuerySchema.safeParse({ cursor: "qualquer coisa" }).success, false);
  assert.equal(mapDatabaseError({ code: "P0001", message: "PLATFORM_SELF_CHANGE: x" }).code, "PLATFORM_SELF_CHANGE");
  assert.equal(mapDatabaseError({ code: "P0001", message: "ALREADY_PLATFORM_ADMIN: x" }).status, 409);
});

async function setup() {
  const { PGlite } = require("@electric-sql/pglite");
  const db = new PGlite();
  const tenancy = readFileSync(join(migrations, "20261112120002_tenancy_access.sql"), "utf8");
  const lastAdminGuard = /create or replace function v2_guard_last_platform_admin\(\)[\s\S]*?for each row execute function v2_guard_last_platform_admin\(\);/
    .exec(tenancy)[0];
  await db.exec(`
    create role ibg_platform; create role ibg_api; create role anon; create role authenticated;
    create schema auth;
    create table auth.users (id uuid primary key, email text);
    create table auth.mfa_factors (user_id uuid, status text);
    create function app_user_id() returns uuid language sql stable as $$ select nullif(current_setting('app.user_id', true), '')::uuid $$;
    create function app_tenant_id() returns uuid language sql stable as $$ select nullif(current_setting('app.tenant_id', true), '')::uuid $$;
    create function v2_audit_append_only() returns trigger language plpgsql as $$ begin raise exception 'AUDIT_IMMUTABLE'; end $$;
    create function v2_seed_tenant_defaults(p uuid) returns void language sql as $$ select $$;
    create function v2_ensure_audit_partition(p date) returns void language sql as $$ select $$;
    create table tenants (id uuid primary key, slug text not null unique, name text not null, document text,
      status text not null default 'TRIAL', timezone text not null default 'America/Sao_Paulo', trial_ends_at timestamptz,
      created_at timestamptz not null default now(), updated_at timestamptz not null default now());
    create table user_profiles (user_id uuid primary key, display_name text, created_at timestamptz not null default now());
    create table platform_admins (user_id uuid primary key, status text not null default 'ACTIVE', created_by uuid,
      created_at timestamptz not null default now());
    ${lastAdminGuard}
    create table tenant_memberships (id uuid primary key default gen_random_uuid(), tenant_id uuid, user_id uuid,
      member_id uuid, status text not null default 'ACTIVE', updated_at timestamptz default now(),
      constraint tenant_memberships_user_uk unique (tenant_id, user_id));
    create table membership_roles (tenant_id uuid, membership_id uuid, role text, granted_by uuid);
    create table members (id uuid primary key default gen_random_uuid(), tenant_id uuid, deleted_at timestamptz);
    create table attachments (tenant_id uuid, size_bytes bigint, status text);
    create table invitations (id uuid primary key default gen_random_uuid(), tenant_id uuid, email text, name text,
      member_id uuid, roles text[], token_hash text, expires_at timestamptz, accepted_at timestamptz,
      accepted_user_id uuid, revoked_at timestamptz, created_by uuid, created_by_platform boolean not null default false);
    alter table invitations enable row level security;
    create policy tenant_isolation on invitations using (true);
    create table audit_log (tenant_id uuid, actor_user_id uuid, actor_membership_id uuid, action text, entity text,
      entity_id text, "before" jsonb, "after" jsonb, source text);
  `);
  const platform = readFileSync(join(migrations, "20261112120010_platform.sql"), "utf8")
    .replace(/^do \$\$[\s\S]*?end \$\$;/m, "");
  await db.exec(platform);
  await db.exec(readFileSync(join(migrations, "20261202100000_platform_console.sql"), "utf8"));
  await db.exec(readFileSync(join(migrations, "20261203200000_tenant_cancel_request.sql"), "utf8"));
  await db.exec(readFileSync(join(migrations, "20261204120000_platform_user_lookup.sql"), "utf8"));
  await db.exec(`
    insert into auth.users values ('${MARINA}', 'marina@exemplo.com'), ('${PAULO}', 'paulo@exemplo.com'),
      ('${LUIZA}', 'luiza@exemplo.com'), ('${NEW_USER}', 'helena@exemplo.com');
    insert into auth.mfa_factors values ('${MARINA}', 'verified'), ('${PAULO}', 'unverified');
    insert into user_profiles (user_id, display_name) values ('${MARINA}', 'Marina Costa'), ('${PAULO}', 'Paulo Mendes');
    insert into platform_admins (user_id, status) values ('${MARINA}', 'ACTIVE'), ('${PAULO}', 'ACTIVE'), ('${LUIZA}', 'SUSPENDED');
    insert into tenants (id, slug, name, document, status, created_at)
      values ('${TENANT}', 'renovar', 'Igreja Renovar', '12345678000190', 'TRIAL', now() - interval '2 days');
  `);

  const kysely = new Kysely({ dialect: new PostgresDialect({ pool: {} }) });
  const base = kysely.getExecutor();
  const executor = (conn) => new Proxy(base, {
    get(target, prop) {
      if (prop === "executeQuery") return async (compiled) => conn.query(compiled.sql, [...compiled.parameters]);
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  // Banco da plataforma (role ibg_platform na API): o serviço abre a transação e grava app.user_id
  const platformDb = {
    getExecutor: () => executor(db),
    transaction: () => ({ execute: (callback) => db.transaction((tx) => callback({ getExecutor: () => executor(tx) })) }),
  };
  const database = { getExecutor: () => executor(db) };
  const supabase = {
    created: [],
    resets: [],
    auth: {
      admin: {
        createUser: async ({ email }) => {
          supabase.created.push(email);
          await db.query("insert into auth.users values ($1, $2)", ["e0000000-0000-4000-8000-0000000000aa", email]);
          return { data: { user: { id: "e0000000-0000-4000-8000-0000000000aa" } }, error: null };
        },
        deleteUser: async () => ({ error: null }),
      },
      resetPasswordForEmail: async (email, options) => {
        supabase.resets.push({ email, ...options });
        return { error: null };
      },
    },
  };
  const service = new PlatformService(database, platformDb, supabase);
  return { db, service, supabase };
}

const marina = { userId: MARINA, aal: "aal2" };

test("pedido de cancelamento registrado pela igreja aparece na grade e no detalhe da plataforma", async () => {
  const { db, service } = await setup();
  let list = await service.listTenants(marina);
  assert.equal(list.items[0].cancelRequest, null);

  await db.query(
    "update tenants set cancel_requested_at = $2, cancel_request_reason = $3, cancel_requested_by = $4 where id = $1",
    [TENANT, "2026-12-03T15:00:00Z", "Igreja vai se unir a outra congregação", PAULO],
  );
  list = await service.listTenants(marina);
  assert.equal(list.items[0].cancelRequest.reason, "Igreja vai se unir a outra congregação");
  assert.equal(list.items[0].cancelRequest.requestedBy, "Paulo Mendes");
  assert.equal(new Date(list.items[0].cancelRequest.requestedAt).toISOString(), "2026-12-03T15:00:00.000Z");
  const detail = await service.getTenant(marina, TENANT);
  assert.equal(detail.cancelRequest.reason, "Igreja vai se unir a outra congregação");

  await assert.rejects(db.query("update tenants set cancel_request_reason = $2 where id = $1", [TENANT, "abc"]));
  await assert.rejects(db.query("update tenants set cancel_requested_at = null where id = $1", [TENANT]));
});

test("detalhe da igreja, status com motivo, convite pendente e histórico", async () => {
  const { db, service } = await setup();
  await assert.rejects(service.getTenant({ userId: MARINA, aal: "aal1" }, TENANT), (error) => error.getResponse().code === "MFA_REQUIRED");
  await assert.rejects(service.getTenant({ userId: LUIZA, aal: "aal2" }, TENANT), (error) => error.getResponse().code === "FORBIDDEN");

  const issued = await service.issueAdminInvitation(marina, TENANT, { email: "paula@exemplo.com", name: "Paula Andrade" });
  let detail = await service.getTenant(marina, TENANT);
  assert.equal(detail.document, "12345678000190");
  assert.equal(detail.hasActiveTenantAdmin, false);
  assert.deepEqual([detail.pendingInvitation.id, detail.pendingInvitation.email, detail.pendingInvitation.name],
    [issued.invitation.id, "paula@exemplo.com", "Paula Andrade"]);
  assert.deepEqual(detail.metrics, { activeUsers: 0, activeMembers: 0, storageBytes: 0 });

  detail = await service.setTenantStatus(marina, TENANT, { status: "SUSPENDED", reason: "Inadimplência de teste" });
  assert.equal(detail.status, "SUSPENDED");
  assert.deepEqual(detail.history.map((item) => item.action),
    ["platform.tenant.status_changed", "platform.admin_invitation.issued"]);
  assert.equal(detail.history[0].actor, "Marina Costa");
  assert.deepEqual(detail.history[0].detail, { from: "TRIAL", to: "SUSPENDED", reason: "Inadimplência de teste" });

  detail = await service.revokeAdminInvitation(marina, TENANT, issued.invitation.id);
  assert.equal(detail.pendingInvitation, null);
  await assert.rejects(service.revokeAdminInvitation(marina, TENANT, issued.invitation.id),
    (error) => error.getResponse().code === "NOT_FOUND");

  await service.setTenantStatus(marina, TENANT, { status: "CANCELLED", reason: "Encerramento solicitado" });
  await assert.rejects(service.setTenantStatus(marina, TENANT, { status: "ACTIVE", reason: "Tentando reativar" }),
    (error) => mapDatabaseError(error)?.code === "TENANT_CANCELLED_IRREVERSIBLE");
  const tenantLog = (await db.query("select action from audit_log where tenant_id = $1", [TENANT])).rows.length;
  assert.equal(tenantLog, 4, "atos da plataforma também ficam na auditoria da igreja");
});

test("administradores globais: lista com MFA, convite e mudança de acesso com motivo", async () => {
  const { db, service, supabase } = await setup();
  let admins = (await service.listAdmins(marina)).items;
  assert.deepEqual(admins.map((admin) => [admin.name ?? admin.email, admin.status, admin.mfaEnabled, admin.isSelf]), [
    ["Marina Costa", "ACTIVE", true, true],
    ["Paulo Mendes", "ACTIVE", false, false],
    ["luiza@exemplo.com", "SUSPENDED", false, false],
  ]);

  const existing = await service.inviteAdmin(marina, { name: "Helena Dias", email: "helena@exemplo.com" }, "https://app.example.test");
  assert.deepEqual([existing.accountCreated, existing.emailSent], [false, false]);
  await assert.rejects(service.inviteAdmin(marina, { name: "Helena Dias", email: "helena@exemplo.com" }),
    (error) => mapDatabaseError(error)?.code === "ALREADY_PLATFORM_ADMIN");

  const created = await service.inviteAdmin(marina, { name: "Felipe Almeida", email: "felipe@exemplo.com" }, "https://malicioso.test");
  assert.deepEqual([created.accountCreated, created.emailSent], [true, true]);
  assert.deepEqual(supabase.created, ["felipe@exemplo.com"]);
  assert.deepEqual(supabase.resets, [{ email: "felipe@exemplo.com", redirectTo: "http://localhost:4200/reset-password" }]);
  const profile = (await db.query("select display_name from user_profiles where user_id = $1", [created.userId])).rows[0];
  assert.equal(profile.display_name, "Felipe Almeida");

  await assert.rejects(service.changeAdminAccess(marina, MARINA, { action: "SUSPEND", reason: "Teste de bloqueio" }),
    (error) => error.getResponse().code === "PLATFORM_SELF_CHANGE");
  admins = (await service.changeAdminAccess(marina, PAULO, { action: "SUSPEND", reason: "Afastamento temporário" })).items;
  assert.equal(admins.find((admin) => admin.userId === PAULO).status, "SUSPENDED");
  admins = (await service.changeAdminAccess(marina, LUIZA, { action: "REACTIVATE", reason: "Retorno às atividades" })).items;
  assert.equal(admins.find((admin) => admin.userId === LUIZA).status, "ACTIVE");
  admins = (await service.changeAdminAccess(marina, LUIZA, { action: "REMOVE", reason: "Saiu da equipe" })).items;
  assert.equal(admins.some((admin) => admin.userId === LUIZA), false);
  const log = (await db.query(`select detail->>'reason' as reason from platform_audit_log where action = 'platform.admin.removed'`)).rows;
  assert.deepEqual(log, [{ reason: "Saiu da equipe" }]);
});

test("auditoria da plataforma filtra e pagina por cursor", async () => {
  const { service } = await setup();
  await service.issueAdminInvitation(marina, TENANT, { email: "paula@exemplo.com", name: "Paula Andrade" });
  await service.setTenantStatus(marina, TENANT, { status: "ACTIVE", reason: "Contrato assinado" });
  await service.changeAdminAccess(marina, PAULO, { action: "SUSPEND", reason: "Afastamento temporário" });

  const first = await service.audit(marina, { limit: 2 });
  assert.equal(first.items.length, 2);
  assert.deepEqual(first.items.map((item) => item.action), ["platform.admin.status_changed", "platform.tenant.status_changed"]);
  assert.equal(first.items[1].tenant, "Igreja Renovar");
  assert.equal(first.items[1].actor, "Marina Costa");
  assert.ok(first.meta.next);
  const second = await service.audit(marina, { limit: 2, cursor: first.meta.next });
  assert.deepEqual(second.items.map((item) => item.action), ["platform.admin_invitation.issued"]);
  assert.equal(second.meta.next, null);

  const filtered = await service.audit(marina, { tenantId: TENANT, action: "platform.tenant.status_changed" });
  assert.equal(filtered.items.length, 1);
  const byActor = await service.audit(marina, { actor: PAULO });
  assert.equal(byActor.items.length, 0);
});
