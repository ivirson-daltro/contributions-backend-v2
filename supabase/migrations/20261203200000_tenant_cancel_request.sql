-- =============================================================================
-- Pedido de cancelamento da igreja (RN-1.6)
-- O administrador da igreja registra o pedido no próprio cadastro (antes era só uma
-- mensagem de WhatsApp para a plataforma). O ADMIN global vê o pedido na grade de igrejas.
-- A rotina de cancelamento em si (mudar o status e tratar os dados) fica para depois.
-- =============================================================================

alter table tenants
  add column cancel_requested_at   timestamptz,
  add column cancel_request_reason text check (cancel_request_reason is null or char_length(cancel_request_reason) between 5 and 500),
  add column cancel_requested_by   uuid references auth.users(id),
  add constraint tenants_cancel_request_ck check (
    (cancel_requested_at is null and cancel_request_reason is null and cancel_requested_by is null)
    or (cancel_requested_at is not null and cancel_request_reason is not null)
  );

-- A API só altera estas colunas pela política tenants_update_current (igreja da transação)
grant update (cancel_requested_at, cancel_request_reason, cancel_requested_by) on tenants to ibg_api;

-- Listagem da plataforma: acrescenta o pedido de cancelamento e quem pediu
drop function if exists v2_platform_list_tenants();
create function v2_platform_list_tenants()
returns table (
  id uuid, slug text, name text, status text, timezone text, trial_ends_at timestamptz,
  created_at timestamptz, active_users bigint, active_members bigint, storage_bytes bigint,
  has_active_tenant_admin boolean, pending_admin_invitation_expires_at timestamptz,
  document text, pending_invitation_id uuid, pending_invitation_email text, pending_invitation_name text,
  cancel_requested_at timestamptz, cancel_request_reason text, cancel_requested_by_name text)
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
         inv.expires_at, t.document, inv.id, inv.email::text, inv.name,
         t.cancel_requested_at, t.cancel_request_reason,
         coalesce(up.display_name, au.email::text)
    from tenants t
    left join lateral (
      select i.id, i.expires_at, i.email, i.name from invitations i
       where i.tenant_id = t.id and i.created_by_platform and i.roles = array['TENANT_ADMIN']
         and i.accepted_at is null and i.revoked_at is null and i.expires_at > now()
       order by i.expires_at desc limit 1
    ) inv on true
    left join user_profiles up on up.user_id = t.cancel_requested_by
    left join auth.users au on au.id = t.cancel_requested_by
   order by t.created_at desc;
end $$;

revoke all on function v2_platform_list_tenants() from public, anon, authenticated, ibg_api;
grant execute on function v2_platform_list_tenants() to ibg_platform;
