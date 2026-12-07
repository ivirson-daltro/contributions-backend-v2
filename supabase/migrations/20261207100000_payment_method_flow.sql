-- Meios de recebimento (contribuições) x meios de pagamento (despesas e baixas de contas a pagar).
-- Até aqui um único cadastro atendia aos dois lados. Agora cada meio tem um uso (flow):
--   INCOME  = meio de recebimento, só para contribuições
--   EXPENSE = meio de pagamento, só para despesas (manuais e geradas por contas a pagar)
-- A mesma descrição pode existir nos dois cadastros (ex.: "PIX" para receber e "PIX" para pagar).
--
-- Separação dos meios que já existem, por igreja:
--   usado só em contribuições           → recebimento
--   usado só em despesas                → pagamento
--   usado nos dois                      → fica como recebimento e ganha uma cópia de pagamento;
--                                         as despesas passam a apontar para a cópia
--   sem uso                             → fica nos dois cadastros (recebimento + cópia de pagamento)
-- O kind_snapshot das despesas é preservado (a cópia tem o mesmo kind) e a versão das despesas não muda.

select set_config('app.bypass_guards', 'on', false);

alter table payment_methods
  add column flow text not null default 'INCOME',
  add constraint payment_methods_flow_ck check (flow in ('INCOME', 'EXPENSE'));

drop index payment_methods_desc_uk;
create unique index payment_methods_desc_uk on payment_methods (tenant_id, flow, app_norm(description));

-- usados só em despesas → pagamento
update payment_methods pm set flow = 'EXPENSE'
 where exists (select 1 from expenses e where e.tenant_id = pm.tenant_id and e.payment_method_id = pm.id)
   and not exists (select 1 from contributions c where c.tenant_id = pm.tenant_id and c.payment_method_id = pm.id);

-- usados nos dois ou sem uso → cópia de pagamento
alter table payment_methods add column split_from uuid;

insert into payment_methods (tenant_id, description, kind, active, created_at, flow, split_from)
select pm.tenant_id, pm.description, pm.kind, pm.active, pm.created_at, 'EXPENSE', pm.id
  from payment_methods pm
 where pm.flow = 'INCOME'
   and (exists (select 1 from expenses e where e.tenant_id = pm.tenant_id and e.payment_method_id = pm.id)
        or not exists (select 1 from contributions c where c.tenant_id = pm.tenant_id and c.payment_method_id = pm.id));

-- despesas passam para a cópia sem recalcular o kind_snapshot nem mudar a versão
alter table expenses disable trigger trg_v2_expense_kind_snapshot;
alter table expenses disable trigger trg_v2_z_version;

update expenses e set payment_method_id = copy.id
  from payment_methods copy
 where copy.split_from is not null
   and copy.tenant_id = e.tenant_id
   and e.payment_method_id = copy.split_from;

alter table expenses enable trigger trg_v2_expense_kind_snapshot;
alter table expenses enable trigger trg_v2_z_version;

alter table payment_methods drop column split_from;

-- --------------------------------------------------------------------------------------------
-- O banco também recusa meio do lado errado (a API já valida antes, com mensagem amigável)

create or replace function v2_contribution_snapshots() returns trigger
language plpgsql as $$
declare v_flow text;
begin
  if (tg_op = 'INSERT' and new.category_snapshot is null)
     or (tg_op = 'UPDATE' and new.contribution_type_id is distinct from old.contribution_type_id) then
    select category into new.category_snapshot from contribution_types
     where tenant_id = new.tenant_id and id = new.contribution_type_id;
  end if;
  if tg_op = 'INSERT' or new.payment_method_id is distinct from old.payment_method_id then
    select flow into v_flow from payment_methods
     where tenant_id = new.tenant_id and id = new.payment_method_id;
    if v_flow is distinct from 'INCOME' and not v2_guard_bypassed() then
      raise exception 'INVALID_REFERENCE: contribuição exige um meio de recebimento' using errcode = 'P0001';
    end if;
  end if;
  if (tg_op = 'INSERT' and new.kind_snapshot is null)
     or (tg_op = 'UPDATE' and new.payment_method_id is distinct from old.payment_method_id) then
    select kind into new.kind_snapshot from payment_methods
     where tenant_id = new.tenant_id and id = new.payment_method_id;
  end if;
  return new;
end $$;

create or replace function v2_expense_kind_snapshot() returns trigger
language plpgsql as $$
declare v_flow text;
begin
  if new.payment_method_id is null then
    new.kind_snapshot := null;
  elsif (tg_op = 'INSERT' and new.kind_snapshot is null)
     or (tg_op = 'UPDATE' and new.payment_method_id is distinct from old.payment_method_id) then
    select kind into new.kind_snapshot from payment_methods
     where tenant_id = new.tenant_id and id = new.payment_method_id;
  end if;
  if new.payment_method_id is not null
     and (tg_op = 'INSERT' or new.payment_method_id is distinct from old.payment_method_id) then
    select flow into v_flow from payment_methods
     where tenant_id = new.tenant_id and id = new.payment_method_id;
    if v_flow is distinct from 'EXPENSE' and not v2_guard_bypassed() then
      raise exception 'INVALID_REFERENCE: despesa exige um meio de pagamento' using errcode = 'P0001';
    end if;
  end if;
  return new;
end $$;

-- --------------------------------------------------------------------------------------------
-- Igreja nova: meios padrão nos dois cadastros

create or replace function v2_seed_tenant_defaults(p_tenant uuid) returns void
language plpgsql as $$
begin
  insert into tenant_settings (tenant_id) values (p_tenant) on conflict do nothing;

  insert into member_types (tenant_id, description)
  select p_tenant, v.d from (values ('Membro'),('Congregado'),('Visitante'),('Líder')) v(d)
   where not exists (select 1 from member_types t
                      where t.tenant_id = p_tenant and app_norm(t.description) = app_norm(v.d));

  insert into contribution_types
    (tenant_id, description, category, requires_member, counts_for_fees, counts_as_contributor)
  select p_tenant, v.d, v.c, v.rm, v.cf, v.cc
    from (values
      ('Dízimo',               'TITHE',                 true,  true,  true),
      ('Oferta',               'OFFERING',              false, true,  false),
      ('Oferta de Construção', 'CONSTRUCTION_OFFERING', false, false, false),
      ('Missões',              'MISSIONS',              false, false, false),
      ('Rendimentos',          'INCOME',                false, false, false)
    ) v(d, c, rm, cf, cc)
   where not exists (select 1 from contribution_types t
                      where t.tenant_id = p_tenant and app_norm(t.description) = app_norm(v.d));

  insert into payment_methods (tenant_id, description, kind, flow)
  select p_tenant, v.d, v.k, f.flow
    from (values ('Dinheiro','CASH'),('Pix','PIX'),('Cartão','CARD'),('Transferência','TRANSFER')) v(d, k)
   cross join (values ('INCOME'), ('EXPENSE')) f(flow)
   where not exists (select 1 from payment_methods t
                      where t.tenant_id = p_tenant and t.flow = f.flow and app_norm(t.description) = app_norm(v.d));

  insert into expense_categories (tenant_id, description)
  select p_tenant, v.d
    from (values ('Energia elétrica'),('Água'),('Aluguel'),('Manutenção'),('Material de consumo'),
                 ('Ação social'),('Eventos'),('Missões'),('Salários e encargos'),('Outros')) v(d)
   where not exists (select 1 from expense_categories t
                      where t.tenant_id = p_tenant and app_norm(t.description) = app_norm(v.d));

  insert into fee_rules (tenant_id, name, percent, rounding, sort_order)
  values (p_tenant, 'ASBARE', 2, 'HALF_UP_2', 1), (p_tenant, 'Plano Cooperativo', 5, 'HALF_UP_2', 2)
  on conflict (tenant_id, name) do nothing;
end $$;

select set_config('app.bypass_guards', '', false);
