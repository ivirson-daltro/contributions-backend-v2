-- =============================================================================
-- EBD: novo tipo de anotação do aluno, PEDAGOGICAL ("Pedagógico"): aprendizagem, leitura, participação.
-- Mesmas regras de visibilidade dos demais tipos (RN-24.10).
-- =============================================================================
alter table ebd_student_notes drop constraint ebd_student_notes_kind_check;
alter table ebd_student_notes add constraint ebd_student_notes_kind_check
  check (kind in ('GENERAL','PASTORAL','PEDAGOGICAL','FOLLOW_UP','MILESTONE'));
