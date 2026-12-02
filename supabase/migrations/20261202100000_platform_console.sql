-- =============================================================================
-- Console da plataforma: detalhe da igreja, histórico de status, administradores globais
-- (com MFA e motivo nas mudanças de acesso) e auditoria da plataforma com filtros.
-- Mantém o princípio da migração 10: o ADMIN global só vê METADADOS e CONTADORES, por funções
-- security definer; nenhum dado interno das igrejas.
-- =============================================================================

-- Listagem: acrescenta documento e o convite pendente da plataforma (nome/e-mail do convidado)
drop function if exists v2_platform_list_tenants();
create function v2_platform_list_tenants()
returns table (
  id uuid, slug text, name text, status text, timezone text, trial_ends_at timestamptz,
  created_at timestamptz, active_users bigint, active_members bigint, storage_bytes bigint,
  has_active_tenant_admin boolean, pending_admin_invitation_expires_at timestamptz,
  document text, pending_invitation_id uuid, pending_invitation_email text, pending_invitation_name text)
language plpgsql stable security definer set search_path = public, pg_temp
as $$
begin
  perform v2_platform_assert();
  return query
  select t.id, t.slug::text, t.name, t.status, t.timezone, t.trial_ends_at, t.created_at,
         (select count(*) from tenant_memberships tm where tm.tenant_id = t.id and tm.status = 'ACTIVE'),
         (select count(*) from members m where m.tenant_id = t.id and m.deleted_at is null),
         (select coalesce(sum(a.size_bytes), 0)::bigint from attachments a
           where a.tenant_id = t.id and a.status = 'CONFIRMED'),
         exists (select 1 from membership_roles mr join tenant_memberships tm on tm.id = mr.membership_id
                  where mr.tenant_id = t.id and mr.role = 'TENANT_ADMIN' and tm.status = 'ACTIVE'),
         inv.expires_at, t.document, inv.id, inv.email::text, inv.name
    from tenants t
    left join lateral (
      select i.id, i.expires_at, i.email, i.name from invitations i
       where i.tenant_id = t.id and i.created_by_platform and i.roles = array['TENANT_ADMIN']
         and i.accepted_at is null and i.revoked_at is null and i.expires_at > now()
       order by i.expires_at desc limit 1
    ) inv on true
   order by t.created_at desc;
end $$;

-- Histórico de uma igreja na plataforma (criação, status, convites), mais recente primeiro
create or replace function v2_platform_tenant_history(p_tenant uuid)
returns table (created_at timestamptz, action text, actor_name text, detail jsonb)
language plpgsql stable security definer set search_path = public, pg_temp
as $$
begin
  perform v2_platform_assert();
  return query
  select l.created_at, l.action, coalesce(up.display_name, au.email::text), l.detail
    from platform_audit_log l
    left join user_profiles up on up.user_id = l.actor_user_id
    left join auth.users au on au.id = l.actor_user_id
   where l.tenant_id = p_tenant
   order by l.created_at desc
   limit 50;
end $$;

-- Administradores globais com nome e situação do MFA
drop function if exists v2_platform_list_admins();
create function v2_platform_list_admins()
returns table (user_id uuid, email text, status text, created_at timestamptz, display_name text, mfa_enabled boolean)
language plpgsql stable security definer set search_path = public, pg_temp
as $$
begin
  perform v2_platform_assert();
  return query
  select pa.user_id, au.email::text, pa.status, pa.created_at, up.display_name,
         exists (select 1 from auth.mfa_factors f where f.user_id = pa.user_id and f.status = 'verified')
    from platform_admins pa
    left join auth.users au on au.id = pa.user_id
    left join user_profiles up on up.user_id = pa.user_id
   order by pa.created_at;
end $$;

-- Mudança de acesso com motivo; ninguém altera o próprio acesso (o último ativo segue protegido pelo trigger)
create or replace function v2_platform_set_admin_status(p_user uuid, p_status text, p_reason text) returns void
language plpgsql security definer set search_path = public, pg_temp
as $$
begin
  perform v2_platform_assert();
  if p_user = app_user_id() then
    raise exception 'PLATFORM_SELF_CHANGE: você não pode alterar o próprio acesso' using errcode = 'P0001';
  end if;
  if p_status not in ('ACTIVE', 'SUSPENDED') then raise exception 'INVALID_STATUS' using errcode = 'P0001'; end if;
  if p_reason is null or length(btrim(p_reason)) < 5 then
    raise exception 'REASON_REQUIRED: informe o motivo (mínimo 5 caracteres)' using errcode = 'P0001';
  end if;
  update platform_admins set status = p_status where user_id = p_user;
  if not found then raise exception 'USER_NOT_FOUND' using errcode = 'P0001'; end if;
  perform v2_platform_log('platform.admin.status_changed', null,
    jsonb_build_object('user_id', p_user, 'status', p_status, 'reason', btrim(p_reason)));
end $$;

create or replace function v2_platform_remove_admin(p_user uuid, p_reason text) returns void
language plpgsql security definer set search_path = public, pg_temp
as $$
begin
  perform v2_platform_assert();
  if p_user = app_user_id() then
    raise exception 'PLATFORM_SELF_CHANGE: você não pode alterar o próprio acesso' using errcode = 'P0001';
  end if;
  if p_reason is null or length(btrim(p_reason)) < 5 then
    raise exception 'REASON_REQUIRED: informe o motivo (mínimo 5 caracteres)' using errcode = 'P0001';
  end if;
  delete from platform_admins where user_id = p_user;
  if not found then raise exception 'USER_NOT_FOUND' using errcode = 'P0001'; end if;
  perform v2_platform_log('platform.admin.removed', null,
    jsonb_build_object('user_id', p_user, 'reason', btrim(p_reason)));
end $$;

-- Convite de ADMIN global: o usuário já existe no Auth; registra nome e e-mail na auditoria
create or replace function v2_platform_add_admin(p_user uuid, p_name text) returns void
language plpgsql security definer set search_path = public, pg_temp
as $$
declare v_email text;
begin
  perform v2_platform_assert();
  select email into v_email from auth.users where id = p_user;
  if v_email is null then raise exception 'USER_NOT_FOUND' using errcode = 'P0001'; end if;
  if exists (select 1 from platform_admins where user_id = p_user) then
    raise exception 'ALREADY_PLATFORM_ADMIN: esta pessoa já é administradora global' using errcode = 'P0001';
  end if;
  insert into platform_admins (user_id, created_by) values (p_user, app_user_id());
  insert into user_profiles (user_id, display_name) values (p_user, nullif(btrim(p_name), ''))
  on conflict (user_id) do update set display_name = coalesce(user_profiles.display_name, excluded.display_name);
  perform v2_platform_log('platform.admin.added', null,
    jsonb_build_object('user_id', p_user, 'email', v_email, 'name', btrim(p_name)));
end $$;

-- Auditoria da plataforma: filtros + paginação por cursor (created_at, id), mais recente primeiro
create or replace function v2_platform_audit(
  p_from date, p_to date, p_actor uuid, p_tenant uuid, p_action text,
  p_before_at timestamptz, p_before_id uuid, p_limit int
)
returns table (id uuid, created_at timestamptz, actor_user_id uuid, actor_name text, tenant_id uuid,
               tenant_name text, action text, detail jsonb)
language plpgsql stable security definer set search_path = public, pg_temp
as $$
begin
  perform v2_platform_assert();
  return query
  select l.id, l.created_at, l.actor_user_id, coalesce(up.display_name, au.email::text), l.tenant_id,
         t.name, l.action, l.detail
    from platform_audit_log l
    left join user_profiles up on up.user_id = l.actor_user_id
    left join auth.users au on au.id = l.actor_user_id
    left join tenants t on t.id = l.tenant_id
   where (p_from is null or l.created_at >= p_from::timestamptz)
     and (p_to is null or l.created_at < (p_to + 1)::timestamptz)
     and (p_actor is null or l.actor_user_id = p_actor)
     and (p_tenant is null or l.tenant_id = p_tenant)
     and (p_action is null or l.action like p_action || '%')
     and (p_before_at is null or (l.created_at, l.id) < (p_before_at, p_before_id))
   order by l.created_at desc, l.id desc
   limit least(greatest(coalesce(p_limit, 50), 1), 200);
end $$;

revoke all on function
  v2_platform_list_tenants(), v2_platform_tenant_history(uuid), v2_platform_list_admins(),
  v2_platform_set_admin_status(uuid, text, text), v2_platform_remove_admin(uuid, text),
  v2_platform_add_admin(uuid, text),
  v2_platform_audit(date, date, uuid, uuid, text, timestamptz, uuid, int)
  from public, anon, authenticated, ibg_api;
grant execute on function
  v2_platform_list_tenants(), v2_platform_tenant_history(uuid), v2_platform_list_admins(),
  v2_platform_set_admin_status(uuid, text, text), v2_platform_remove_admin(uuid, text),
  v2_platform_add_admin(uuid, text),
  v2_platform_audit(date, date, uuid, uuid, text, timestamptz, uuid, int)
  to ibg_platform;
