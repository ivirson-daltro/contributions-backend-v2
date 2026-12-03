-- =============================================================================
-- Regra do último TENANT_ADMIN · trava por igreja
--  * Duas transações que tiram administradores ao mesmo tempo (ex.: os dois únicos admins deixando o perfil)
--    podiam passar juntas: cada uma via a outra ainda como admin ativo. Agora a checagem pega uma trava
--    transacional por igreja antes de contar os administradores; a segunda espera a primeira terminar e,
--    em READ COMMITTED, a consulta seguinte já enxerga o que foi confirmado.
--  * Mesma chave usada pela API (team.service.ts): hashtext('tenant-admins'), hashtext(tenant_id).
-- =============================================================================
set search_path = public, extensions, pg_temp;

create or replace function v2_guard_last_tenant_admin() returns trigger
language plpgsql as $$
declare
  t uuid; m uuid; v_status text; ret record;
begin
  ret := case when tg_op = 'DELETE' then old else new end;
  -- carga/manutenção controlada (etl/): app.bypass_guards = on
  if coalesce(current_setting('app.bypass_guards', true), '') = 'on' then return ret; end if;

  if tg_table_name = 'membership_roles' then
    if old.role <> 'TENANT_ADMIN' then return ret; end if;
    if tg_op = 'UPDATE' and new.role = 'TENANT_ADMIN' then return ret; end if;
    t := old.tenant_id; m := old.membership_id;
  else  -- tenant_memberships
    if tg_op = 'UPDATE' and (old.status <> 'ACTIVE' or new.status = 'ACTIVE') then return ret; end if;
    if not exists (select 1 from membership_roles where membership_id = old.id and role = 'TENANT_ADMIN') then
      return ret;
    end if;
    t := old.tenant_id; m := old.id;
  end if;

  select status into v_status from tenants where id = t;
  if v_status is null or v_status = 'CANCELLED' then return ret; end if;

  -- Serializa a saída de administradores da mesma igreja (liberada no fim da transação)
  perform pg_advisory_xact_lock(hashtext('tenant-admins'), hashtext(t::text));

  if not exists (
    select 1
      from membership_roles mr
      join tenant_memberships tm on tm.id = mr.membership_id
     where mr.tenant_id = t and mr.role = 'TENANT_ADMIN'
       and tm.status = 'ACTIVE' and mr.membership_id <> m
  ) then
    raise exception 'LAST_TENANT_ADMIN: a igreja precisa de ao menos um TENANT_ADMIN ativo'
      using errcode = 'P0001';
  end if;
  return ret;
end $$;
