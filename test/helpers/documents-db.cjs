// Banco PGlite com o esquema de documentos (F23) sobre o mínimo das migrations anteriores.
const fs = require("node:fs");
const path = require("node:path");

const MIGRATIONS = ["20261202120011_documents_minutes.sql", "20261203100000_documents_bucket.sql"];

async function documentsDb() {
  const { PGlite } = require("@electric-sql/pglite");
  const { unaccent } = require("@electric-sql/pglite/contrib/unaccent");
  const { pg_trgm } = require("@electric-sql/pglite/contrib/pg_trgm");
  const db = new PGlite({ extensions: { unaccent, pg_trgm } });
  await db.exec(`
    create extension unaccent; create extension pg_trgm;
    create role ibg_api; create role anon; create role authenticated;
    create table tenants (id uuid primary key);
    create table tenant_settings (tenant_id uuid primary key references tenants(id));
    create or replace function app_norm(txt text) returns text language sql immutable parallel safe
      set search_path = public, extensions, pg_temp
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
    create table audit_log (action text, entity text, entity_id text, "before" jsonb, "after" jsonb, reason text);
  `);
  for (const file of MIGRATIONS) {
    await db.exec(fs.readFileSync(path.join(__dirname, "../../supabase/migrations", file), "utf8"));
  }
  await db.exec(`set search_path = public, extensions, pg_temp`);
  return db;
}

module.exports = { documentsDb };
