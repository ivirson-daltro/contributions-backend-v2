-- =============================================================================
-- EBD: todo membro é aluno; "novo aluno" cadastra só visitantes e crianças; professor é membro.
--
-- 1. ebd_students.kind: MEMBER (vinculado a members, criado automaticamente), VISITOR ou CHILD.
--    Todo membro (não excluído) tem o seu registro de aluno; membros novos ganham o registro por gatilho.
-- 2. ebd_class_teachers passa a apontar para members (o professor não precisa ter acesso ao sistema).
--    Quem tem acesso e é professor é reconhecido pelo vínculo tenant_memberships.member_id.
-- 3. ebd_lessons.taught_by_member_id substitui taught_by_membership_id.
-- Dados antigos: professor/“quem ensinou” sem cadastro de membro vinculado ao acesso não tem para onde ir
-- e é descartado (atribuição de professor) ou fica em branco (aula).
-- =============================================================================
select set_config('app.bypass_guards', 'on', false);

-- ---------------------------------------------------------------- 1. tipo do aluno
alter table ebd_students add column kind text;
update ebd_students set kind = case
  when member_id is not null then 'MEMBER'
  when birth_date is not null and birth_date > current_date - interval '12 years' then 'CHILD'
  else 'VISITOR' end;
alter table ebd_students alter column kind set not null;
alter table ebd_students add constraint ebd_students_kind_ck check (kind in ('MEMBER','VISITOR','CHILD'));
alter table ebd_students add constraint ebd_students_kind_member_ck check ((kind = 'MEMBER') = (member_id is not null));
alter table ebd_students add constraint ebd_students_child_birth_ck check (kind <> 'CHILD' or birth_date is not null);
create index ebd_students_kind_idx on ebd_students (tenant_id, kind);

insert into ebd_students (tenant_id, member_id, kind)
select m.tenant_id, m.id, 'MEMBER' from members m
 where m.deleted_at is null
   and not exists (select 1 from ebd_students s where s.tenant_id = m.tenant_id and s.member_id = m.id);

create or replace function v2_ebd_member_student() returns trigger language plpgsql
  set search_path = public, pg_temp as $$
begin
  insert into ebd_students (tenant_id, member_id, kind) values (new.tenant_id, new.id, 'MEMBER')
  on conflict (tenant_id, member_id) where member_id is not null do nothing;
  return new;
end $$;
create trigger trg_members_ebd_student after insert on members
  for each row execute function v2_ebd_member_student();

-- ---------------------------------------------------------------- 2. professor = membro
alter table ebd_class_teachers add column member_id uuid;
update ebd_class_teachers t set member_id = tm.member_id
  from tenant_memberships tm where tm.tenant_id = t.tenant_id and tm.id = t.membership_id;
delete from ebd_class_teachers where member_id is null;
delete from ebd_class_teachers t using (
  select ctid, row_number() over (partition by class_id, member_id order by (role = 'TEACHER') desc) as rn from ebd_class_teachers
) d where t.ctid = d.ctid and d.rn > 1;
alter table ebd_class_teachers drop column membership_id;   -- leva a chave primária, a FK e o índice antigos
alter table ebd_class_teachers alter column member_id set not null;
alter table ebd_class_teachers add primary key (class_id, member_id);
alter table ebd_class_teachers add constraint ebd_class_teachers_member_fk
  foreign key (tenant_id, member_id) references members (tenant_id, id);
create index ebd_class_teachers_member_idx on ebd_class_teachers (tenant_id, member_id);

-- ---------------------------------------------------------------- 3. quem ensinou a aula
alter table ebd_lessons add column taught_by_member_id uuid;
update ebd_lessons l set taught_by_member_id = tm.member_id
  from tenant_memberships tm where tm.tenant_id = l.tenant_id and tm.id = l.taught_by_membership_id;
alter table ebd_lessons drop column taught_by_membership_id;
alter table ebd_lessons add constraint ebd_lessons_teacher_fk
  foreign key (tenant_id, taught_by_member_id) references members (tenant_id, id);

select set_config('app.bypass_guards', '', false);
