create or replace function v2_guard_expense_closed_month() returns trigger
language plpgsql as $$
begin
  if v2_guard_bypassed() then
    return case when tg_op = 'DELETE' then old else new end;
  end if;

  if tg_op = 'INSERT' then
    if v2_is_month_closed(new.tenant_id, new.occurred_on) then
      raise exception 'MONTH_CLOSED: o mês % está fechado', to_char(new.occurred_on, 'MM/YYYY') using errcode = 'P0001';
    end if;
    return new;
  end if;

  if v2_is_month_closed(old.tenant_id, old.occurred_on) then
    if tg_op = 'DELETE' then
      raise exception 'MONTH_CLOSED: o mês % está fechado', to_char(old.occurred_on, 'MM/YYYY') using errcode = 'P0001';
    end if;
    if (to_jsonb(new) - array['description', 'notes', 'version', 'updated_at'])
       is distinct from (to_jsonb(old) - array['description', 'notes', 'version', 'updated_at']) then
      raise exception 'MONTH_CLOSED: o mês % está fechado', to_char(old.occurred_on, 'MM/YYYY') using errcode = 'P0001';
    end if;
  end if;

  if tg_op = 'UPDATE' and new.occurred_on is distinct from old.occurred_on
     and v2_is_month_closed(new.tenant_id, new.occurred_on) then
    raise exception 'MONTH_CLOSED: o mês % está fechado', to_char(new.occurred_on, 'MM/YYYY') using errcode = 'P0001';
  end if;
  return case when tg_op = 'DELETE' then old else new end;
end $$;

drop trigger trg_v2_z_month_guard on expenses;
create trigger trg_v2_z_month_guard before insert or update or delete on expenses
  for each row execute function v2_guard_expense_closed_month();
