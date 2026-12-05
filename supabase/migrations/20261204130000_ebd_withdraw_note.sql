-- =============================================================================
-- EBD: comentário na saída do aluno da classe (motivo, contexto). Opcional; só em matrícula WITHDRAWN.
-- =============================================================================
alter table ebd_enrollments add column left_note text;
alter table ebd_enrollments add constraint ebd_enrollments_left_note_ck
  check (left_note is null or (status = 'WITHDRAWN' and char_length(left_note) between 1 and 500));
