-- =============================================================================
-- IBG v2 · Escala do mês (F25): atividades e lembretes
-- -----------------------------------------------------------------------------
--  Além dos cultos regulares, o mês tem atividades (data, horário opcional, descrição e
--  responsável opcional) e lembretes (descrição e responsável opcional, sem data). O ministério
--  responsável deixa de ser obrigatório. As programações já gravadas continuam como atividades.
-- =============================================================================
set search_path = public, extensions, pg_temp;

alter table schedule_entries drop constraint schedule_entries_kind_check;
alter table schedule_entries drop constraint schedule_entries_kind_ck;
alter table schedule_entries drop constraint schedule_entries_date_ck;
alter table schedule_entries alter column entry_date drop not null;

alter table schedule_entries add constraint schedule_entries_kind_check
  check (kind in ('SERVICE', 'EVENT', 'REMINDER'));
-- culto regular: data e sem ministério; atividade: data e sem destaque; lembrete: só descrição e responsável
alter table schedule_entries add constraint schedule_entries_kind_ck check (
  (kind = 'SERVICE' and entry_date is not null and ministry_id is null)
  or (kind = 'EVENT' and entry_date is not null and tag is null)
  or (kind = 'REMINDER' and entry_date is null and starts_at is null and regular_service_id is null and tag is null)
);
alter table schedule_entries add constraint schedule_entries_date_ck check (
  entry_date is null or (extract(year from entry_date)::int = year and extract(month from entry_date)::int = month)
);
