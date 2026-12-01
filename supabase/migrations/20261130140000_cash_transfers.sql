-- Depósitos (dinheiro em mãos → banco) e saques (banco → dinheiro em mãos).
-- Etapa 2 do saldo em mãos calculado: transferências mudam ONDE o dinheiro está,
-- não são entradas nem saídas da igreja, então não entram no saldo do mês.

create table cash_transfers (
  id          uuid primary key default gen_random_uuid(),
  tenant_id   uuid not null references tenants(id),
  direction   text not null check (direction in ('DEPOSIT','WITHDRAWAL')),
  amount      numeric(14,2) not null check (amount > 0),
  occurred_on date not null,
  notes       text check (notes is null or length(notes) <= 500),
  created_by  uuid,
  created_at  timestamptz not null default now(),
  updated_by  uuid,
  updated_at  timestamptz not null default now(),
  constraint cash_transfers_tenant_id_uk unique (tenant_id, id)
);

create index cash_transfers_tenant_date_idx on cash_transfers (tenant_id, occurred_on);

create trigger trg_v2_touch before update on cash_transfers
  for each row execute function v2_touch_updated_at();

alter table cash_transfers enable row level security;
create policy cash_transfers_isolation on cash_transfers
  using (tenant_id = app_tenant_id())
  with check (tenant_id = app_tenant_id());
grant select, insert, update, delete on cash_transfers to ibg_api;
revoke all on cash_transfers from anon, authenticated;

-- Transferências de mês fechado não mudam (nem entram em mês fechado)
create or replace function v2_guard_cash_transfer_closed() returns trigger
language plpgsql as $$
declare
  r cash_transfers;
begin
  if v2_guard_bypassed() then
    return case when tg_op = 'DELETE' then old else new end;
  end if;
  if tg_op in ('UPDATE', 'DELETE') and exists (
    select 1 from monthly_balances mb
     where mb.tenant_id = old.tenant_id and mb.closed_at is not null
       and mb.year = extract(year from old.occurred_on)::int and mb.month = extract(month from old.occurred_on)::int
  ) then
    raise exception 'MONTH_CLOSED: o mês % está fechado', to_char(old.occurred_on, 'MM/YYYY') using errcode = 'P0001';
  end if;
  if tg_op in ('INSERT', 'UPDATE') and exists (
    select 1 from monthly_balances mb
     where mb.tenant_id = new.tenant_id and mb.closed_at is not null
       and mb.year = extract(year from new.occurred_on)::int and mb.month = extract(month from new.occurred_on)::int
  ) then
    raise exception 'MONTH_CLOSED: o mês % está fechado', to_char(new.occurred_on, 'MM/YYYY') using errcode = 'P0001';
  end if;
  if tg_op = 'UPDATE' and new.tenant_id is distinct from old.tenant_id then
    raise exception 'CASH_TRANSFER_IMMUTABLE_TENANT: a igreja de uma transferência não muda' using errcode = 'P0001';
  end if;
  r := case when tg_op = 'DELETE' then old else new end;
  return r;
end $$;

create trigger trg_v2_z_month_guard before insert or update or delete on cash_transfers
  for each row execute function v2_guard_cash_transfer_closed();
