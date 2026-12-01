-- Etapa 3 do saldo em mãos: o dinheiro em mãos passa a ser CALCULADO.
--
--   em mãos = abertura em mãos
--           + contribuições em dinheiro (kind CASH)
--           − despesas pagas em dinheiro (kind CASH, inclui contas a pagar)
--           − depósitos + saques
--
-- O dinheiro em espécie já entra nas contribuições, então o acumulado deixa de somar
-- o saldo em mãos de novo: acumulado = abertura + entradas − saídas. O saldo em mãos
-- vira uma PARTE do acumulado (o restante está no banco).
-- Os lançamentos semanais deixam de alimentar o total do mês e passam a ser a
-- CONFERÊNCIA: o dinheiro contado no fim da semana, comparado com o calculado.
-- Meses já fechados mantêm a foto gravada no fechamento.

-- Parte da abertura que estava em mãos (o restante estava no banco).
-- O calculado pode ficar negativo (ex.: abertura em mãos não informada ou saída em dinheiro
-- sem a entrada correspondente): a tela alerta, mas não esconde nem impede o fechamento.
alter table monthly_balances
  add column opening_cash numeric(14,2) not null default 0,
  drop constraint if exists monthly_balances_cash_on_hand_ck;

-- Semanas não somam mais no mês: são contagens para conferência
drop trigger if exists trg_v2_cash_entry_sync on cash_on_hand_entries;
drop trigger if exists trg_v2_month_cash_from_entries on monthly_balances;
drop function if exists v2_sync_month_cash();
drop function if exists v2_month_cash_from_entries();

-- Abertura em mãos de um mês: a do próprio mês (foto, se fechado; linha, se existe)
-- ou o saldo em mãos final do mês anterior fechado; sem nada disso, zero.
create or replace function v2_month_opening_cash(p_tenant uuid, p_year int, p_month int) returns numeric
language sql stable as $$
  select coalesce(
    (select case when mb.closed_at is not null
                 then coalesce((mb.closing_snapshot->>'opening_cash')::numeric, 0)
                 else mb.opening_cash end
       from monthly_balances mb
      where mb.tenant_id = p_tenant and mb.year = p_year and mb.month = p_month),
    (select (pb.closing_snapshot->>'cash_on_hand')::numeric
       from monthly_balances pb
      where pb.tenant_id = p_tenant and pb.closed_at is not null
        and make_date(pb.year, pb.month, 1) = make_date(p_year, p_month, 1) - interval '1 month'),
    0)
$$;

-- Movimento do dinheiro em mãos de um mês, até p_until (inclusive; nulo = mês inteiro)
create or replace function v2_month_cash(
  p_tenant uuid, p_year int, p_month int, p_opening_cash numeric, p_until date default null
) returns jsonb
language sql stable as $$
  with bounds as (
    select make_date(p_year, p_month, 1) as d0,
           least((make_date(p_year, p_month, 1) + interval '1 month')::date,
                 coalesce(p_until + 1, (make_date(p_year, p_month, 1) + interval '1 month')::date)) as d1
  ),
  cash_in as (
    select coalesce(sum(c.amount), 0) as total
      from contributions c, bounds b
     where c.tenant_id = p_tenant and c.status = 'ACTIVE' and c.kind_snapshot = 'CASH'
       and c.occurred_on >= b.d0 and c.occurred_on < b.d1
  ),
  cash_out as (
    select coalesce(sum(e.amount), 0) as total
      from expenses e, bounds b
     where e.tenant_id = p_tenant and e.status = 'ACTIVE' and e.kind_snapshot = 'CASH'
       and e.occurred_on >= b.d0 and e.occurred_on < b.d1
  ),
  transfers as (
    select coalesce(sum(t.amount) filter (where t.direction = 'DEPOSIT'), 0) as deposits,
           coalesce(sum(t.amount) filter (where t.direction = 'WITHDRAWAL'), 0) as withdrawals
      from cash_transfers t, bounds b
     where t.tenant_id = p_tenant and t.occurred_on >= b.d0 and t.occurred_on < b.d1
  )
  select jsonb_build_object(
    'opening_cash', coalesce(p_opening_cash, 0),
    'cash_in', cash_in.total,
    'cash_out', cash_out.total,
    'deposits', transfers.deposits,
    'withdrawals', transfers.withdrawals,
    'cash_on_hand', coalesce(p_opening_cash, 0) + cash_in.total - cash_out.total
                    - transfers.deposits + transfers.withdrawals)
  from cash_in, cash_out, transfers
$$;

revoke all on function v2_month_opening_cash(uuid, int, int) from public, anon, authenticated;
grant execute on function v2_month_opening_cash(uuid, int, int) to ibg_api;
revoke all on function v2_month_cash(uuid, int, int, numeric, date) from public, anon, authenticated;
grant execute on function v2_month_cash(uuid, int, int, numeric, date) to ibg_api;

-- Foto do fechamento: o 6º parâmetro passa a ser a ABERTURA em mãos (antes era o saldo
-- em mãos informado, somado ao acumulado). Chamadas com 5 argumentos (carga da v1) seguem válidas.
drop function v2_month_snapshot(uuid, integer, integer, numeric, text, numeric);

create function v2_month_snapshot(
  p_tenant uuid,
  p_year int,
  p_month int,
  p_opening numeric,
  p_source text default 'APP',
  p_opening_cash numeric default 0
) returns jsonb
language sql stable as $$
  with bounds as (
    select make_date(p_year, p_month, 1) as d0,
           (make_date(p_year, p_month, 1) + interval '1 month')::date as d1
  ),
  inc as (
    select coalesce(sum(c.amount), 0) as total, count(*) as qty
      from contributions c, bounds b
     where c.tenant_id = p_tenant and c.status = 'ACTIVE'
       and c.occurred_on >= b.d0 and c.occurred_on < b.d1
  ),
  exp as (
    select coalesce(sum(e.amount), 0) as total, count(*) as qty
      from expenses e, bounds b
     where e.tenant_id = p_tenant and e.status = 'ACTIVE'
       and e.occurred_on >= b.d0 and e.occurred_on < b.d1
  ),
  inc_cat as (
    select coalesce(jsonb_object_agg(k, t), '{}'::jsonb) as j from (
      select c.category_snapshot as k, sum(c.amount) as t
        from contributions c, bounds b
       where c.tenant_id = p_tenant and c.status = 'ACTIVE'
         and c.occurred_on >= b.d0 and c.occurred_on < b.d1
       group by 1) s
  ),
  inc_kind as (
    select coalesce(jsonb_object_agg(k, t), '{}'::jsonb) as j from (
      select c.kind_snapshot as k, sum(c.amount) as t
        from contributions c, bounds b
       where c.tenant_id = p_tenant and c.status = 'ACTIVE'
         and c.occurred_on >= b.d0 and c.occurred_on < b.d1
       group by 1) s
  ),
  exp_cat as (
    select coalesce(jsonb_object_agg(k, t), '{}'::jsonb) as j from (
      select coalesce(e.category_id::text, 'NONE') as k, sum(e.amount) as t
        from expenses e, bounds b
       where e.tenant_id = p_tenant and e.status = 'ACTIVE'
         and e.occurred_on >= b.d0 and e.occurred_on < b.d1
       group by 1) s
  ),
  cash as (
    select v2_month_cash(p_tenant, p_year, p_month, p_opening_cash) as j
  )
  select jsonb_build_object(
    'year', p_year, 'month', p_month,
    'opening', coalesce(p_opening, 0),
    'income', inc.total, 'income_count', inc.qty,
    'expense', exp.total, 'expense_count', exp.qty,
    'balance', inc.total - exp.total,
    'final_balance', inc.total - exp.total,
    'accumulated', coalesce(p_opening, 0) + inc.total - exp.total,
    'cash_on_hand', (cash.j->>'cash_on_hand')::numeric,
    'bank', coalesce(p_opening, 0) + inc.total - exp.total - (cash.j->>'cash_on_hand')::numeric,
    'income_by_category', inc_cat.j,
    'income_by_kind', inc_kind.j,
    'expense_by_category', exp_cat.j,
    'source', p_source,
    'computed_at', now())
    || (cash.j - 'cash_on_hand')
  from inc, exp, inc_cat, inc_kind, exp_cat, cash
$$;

revoke all on function v2_month_snapshot(uuid, integer, integer, numeric, text, numeric)
  from public, anon, authenticated;
grant execute on function v2_month_snapshot(uuid, integer, integer, numeric, text, numeric)
  to ibg_api;

-- O total em mãos é calculado no fechamento: não exige mais valor informado.
-- Mês fechado continua protegendo abertura (total e parte em mãos) e saldo em mãos.
create or replace function v2_guard_closed_opening() returns trigger
language plpgsql as $$
begin
  if not v2_guard_bypassed()
     and old.closed_at is not null and new.closed_at is not null
     and (new.opening_balance is distinct from old.opening_balance
          or new.opening_cash is distinct from old.opening_cash
          or new.cash_on_hand is distinct from old.cash_on_hand) then
    raise exception 'MONTH_CLOSED: abertura e saldo em mãos de %/% não mudam com o mês fechado', new.month, new.year
      using errcode = 'P0001';
  end if;
  return new;
end $$;

-- Meses abertos não guardam mais o total das semanas (é calculado ao fechar)
update monthly_balances set cash_on_hand = null where closed_at is null;
