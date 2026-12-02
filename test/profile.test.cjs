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
const { ProfileService } = require("../dist/modules/profile/profile.service");
const { ProfileController } = require("../dist/modules/profile/profile.controller");
const { updateProfileSchema } = require("../dist/modules/profile/profile.dto");
const { REQUIRED_PERMISSIONS_KEY } = require("../dist/common/authorization/require-permissions.decorator");

const TENANT = "00000000-0000-4000-8000-000000000001";
const ANA = "00000000-0000-4000-8000-0000000000a1";
const BIA = "00000000-0000-4000-8000-0000000000b2";
const M_ANA = "00000000-0000-4000-8000-00000000000a";
const M_BIA = "00000000-0000-4000-8000-00000000000b";
const MEMBER = "00000000-0000-4000-8000-0000000000d1";
const TYPE = "00000000-0000-4000-8000-0000000000e1";

test("contrato do perfil: sem permissão específica e sem tipo/situação do membro", () => {
  const parsed = updateProfileSchema.parse({ displayName: "  Ana Martins ", contact: { email: "", phone: " (11) 9999-0000 ", city: "  " } });
  assert.equal(parsed.displayName, "Ana Martins");
  // contact substitui o contato inteiro: campo omitido vira nulo
  assert.deepEqual(parsed.contact, { email: null, phone: "(11) 9999-0000", gender: null, birthDate: null, zipCode: null, street: null, number: null,
    complement: null, neighborhood: null, city: null, state: null });
  assert.equal(updateProfileSchema.safeParse({ displayName: "a" }).success, false);
  assert.equal(updateProfileSchema.safeParse({ displayName: "Ana", contact: { email: "invalido" } }).success, false);
  assert.equal(updateProfileSchema.safeParse({ displayName: "Ana", contact: { status: "INACTIVE" } }).success, false);
  assert.equal(updateProfileSchema.safeParse({ displayName: "Ana", contact: { memberTypeId: MEMBER } }).success, false);
  for (const method of ["get", "update"]) {
    assert.equal(Reflect.getMetadata(REQUIRED_PERMISSIONS_KEY, ProfileController.prototype[method]), undefined);
  }
});

async function setup() {
  const { PGlite } = require("@electric-sql/pglite");
  const db = new PGlite();
  await db.exec(`
    create table user_profiles (user_id uuid primary key, display_name text, avatar_key text, avatar_updated_at timestamptz);
    create table member_types (id uuid primary key, tenant_id uuid not null, description text not null);
    create table members (id uuid primary key, tenant_id uuid not null, name text not null, status text not null default 'ACTIVE',
      member_type_id uuid, gender text, birth_date date, entry_date date, baptism_date date,
      email text, phone text, zip_code text, street text, number text, complement text, neighborhood text, city text, state text,
      deleted_at timestamptz);
    create table tenant_memberships (id uuid primary key, tenant_id uuid not null, user_id uuid not null, member_id uuid);
    create table audit_log (action text, entity text, entity_id text, "before" jsonb, "after" jsonb);
    insert into member_types values ('${TYPE}', '${TENANT}', 'Membro');
    insert into members (id, tenant_id, name, email, phone, city, member_type_id, entry_date, baptism_date)
      values ('${MEMBER}', '${TENANT}', 'Ana Martins', 'ana@casa.com', '1111', 'Salvador', '${TYPE}', '2002-04-28', '2003-02-09');
    insert into tenant_memberships values ('${M_ANA}', '${TENANT}', '${ANA}', '${MEMBER}'), ('${M_BIA}', '${TENANT}', '${BIA}', null);
    insert into user_profiles values ('${ANA}', 'Ana');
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
  const transactions = {
    withTenantTx: async (_context, callback) => db.transaction((tx) => callback({ getExecutor: () => executor(tx) })),
  };
  const audit = { record: async (trx, record) => {
    await trx.getExecutor().executeQuery({ sql: `insert into audit_log values ($1,$2,$3,$4,$5)`, parameters: [
      record.action, record.entity, record.entityId, JSON.stringify(record.before), JSON.stringify(record.after)] });
  } };
  return { db, service: new ProfileService(transactions, audit) };
}

test("perfil com membro vinculado: altera nome e contato, preserva tipo/situação e audita", async () => {
  const { db, service } = await setup();
  const ana = { userId: ANA, email: "ana.login@exemplo.com" };

  const current = await service.get(TENANT, M_ANA, ana);
  assert.equal(current.displayName, "Ana");
  assert.equal(current.loginEmail, "ana.login@exemplo.com");
  assert.equal(current.member.email, "ana@casa.com");
  assert.equal(current.member.city, "Salvador");
  assert.deepEqual([current.member.memberType, current.member.status, current.member.entryDate, current.member.baptismDate],
    ["Membro", "ACTIVE", "2002-04-28", "2003-02-09"]);

  const updated = await service.update(TENANT, M_ANA, ana, updateProfileSchema.parse({
    displayName: "Ana Martins",
    contact: { email: "ana@novo.com", phone: "1111", gender: "Feminino", birthDate: "1990-05-01", zipCode: "40000-000", city: "Salvador", state: "BA" },
  }));
  assert.equal(updated.displayName, "Ana Martins");
  assert.deepEqual({ email: updated.member.email, zipCode: updated.member.zipCode, state: updated.member.state, street: updated.member.street },
    { email: "ana@novo.com", zipCode: "40000-000", state: "BA", street: null });
  const member = (await db.query(`select name, status, member_type_id, entry_date::text, birth_date::text, gender from members where id = $1`, [MEMBER])).rows[0];
  assert.deepEqual(member, { name: "Ana Martins", status: "ACTIVE", member_type_id: TYPE, entry_date: "2002-04-28", birth_date: "1990-05-01", gender: "Feminino" });

  const log = (await db.query(`select action, entity, entity_id, "after" from audit_log`)).rows;
  assert.equal(log.length, 1);
  assert.deepEqual([log[0].action, log[0].entity, log[0].entity_id], ["PROFILE_UPDATED", "member", MEMBER]);
  assert.deepEqual(log[0].after.changedFields, ["displayName", "email", "gender", "birthDate", "zipCode", "state"]);

  await service.update(TENANT, M_ANA, ana, updateProfileSchema.parse({ displayName: "Ana Martins" }));
  assert.equal((await db.query(`select count(*)::int as n from audit_log`)).rows[0].n, 1, "sem mudança, sem auditoria");
});

test("perfil sem membro vinculado: só o nome de exibição", async () => {
  const { db, service } = await setup();
  const bia = { userId: BIA, email: "bia@exemplo.com" };
  assert.equal((await service.get(TENANT, M_BIA, bia)).member, null);
  await assert.rejects(
    service.update(TENANT, M_BIA, bia, updateProfileSchema.parse({ displayName: "Bia", contact: { phone: "1" } })),
    (error) => error.getResponse().code === "MEMBER_NOT_LINKED",
  );
  const saved = await service.update(TENANT, M_BIA, bia, updateProfileSchema.parse({ displayName: "Beatriz" }));
  assert.equal(saved.displayName, "Beatriz");
  const log = (await db.query(`select entity, entity_id from audit_log`)).rows;
  assert.deepEqual(log, [{ entity: "user_profile", entity_id: BIA }]);
  await assert.rejects(service.get(TENANT, M_ANA, bia), (error) => error.getResponse().code === "MEMBERSHIP_NOT_FOUND");
});
