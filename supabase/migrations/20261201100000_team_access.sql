-- Usuários e convites da igreja: o ibg_api não lê auth.users nem auth.mfa_factors,
-- então e-mail e situação do MFA chegam por funções restritas à igreja da transação.

create or replace function v2_tenant_user_accounts()
returns table (membership_id uuid, email text, mfa_enabled boolean)
language sql stable security definer set search_path = public, pg_temp
as $$
  select tm.id, u.email::text,
         exists (select 1 from auth.mfa_factors f where f.user_id = u.id and f.status = 'verified')
    from tenant_memberships tm
    join auth.users u on u.id = tm.user_id
   where tm.tenant_id = app_tenant_id()
$$;

-- Há associação não removida desta igreja para o e-mail?
create or replace function v2_tenant_email_has_access(p_email text)
returns boolean
language sql stable security definer set search_path = public, pg_temp
as $$
  select exists (
    select 1
      from tenant_memberships tm
      join auth.users u on u.id = tm.user_id
     where tm.tenant_id = app_tenant_id()
       and tm.status <> 'REMOVED'
       and lower(u.email) = lower(p_email)
  )
$$;

revoke all on function v2_tenant_user_accounts() from public, anon, authenticated;
revoke all on function v2_tenant_email_has_access(text) from public, anon, authenticated;
grant execute on function v2_tenant_user_accounts() to ibg_api;
grant execute on function v2_tenant_email_has_access(text) to ibg_api;

-- Motivo e autoria das mudanças de situação ficam também na própria associação
alter table tenant_memberships
  add column status_reason text,
  add column status_changed_at timestamptz,
  add column status_changed_by uuid;
