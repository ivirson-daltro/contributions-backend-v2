-- =============================================================================
-- Console da plataforma: procurar conta por e-mail sem ler auth.users diretamente.
-- O módulo da plataforma conecta como ibg_platform (SUPABASE_PLATFORM_DB_URL), que não tem acesso a
-- auth.users; esta função devolve só o id da conta, e apenas para ADMIN global ativo.
-- =============================================================================

create or replace function v2_platform_user_id_by_email(p_email text) returns uuid
language plpgsql stable security definer set search_path = public, pg_temp
as $$
declare
  v_id uuid;
begin
  perform v2_platform_assert();
  select id into v_id from auth.users where lower(email) = lower(btrim(p_email)) limit 1;
  return v_id;
end $$;

revoke all on function v2_platform_user_id_by_email(text) from public, anon, authenticated, ibg_api;
grant execute on function v2_platform_user_id_by_email(text) to ibg_platform;
