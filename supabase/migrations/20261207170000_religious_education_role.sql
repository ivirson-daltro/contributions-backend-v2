-- =============================================================================
-- IBG v2 · Perfil RELIGIOUS_EDUCATION ("Educação religiosa")
-- -----------------------------------------------------------------------------
--  Perfil novo que monta a escala do mês (F25). As permissões ficam na API
--  (src/common/authorization/permissions.ts) e são configuráveis por igreja (tenant_role_access).
--  Aditiva: só amplia as listas de perfis aceitos.
-- =============================================================================
set search_path = public, extensions, pg_temp;

alter table membership_roles drop constraint if exists membership_roles_role_check;
alter table membership_roles add constraint membership_roles_role_check
  check (role in ('TENANT_ADMIN','TREASURER','SECRETARY','FISCAL','PRESIDENT','EBD_SUPERINTENDENT','EBD_TEACHER',
                  'RELIGIOUS_EDUCATION'));

alter table invitations drop constraint if exists invitations_roles_check;
alter table invitations add constraint invitations_roles_check
  check (cardinality(roles) >= 1
         and roles <@ array['TENANT_ADMIN','TREASURER','SECRETARY','FISCAL','PRESIDENT',
                            'EBD_SUPERINTENDENT','EBD_TEACHER','RELIGIOUS_EDUCATION']::text[]);

alter table tenant_role_access drop constraint if exists tenant_role_access_role_check;
alter table tenant_role_access add constraint tenant_role_access_role_check
  check (role in ('TREASURER','SECRETARY','FISCAL','PRESIDENT','EBD_SUPERINTENDENT','EBD_TEACHER','RELIGIOUS_EDUCATION'));
