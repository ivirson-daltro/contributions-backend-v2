-- =============================================================================
-- EBD · regras da igreja (aditiva)
--  * Classe por faixa etária (AGE) ou especial (SPECIAL, ex.: novos convertidos). Entrar ou sair de uma classe
--    especial é decisão do superintendente da EBD; nas classes por idade, o aluno só entra se a idade couber.
--    (A regra de quem pode mover é da API: o banco não conhece os perfis da requisição.)
--  * Limiar de "faltas seguidas" do alerta, configurável por igreja (padrão 3).
-- =============================================================================
set search_path = public, extensions, pg_temp;

alter table ebd_classes add column if not exists kind text not null default 'AGE';
alter table ebd_classes drop constraint if exists ebd_classes_kind_ck;
alter table ebd_classes add constraint ebd_classes_kind_ck check (kind in ('AGE', 'SPECIAL'));

alter table tenant_settings add column if not exists ebd_absence_alert_min smallint not null default 3;
alter table tenant_settings drop constraint if exists tenant_settings_ebd_absence_alert_min_ck;
alter table tenant_settings add constraint tenant_settings_ebd_absence_alert_min_ck check (ebd_absence_alert_min between 1 and 20);
