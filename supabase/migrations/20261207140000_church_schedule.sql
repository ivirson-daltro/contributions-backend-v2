-- =============================================================================
-- IBG v2 · Escala do mês (F25)
-- -----------------------------------------------------------------------------
--  Cultos regulares (parâmetro da igreja: nome, dia da semana e horário), ministérios (cadastro
--  auxiliar) e a escala de cada mês: as datas dos cultos regulares, com destaque, dirigente e
--  mensagem opcionais, e as demais programações, cada uma com um ministério responsável e
--  dirigente/preletor opcionais.
--  Aditiva: não altera dados existentes.
-- =============================================================================
set search_path = public, extensions, pg_temp;

-- módulo novo na matriz de acesso por perfil (§5.3)
alter table tenant_role_access drop constraint if exists tenant_role_access_module_check;
alter table tenant_role_access add constraint tenant_role_access_module_check
  check (module in ('dashboard','members','contributions','expenses','closings',
                    'payables','fees','documents','ebd','schedule','audit'));

create table ministries (
  id          uuid primary key default gen_random_uuid(),
  tenant_id   uuid not null references tenants(id),
  description text not null check (btrim(description) <> '' and char_length(description) <= 120),
  active      boolean not null default true,
  created_at  timestamptz not null default now(),
  constraint ministries_tenant_id_uk unique (tenant_id, id)
);
create unique index ministries_desc_uk on ministries (tenant_id, app_norm(description));

-- weekday: 0 = domingo … 6 = sábado (como Date.getDay)
create table regular_services (
  id         uuid primary key default gen_random_uuid(),
  tenant_id  uuid not null references tenants(id),
  name       text not null check (btrim(name) <> '' and char_length(name) <= 80),
  weekday    smallint not null check (weekday between 0 and 6),
  starts_at  time not null,
  active     boolean not null default true,
  sort_order int not null default 0,
  created_at timestamptz not null default now(),
  constraint regular_services_tenant_id_uk unique (tenant_id, id),
  -- adiada para permitir trocar horários entre dois cultos na mesma gravação
  constraint regular_services_slot_uk unique (tenant_id, weekday, starts_at) deferrable initially deferred
);

create table schedule_months (
  tenant_id  uuid not null references tenants(id),
  year       int not null check (year between 2000 and 2100),
  month      int not null check (month between 1 and 12),
  notes      text check (notes is null or char_length(notes) <= 1000),
  version    int not null default 1,
  updated_at timestamptz not null default now(),
  updated_by uuid,
  primary key (tenant_id, year, month)
);

create table schedule_entries (
  id                 uuid primary key default gen_random_uuid(),
  tenant_id          uuid not null references tenants(id),
  year               int not null,
  month              int not null,
  kind               text not null check (kind in ('SERVICE', 'EVENT')),
  entry_date         date not null,
  starts_at          time,
  regular_service_id uuid,
  title              text not null check (btrim(title) <> '' and char_length(title) <= 120),
  tag                text check (tag is null or char_length(tag) <= 40),
  ministry_id        uuid,
  leader             text check (leader is null or char_length(leader) <= 120),
  speaker            text check (speaker is null or char_length(speaker) <= 120),
  notes              text check (notes is null or char_length(notes) <= 300),
  sort_order         int not null default 0,
  constraint schedule_entries_month_fk foreign key (tenant_id, year, month)
    references schedule_months (tenant_id, year, month) on delete cascade,
  constraint schedule_entries_service_fk foreign key (tenant_id, regular_service_id)
    references regular_services (tenant_id, id) on delete set null (regular_service_id),
  constraint schedule_entries_ministry_fk foreign key (tenant_id, ministry_id)
    references ministries (tenant_id, id),
  -- culto regular não tem ministério; programação tem sempre um ministério responsável
  constraint schedule_entries_kind_ck check (
    (kind = 'SERVICE' and ministry_id is null)
    or (kind = 'EVENT' and ministry_id is not null and tag is null)
  ),
  constraint schedule_entries_date_ck check (
    extract(year from entry_date)::int = year and extract(month from entry_date)::int = month
  )
);
create index schedule_entries_month_ix on schedule_entries (tenant_id, year, month, entry_date);
-- um culto regular aparece uma vez por data
create unique index schedule_entries_service_uk on schedule_entries (tenant_id, entry_date, regular_service_id)
  where kind = 'SERVICE' and regular_service_id is not null;

do $$
declare t text;
begin
  foreach t in array array['ministries', 'regular_services', 'schedule_months', 'schedule_entries'] loop
    execute format('alter table %I enable row level security', t);
    execute format('create policy tenant_isolation on %I using (tenant_id = app_tenant_id()) with check (tenant_id = app_tenant_id())', t);
    execute format('grant select, insert, update, delete on %I to ibg_api', t);
    execute format('revoke all on %I from anon, authenticated', t);
  end loop;
end $$;
