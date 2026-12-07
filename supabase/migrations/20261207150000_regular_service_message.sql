-- =============================================================================
-- IBG v2 · Escala do mês (F25): culto regular com ou sem mensagem
-- -----------------------------------------------------------------------------
--  Cada culto regular diz se tem mensagem (preletor). Sem mensagem, a escala do culto tem só
--  destaque e dirigente. Os cultos já cadastrados continuam com mensagem.
-- =============================================================================
set search_path = public, extensions, pg_temp;

alter table regular_services add column has_message boolean not null default true;
