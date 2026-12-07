// Banco PGlite com TODAS as migrations de supabase/migrations, na ordem, sobre stubs mínimos do Supabase.
// Banco descartável em memória: nunca toca o banco do .env.
const fs = require("node:fs");
const path = require("node:path");

const MIGRATIONS_DIR = path.join(__dirname, "../../supabase/migrations");

const SUPABASE_STUBS = `
  create schema if not exists auth;
  create table if not exists auth.users (
    id uuid primary key default gen_random_uuid(),
    email text unique,
    raw_user_meta_data jsonb default '{}'::jsonb,
    created_at timestamptz default now(),
    last_sign_in_at timestamptz
  );
  create table if not exists auth.mfa_factors (
    id uuid primary key default gen_random_uuid(),
    user_id uuid references auth.users(id),
    status text not null default 'verified'
  );
  create schema if not exists storage;
  create table if not exists storage.buckets (
    id text primary key, name text, public boolean default false,
    file_size_limit bigint, allowed_mime_types text[]
  );
  do $$ begin
    if not exists (select 1 from pg_roles where rolname = 'anon') then create role anon nologin; end if;
    if not exists (select 1 from pg_roles where rolname = 'authenticated') then create role authenticated nologin; end if;
    if not exists (select 1 from pg_roles where rolname = 'service_role') then create role service_role nologin bypassrls; end if;
  end $$;
`;

function migrationFiles() {
  return fs.readdirSync(MIGRATIONS_DIR).filter((file) => file.endsWith(".sql")).sort();
}

/** `before`: para antes desta migration (ex.: para testar a migração de dados dela) */
async function fullDb({ before } = {}) {
  const { PGlite } = require("@electric-sql/pglite");
  const { unaccent } = require("@electric-sql/pglite/contrib/unaccent");
  const { pg_trgm } = require("@electric-sql/pglite/contrib/pg_trgm");
  const { citext } = require("@electric-sql/pglite/contrib/citext");
  const db = new PGlite({ extensions: { unaccent, pg_trgm, citext } });
  await db.exec(SUPABASE_STUBS);
  for (const file of migrationFiles().filter((name) => !before || name < before)) {
    try {
      await db.exec(fs.readFileSync(path.join(MIGRATIONS_DIR, file), "utf8"));
    } catch (error) {
      error.message = `${file}: ${error.message}`;
      throw error;
    }
  }
  return db;
}

module.exports = { fullDb, migrationFiles };
