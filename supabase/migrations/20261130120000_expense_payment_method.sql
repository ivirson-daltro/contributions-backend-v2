-- Meio de pagamento das despesas (manuais e geradas por contas a pagar).
-- Etapa 1 do saldo em mãos calculado: saber se cada saída saiu do caixa (kind CASH)
-- ou do banco. Despesas antigas ficam sem meio de pagamento ("não informado").

alter table expenses
  add column payment_method_id uuid,
  -- kind do meio de pagamento NO MOMENTO do lançamento (reclassificar o meio não reescreve o histórico)
  add column kind_snapshot     text,
  add constraint expenses_method_fk foreign key (tenant_id, payment_method_id)
    references payment_methods (tenant_id, id),
  add constraint expenses_kind_snapshot_ck check (
    (payment_method_id is null) = (kind_snapshot is null)
  );

create index expenses_tenant_method_idx on expenses (tenant_id, payment_method_id, occurred_on)
  where payment_method_id is not null;

create or replace function v2_expense_kind_snapshot() returns trigger
language plpgsql as $$
begin
  if new.payment_method_id is null then
    new.kind_snapshot := null;
  elsif (tg_op = 'INSERT' and new.kind_snapshot is null)
     or (tg_op = 'UPDATE' and new.payment_method_id is distinct from old.payment_method_id) then
    select kind into new.kind_snapshot from payment_methods
     where tenant_id = new.tenant_id and id = new.payment_method_id;
  end if;
  return new;
end $$;

-- O nome ordena antes de trg_v2_z_month_guard: o snapshot é preenchido antes da
-- verificação de mês fechado, que já bloqueia a troca do meio em mês fechado.
create trigger trg_v2_expense_kind_snapshot before insert or update on expenses
  for each row execute function v2_expense_kind_snapshot();
