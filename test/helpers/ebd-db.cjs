// Banco PGlite com o esquema da EBD (F24) sobre o mínimo das migrations anteriores.
const fs = require("node:fs");
const path = require("node:path");

async function ebdDb() {
  const { PGlite } = require("@electric-sql/pglite");
  const { unaccent } = require("@electric-sql/pglite/contrib/unaccent");
  const db = new PGlite({ extensions: { unaccent } });
  await db.exec(`
    create extension unaccent;
    create role ibg_api; create role anon; create role authenticated;
    create or replace function app_norm(txt text) returns text language sql immutable parallel safe
      set search_path = public, pg_temp
      as $$ select lower(unaccent('unaccent'::regdictionary, btrim(txt))) $$;
    create or replace function app_tenant_id() returns uuid language sql stable
      as $$ select nullif(current_setting('app.tenant_id', true), '')::uuid $$;
    create or replace function v2_guard_bypassed() returns boolean language sql stable
      as $$ select coalesce(current_setting('app.bypass_guards', true), '') = 'on' $$;
    create or replace function v2_forbid_delete() returns trigger language plpgsql as $$
    begin
      if v2_guard_bypassed() then return old; end if;
      raise exception 'DELETE_FORBIDDEN: % não pode ser apagado', tg_table_name using errcode = 'P0001';
    end $$;
    create table tenants (id uuid primary key, timezone text not null default 'UTC');
    create table tenant_settings (tenant_id uuid primary key references tenants(id), allow_future_dates boolean not null default false);
    create table members (
      id uuid primary key, tenant_id uuid not null references tenants(id), name text not null, phone text, birth_date date,
      status text not null default 'ACTIVE', deleted_at timestamptz, unique (tenant_id, id));
    create table tenant_memberships (
      id uuid primary key, tenant_id uuid not null references tenants(id), user_id uuid not null, member_id uuid,
      status text not null default 'ACTIVE', unique (tenant_id, id));
    create table membership_roles (membership_id uuid not null references tenant_memberships(id), role text not null,
      constraint membership_roles_role_check check (role in ('TENANT_ADMIN')));
    create table invitations (id uuid primary key default gen_random_uuid(), roles text[] not null,
      constraint invitations_roles_check check (cardinality(roles) >= 1));
    create table user_profiles (user_id uuid primary key, display_name text);
    create table attachments (
      id uuid primary key default gen_random_uuid(), tenant_id uuid not null, status text not null default 'PENDING',
      contribution_id uuid, expense_id uuid, payable_id uuid,
      constraint attachments_owner_ck check (status = 'PENDING' or num_nonnulls(contribution_id, expense_id, payable_id) = 1));
    create table audit_log (action text, entity text, entity_id text, "before" jsonb, "after" jsonb, reason text);
  `);
  for (const file of ["20261202120012_ebd.sql", "20261203130000_ebd_rules.sql", "20261204130000_ebd_withdraw_note.sql", "20261204140000_ebd_note_pedagogical.sql", "20261204150000_ebd_members_teachers.sql"]) {
    await db.exec(fs.readFileSync(path.join(__dirname, "../../supabase/migrations", file), "utf8"));
  }
  await db.exec(`set search_path = public, pg_temp`);
  return db;
}

module.exports = { ebdDb };
