-- =============================================================================
-- IBG v2 · Escala do mês (F25): culto regular que não entra na escala
-- -----------------------------------------------------------------------------
--  Alguns cultos e reuniões regulares não têm dirigente por data (ex.: encontro das
--  organizações). Com in_schedule = false, o culto não gera datas na escala do mês nem
--  tabela no PDF; continua na relação de cultos regulares do calendário.
--  Os cultos já cadastrados continuam na escala.
-- =============================================================================
set search_path = public, extensions, pg_temp;

alter table regular_services add column in_schedule boolean not null default true;
