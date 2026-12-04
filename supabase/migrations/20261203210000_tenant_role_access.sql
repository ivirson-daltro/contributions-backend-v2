-- =============================================================================
-- Acesso dos perfis configurável por igreja
-- Cada igreja ajusta, por perfil e módulo, o nível: NONE (sem acesso), READ (só ver) ou
-- WRITE (ver e alterar). Só os ajustes são gravados; sem linha vale o padrão do perfil
-- (src/common/authorization/permissions.ts). O TENANT_ADMIN não é configurável.
-- =============================================================================

create table tenant_role_access (
  tenant_id  uuid not null references tenants(id),
  role       text not null check (role in ('TREASURER','SECRETARY','FISCAL','PRESIDENT','EBD_SUPERINTENDENT','EBD_TEACHER')),
  module     text not null check (module in ('dashboard','members','contributions','expenses','closings',
                                                'payables','fees','documents','ebd','audit')),
  level      text not null check (level in ('NONE','READ','WRITE')),
  updated_by uuid references auth.users(id),
  updated_at timestamptz not null default now(),
  primary key (tenant_id, role, module),
  -- módulos só de consulta não aceitam "ver e alterar"
  constraint tenant_role_access_level_ck check (level <> 'WRITE' or module not in ('dashboard','fees','audit'))
);

alter table tenant_role_access enable row level security;

-- Leitura: a igreja da transação e as igrejas do usuário (o /me monta as permissões de todas)
create policy tenant_role_access_visible on tenant_role_access for select
  using (tenant_id = app_tenant_id()
         or tenant_id in (select tm.tenant_id from tenant_memberships tm where tm.user_id = app_user_id()));
-- Escrita: só a igreja da transação
create policy tenant_role_access_insert on tenant_role_access for insert
  with check (tenant_id = app_tenant_id());
create policy tenant_role_access_update on tenant_role_access for update
  using (tenant_id = app_tenant_id()) with check (tenant_id = app_tenant_id());
create policy tenant_role_access_delete on tenant_role_access for delete
  using (tenant_id = app_tenant_id());

grant select, insert, update, delete on tenant_role_access to ibg_api;
revoke all on tenant_role_access from anon, authenticated;
