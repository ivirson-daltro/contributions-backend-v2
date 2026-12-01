-- Saldo em mãos lançado por semana. A soma das semanas do mês alimenta
-- monthly_balances.cash_on_hand, que continua sendo a fonte do snapshot,
-- do painel e do relatório mensal.

create table cash_on_hand_entries (
  id          uuid primary key default gen_random_uuid(),
  tenant_id   uuid not null references tenants(id),
  year        int  not null check (year between 2000 and 2200),
  month       int  not null check (month between 1 and 12),
  -- Início da semana já recortado ao mês (a primeira semana começa no dia 1)
  week_start  date not null,
  amount      numeric(14,2) not null check (amount >= 0),
  notes       text check (notes is null or length(notes) <= 500),
  created_by  uuid,
  created_at  timestamptz not null default now(),
  updated_by  uuid,
  updated_at  timestamptz not null default now(),
  constraint cash_on_hand_entries_week_uk unique (tenant_id, week_start),
  constraint cash_on_hand_entries_period_ck check (
    extract(year from week_start)::int = year and extract(month from week_start)::int = month
  )
);

create index cash_on_hand_entries_period_idx on cash_on_hand_entries (tenant_id, year, month);

create trigger trg_v2_touch before update on cash_on_hand_entries
  for each row execute function v2_touch_updated_at();

alter table cash_on_hand_entries enable row level security;
create policy cash_on_hand_entries_isolation on cash_on_hand_entries
  using (tenant_id = app_tenant_id())
  with check (tenant_id = app_tenant_id());
grant select, insert, update, delete on cash_on_hand_entries to ibg_api;
revoke all on cash_on_hand_entries from anon, authenticated;

-- Semanas de mês fechado não mudam
create or replace function v2_guard_cash_entry_closed() returns trigger
language plpgsql as $$
declare
  r cash_on_hand_entries;
begin
  if tg_op = 'DELETE' then r := old; else r := new; end if;
  if not v2_guard_bypassed() and exists (
    select 1 from monthly_balances mb
     where mb.tenant_id = r.tenant_id and mb.year = r.year and mb.month = r.month
       and mb.closed_at is not null
  ) then
    raise exception 'MONTH_CLOSED: o saldo em mãos de %/% não muda com o mês fechado', r.month, r.year
      using errcode = 'P0001';
  end if;
  if tg_op = 'UPDATE' and (new.tenant_id, new.year, new.month, new.week_start)
       is distinct from (old.tenant_id, old.year, old.month, old.week_start) then
    raise exception 'CASH_ENTRY_IMMUTABLE_PERIOD: a semana de um lançamento não muda'
      using errcode = 'P0001';
  end if;
  return r;
end $$;

create trigger trg_v2_cash_entry_guard before insert or update or delete on cash_on_hand_entries
  for each row execute function v2_guard_cash_entry_closed();

-- Mantém o total do mês igual à soma das semanas (null quando não há lançamentos)
create or replace function v2_sync_month_cash() returns trigger
language plpgsql as $$
declare
  r cash_on_hand_entries;
begin
  if tg_op = 'DELETE' then r := old; else r := new; end if;
  update monthly_balances mb
     set cash_on_hand = (
           select sum(e.amount) from cash_on_hand_entries e
            where e.tenant_id = r.tenant_id and e.year = r.year and e.month = r.month),
         cash_on_hand_by = app_user_id(),
         cash_on_hand_at = now()
   where mb.tenant_id = r.tenant_id and mb.year = r.year and mb.month = r.month
     and mb.closed_at is null;
  return null;
end $$;

create trigger trg_v2_cash_entry_sync after insert or update or delete on cash_on_hand_entries
  for each row execute function v2_sync_month_cash();

-- O mês pode ganhar sua linha depois das semanas (abertura definida ou herdada)
create or replace function v2_month_cash_from_entries() returns trigger
language plpgsql as $$
begin
  if new.cash_on_hand is null then
    select sum(e.amount) into new.cash_on_hand
      from cash_on_hand_entries e
     where e.tenant_id = new.tenant_id and e.year = new.year and e.month = new.month;
  end if;
  return new;
end $$;

create trigger trg_v2_month_cash_from_entries before insert on monthly_balances
  for each row execute function v2_month_cash_from_entries();

-- Meses abertos que já tinham um valor mensal passam a tê-lo como lançamento da primeira semana
insert into cash_on_hand_entries (tenant_id, year, month, week_start, amount, notes, created_by, created_at)
select mb.tenant_id, mb.year, mb.month, make_date(mb.year, mb.month, 1), mb.cash_on_hand,
       coalesce(nullif(left(mb.cash_on_hand_notes, 500), ''), 'Valor mensal registrado antes dos lançamentos semanais'),
       mb.cash_on_hand_by, coalesce(mb.cash_on_hand_at, now())
  from monthly_balances mb
 where mb.closed_at is null and mb.cash_on_hand is not null and mb.cash_on_hand > 0;
