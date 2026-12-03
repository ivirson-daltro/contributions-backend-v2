-- =============================================================================
-- IBG v2 · 12 · Módulo EBD (Escola Bíblica Dominical)
-- -----------------------------------------------------------------------------
--  Classes por faixa, professores, períodos (trimestre/semestre), alunos (membros OU pessoas só da EBD),
--  matrículas, aulas com conteúdo, chamada (presença) e anotações do professor; frequência e
--  "faltas seguidas" calculadas no banco.
--  Perfis novos: EBD_SUPERINTENDENT (vê e gerencia toda a EBD) e EBD_TEACHER (só as próprias classes;
--  o recorte "só as próprias classes" é regra da API, o isolamento entre igrejas é do banco).
--  Aditiva: não altera dados existentes.
-- =============================================================================
set search_path = public, extensions, pg_temp;

-- ---------------------------------------------------------------- perfis novos
alter table membership_roles drop constraint if exists membership_roles_role_check;
alter table membership_roles add constraint membership_roles_role_check
  check (role in ('TENANT_ADMIN','TREASURER','SECRETARY','FISCAL','PRESIDENT','EBD_SUPERINTENDENT','EBD_TEACHER'));

alter table invitations drop constraint if exists invitations_roles_check;
alter table invitations add constraint invitations_roles_check
  check (cardinality(roles) >= 1
         and roles <@ array['TENANT_ADMIN','TREASURER','SECRETARY','FISCAL','PRESIDENT',
                            'EBD_SUPERINTENDENT','EBD_TEACHER']::text[]);

-- ---------------------------------------------------------------- períodos e classes
create table ebd_periods (
  id         uuid primary key default gen_random_uuid(),
  tenant_id  uuid not null references tenants(id),
  name       text not null check (btrim(name) <> ''),
  starts_on  date not null,
  ends_on    date not null,
  status     text not null default 'PLANNED' check (status in ('PLANNED','ACTIVE','CLOSED')),
  closed_at  timestamptz,
  closed_by_user_id uuid,
  notes      text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint ebd_periods_tenant_id_uk unique (tenant_id, id),
  constraint ebd_periods_dates_ck check (ends_on >= starts_on),
  constraint ebd_periods_closed_ck check ((status = 'CLOSED') = (closed_at is not null))
);
create unique index ebd_periods_name_uk on ebd_periods (tenant_id, app_norm(name));

create table ebd_classes (
  id          uuid primary key default gen_random_uuid(),
  tenant_id   uuid not null references tenants(id),
  name        text not null check (btrim(name) <> ''),
  description text,
  min_age     smallint check (min_age is null or min_age between 0 and 120),
  max_age     smallint check (max_age is null or max_age between 0 and 120),
  room        text,
  active      boolean not null default true,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now(),
  constraint ebd_classes_tenant_id_uk unique (tenant_id, id),
  constraint ebd_classes_ages_ck check (min_age is null or max_age is null or max_age >= min_age)
);
create unique index ebd_classes_name_uk on ebd_classes (tenant_id, app_norm(name));

-- professores da classe: são usuários da igreja (têm login), por isso apontam a associação
create table ebd_class_teachers (
  tenant_id     uuid not null references tenants(id),
  class_id      uuid not null,
  membership_id uuid not null,
  role          text not null default 'TEACHER' check (role in ('TEACHER','ASSISTANT')),
  assigned_at   timestamptz not null default now(),
  primary key (class_id, membership_id),
  constraint ebd_class_teachers_class_fk foreign key (tenant_id, class_id) references ebd_classes (tenant_id, id),
  constraint ebd_class_teachers_membership_fk foreign key (tenant_id, membership_id)
    references tenant_memberships (tenant_id, id)
);
create index ebd_class_teachers_membership_idx on ebd_class_teachers (tenant_id, membership_id);

-- ---------------------------------------------------------------- alunos
-- Aluno = membro cadastrado (member_id) OU pessoa só da EBD (visitante, criança): dados mínimos.
create table ebd_students (
  id                  uuid primary key default gen_random_uuid(),
  tenant_id           uuid not null references tenants(id),
  member_id           uuid,
  name                text,
  birth_date          date check (birth_date is null or birth_date <= current_date),
  phone               text,
  guardian_name       text,
  guardian_phone      text,
  guardian_member_id  uuid,
  guardian_consent_at timestamptz,          -- LGPD: consentimento do responsável (menores)
  status              text not null default 'ACTIVE' check (status in ('ACTIVE','INACTIVE')),
  notes               text,
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now(),
  constraint ebd_students_tenant_id_uk unique (tenant_id, id),
  constraint ebd_students_member_fk   foreign key (tenant_id, member_id) references members (tenant_id, id),
  constraint ebd_students_guardian_fk foreign key (tenant_id, guardian_member_id) references members (tenant_id, id),
  constraint ebd_students_identity_ck check (member_id is not null or nullif(btrim(name), '') is not null)
);
create unique index ebd_students_member_uk on ebd_students (tenant_id, member_id) where member_id is not null;
create index ebd_students_name_idx on ebd_students (tenant_id, app_norm(name)) where name is not null;

-- ---------------------------------------------------------------- matrículas
create table ebd_enrollments (
  id            uuid primary key default gen_random_uuid(),
  tenant_id     uuid not null references tenants(id),
  period_id     uuid not null,
  class_id      uuid not null,
  student_id    uuid not null,
  status        text not null default 'ACTIVE' check (status in ('ACTIVE','TRANSFERRED','WITHDRAWN','COMPLETED')),
  enrolled_on   date not null default current_date,
  left_on       date,
  promoted_from uuid,                        -- matrícula do período anterior (promoção de classe)
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  constraint ebd_enrollments_tenant_id_uk unique (tenant_id, id),
  constraint ebd_enrollments_period_fk  foreign key (tenant_id, period_id)  references ebd_periods  (tenant_id, id),
  constraint ebd_enrollments_class_fk   foreign key (tenant_id, class_id)   references ebd_classes  (tenant_id, id),
  constraint ebd_enrollments_student_fk foreign key (tenant_id, student_id) references ebd_students (tenant_id, id),
  constraint ebd_enrollments_promoted_fk foreign key (tenant_id, promoted_from) references ebd_enrollments (tenant_id, id),
  constraint ebd_enrollments_left_ck check ((status = 'ACTIVE') = (left_on is null)),
  constraint ebd_enrollments_dates_ck check (left_on is null or left_on >= enrolled_on)
);
-- um aluno está em UMA classe por período
create unique index ebd_enrollments_active_uk on ebd_enrollments (tenant_id, period_id, student_id) where status = 'ACTIVE';
create index ebd_enrollments_class_idx on ebd_enrollments (tenant_id, class_id, period_id);

-- ---------------------------------------------------------------- aulas (conteúdo)
create table ebd_lessons (
  id            uuid primary key default gen_random_uuid(),
  tenant_id     uuid not null references tenants(id),
  period_id     uuid not null,
  class_id      uuid not null,
  lesson_date   date not null,
  number        int check (number is null or number > 0),     -- "Lição 7"
  title         text,
  theme         text,
  bible_text    text,                                          -- texto bíblico
  content       text,                                          -- conteúdo/resumo ministrado
  status        text not null default 'PLANNED' check (status in ('PLANNED','HELD','CANCELLED')),
  cancel_reason text,
  taught_by_membership_id uuid,
  visitors_count int not null default 0 check (visitors_count >= 0),   -- visitantes sem cadastro
  attendance_closed_at timestamptz,                            -- chamada finalizada
  attendance_closed_by uuid,
  created_by    uuid,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  version       int not null default 1,
  constraint ebd_lessons_tenant_id_uk unique (tenant_id, id),
  constraint ebd_lessons_period_fk foreign key (tenant_id, period_id) references ebd_periods (tenant_id, id),
  constraint ebd_lessons_class_fk  foreign key (tenant_id, class_id)  references ebd_classes (tenant_id, id),
  constraint ebd_lessons_teacher_fk foreign key (tenant_id, taught_by_membership_id)
    references tenant_memberships (tenant_id, id),
  constraint ebd_lessons_day_uk unique (tenant_id, class_id, lesson_date),
  constraint ebd_lessons_cancel_ck check (status <> 'CANCELLED' or nullif(btrim(cancel_reason), '') is not null),
  constraint ebd_lessons_closed_ck check (attendance_closed_at is null or status = 'HELD')
);
create index ebd_lessons_period_idx on ebd_lessons (tenant_id, period_id, class_id, lesson_date);

-- ---------------------------------------------------------------- presença
create table ebd_attendance (
  tenant_id   uuid not null references tenants(id),
  lesson_id   uuid not null,
  student_id  uuid not null,
  status      text not null check (status in ('PRESENT','ABSENT','JUSTIFIED')),
  note        text,
  recorded_by uuid,
  recorded_at timestamptz not null default now(),
  updated_at  timestamptz not null default now(),
  primary key (lesson_id, student_id),
  constraint ebd_attendance_lesson_fk  foreign key (tenant_id, lesson_id)  references ebd_lessons  (tenant_id, id),
  constraint ebd_attendance_student_fk foreign key (tenant_id, student_id) references ebd_students (tenant_id, id)
);
create index ebd_attendance_student_idx on ebd_attendance (tenant_id, student_id);

-- ---------------------------------------------------------------- anotações do professor
create table ebd_student_notes (
  id                   uuid primary key default gen_random_uuid(),
  tenant_id            uuid not null references tenants(id),
  student_id           uuid not null,
  class_id             uuid,
  period_id            uuid,
  kind                 text not null default 'GENERAL' check (kind in ('GENERAL','PASTORAL','FOLLOW_UP','MILESTONE')),
  note                 text not null check (btrim(note) <> ''),
  noted_on             date not null default current_date,
  author_membership_id uuid not null,
  author_user_id       uuid,
  created_at           timestamptz not null default now(),
  updated_at           timestamptz not null default now(),
  version              int not null default 1,
  removed_at           timestamptz,
  constraint ebd_student_notes_student_fk foreign key (tenant_id, student_id) references ebd_students (tenant_id, id),
  constraint ebd_student_notes_class_fk   foreign key (tenant_id, class_id)   references ebd_classes  (tenant_id, id),
  constraint ebd_student_notes_period_fk  foreign key (tenant_id, period_id)  references ebd_periods  (tenant_id, id),
  constraint ebd_student_notes_author_fk  foreign key (tenant_id, author_membership_id)
    references tenant_memberships (tenant_id, id)
);
create index ebd_student_notes_student_idx on ebd_student_notes (tenant_id, student_id, noted_on desc) where removed_at is null;

-- ---------------------------------------------------------------- anexos de aula (material de apoio)
alter table attachments add column if not exists ebd_lesson_id uuid;
alter table attachments drop constraint if exists attachments_ebd_lesson_fk;
alter table attachments add constraint attachments_ebd_lesson_fk
  foreign key (tenant_id, ebd_lesson_id) references ebd_lessons (tenant_id, id) on delete restrict;
alter table attachments drop constraint if exists attachments_owner_ck;
alter table attachments add constraint attachments_owner_ck
  check (
    status = 'PENDING'
    -- anexo removido antes de ser vinculado (mantém a regra de 20261126100000_expense_attachments)
    or (status = 'REMOVED' and num_nonnulls(contribution_id, expense_id, payable_id, ebd_lesson_id) = 0)
    or num_nonnulls(contribution_id, expense_id, payable_id, ebd_lesson_id) = 1
  );
create index if not exists attachments_ebd_lesson_idx on attachments (tenant_id, ebd_lesson_id) where ebd_lesson_id is not null;

-- ================================================================ travas no banco
-- fim do dia de "hoje" no fuso da igreja (para impedir chamada de aula futura)
create or replace function v2_tenant_today(p_tenant uuid) returns date
language sql stable
as $$ select (now() at time zone coalesce((select timezone from tenants where id = p_tenant), 'UTC'))::date $$;

-- 1. aula dentro do período; período fechado trava aulas e chamadas
create or replace function v2_ebd_guard_lesson() returns trigger
language plpgsql as $$
declare p record;
begin
  if v2_guard_bypassed() then return new; end if;
  select starts_on, ends_on, status into p from ebd_periods where tenant_id = new.tenant_id and id = new.period_id;
  if new.lesson_date < p.starts_on or new.lesson_date > p.ends_on then
    raise exception 'EBD_LESSON_OUT_OF_PERIOD: a data da aula está fora do período (% a %)', p.starts_on, p.ends_on
      using errcode = 'P0001';
  end if;
  if p.status = 'CLOSED' then
    raise exception 'EBD_PERIOD_CLOSED: o período está encerrado; reabra para alterar aulas e chamadas' using errcode = 'P0001';
  end if;
  if tg_op = 'UPDATE' then
    if new.period_id <> old.period_id or new.class_id <> old.class_id then
      raise exception 'EBD_LESSON_MOVE_FORBIDDEN: a aula não muda de classe nem de período' using errcode = 'P0001';
    end if;
    new.updated_at := now();
    if row(new.lesson_date, new.number, new.title, new.theme, new.bible_text, new.content, new.status)
       is distinct from row(old.lesson_date, old.number, old.title, old.theme, old.bible_text, old.content, old.status) then
      new.version := old.version + 1;
    end if;
  end if;
  -- chamada só pode ser finalizada com TODOS os matriculados marcados
  if new.attendance_closed_at is not null and (tg_op = 'INSERT' or old.attendance_closed_at is null) then
    if exists (
      select 1 from ebd_enrollments e
       where e.tenant_id = new.tenant_id and e.period_id = new.period_id and e.class_id = new.class_id
         and e.enrolled_on <= new.lesson_date and (e.left_on is null or e.left_on >= new.lesson_date)
         and not exists (select 1 from ebd_attendance a where a.lesson_id = new.id and a.student_id = e.student_id)
    ) then
      raise exception 'EBD_ATTENDANCE_INCOMPLETE: há aluno matriculado sem presença/falta marcada' using errcode = 'P0001';
    end if;
  end if;
  return new;
end $$;
create trigger trg_ebd_lessons_guard before insert or update on ebd_lessons
  for each row execute function v2_ebd_guard_lesson();

-- 2. chamada: aula realizada, aluno matriculado na classe/período naquela data, não é futura, período aberto
create or replace function v2_ebd_guard_attendance() returns trigger
language plpgsql as $$
declare ls record; allow_future boolean;
begin
  if v2_guard_bypassed() then return new; end if;
  select l.id, l.status, l.class_id, l.period_id, l.lesson_date, p.status as pstatus
    into ls
    from ebd_lessons l join ebd_periods p on p.tenant_id = l.tenant_id and p.id = l.period_id
   where l.tenant_id = new.tenant_id and l.id = new.lesson_id;
  if ls.pstatus = 'CLOSED' then
    raise exception 'EBD_PERIOD_CLOSED: o período está encerrado; reabra para alterar aulas e chamadas' using errcode = 'P0001';
  end if;
  if ls.status <> 'HELD' then
    raise exception 'EBD_LESSON_NOT_HELD: marque a aula como realizada antes de lançar a chamada' using errcode = 'P0001';
  end if;
  select coalesce(allow_future_dates, false) into allow_future from tenant_settings where tenant_id = new.tenant_id;
  if ls.lesson_date > v2_tenant_today(new.tenant_id) and not coalesce(allow_future, false) then
    raise exception 'EBD_FUTURE_ATTENDANCE: não se lança chamada de aula futura' using errcode = 'P0001';
  end if;
  if not exists (
    select 1 from ebd_enrollments e
     where e.tenant_id = new.tenant_id and e.student_id = new.student_id
       and e.period_id = ls.period_id and e.class_id = ls.class_id
       and e.enrolled_on <= ls.lesson_date and (e.left_on is null or e.left_on >= ls.lesson_date)
  ) then
    raise exception 'EBD_STUDENT_NOT_ENROLLED: o aluno não estava matriculado nesta classe na data da aula' using errcode = 'P0001';
  end if;
  new.updated_at := now();
  return new;
end $$;
create trigger trg_ebd_attendance_guard before insert or update on ebd_attendance
  for each row execute function v2_ebd_guard_attendance();

-- 3. período fechado: grava quem/quando e exige que não haja aula PLANNED vencida? (a API avisa; o banco só carimba)
create or replace function v2_ebd_period_touch() returns trigger
language plpgsql as $$
begin
  new.updated_at := now();
  if new.status = 'CLOSED' and old.status <> 'CLOSED' and new.closed_at is null then new.closed_at := now(); end if;
  if new.status <> 'CLOSED' then new.closed_at := null; new.closed_by_user_id := null; end if;
  return new;
end $$;
create trigger trg_ebd_period_touch before update on ebd_periods
  for each row execute function v2_ebd_period_touch();

-- 4. anotação: autor e aluno não mudam; versão sobe na edição
create or replace function v2_ebd_note_guard() returns trigger
language plpgsql as $$
begin
  if new.author_membership_id <> old.author_membership_id or new.student_id <> old.student_id then
    raise exception 'EBD_NOTE_IMMUTABLE_OWNER: autor e aluno da anotação não mudam' using errcode = 'P0001';
  end if;
  if new.note is distinct from old.note or new.kind is distinct from old.kind then
    new.version := old.version + 1; new.updated_at := now();
  end if;
  return new;
end $$;
create trigger trg_ebd_note_guard before update on ebd_student_notes
  for each row execute function v2_ebd_note_guard();

-- 5. histórico da EBD não é apagado (use status / removed_at)
create trigger trg_v2_z_no_delete before delete on ebd_periods       for each row execute function v2_forbid_delete();
create trigger trg_v2_z_no_delete before delete on ebd_classes       for each row execute function v2_forbid_delete();
create trigger trg_v2_z_no_delete before delete on ebd_students      for each row execute function v2_forbid_delete();
create trigger trg_v2_z_no_delete before delete on ebd_enrollments   for each row execute function v2_forbid_delete();
create trigger trg_v2_z_no_delete before delete on ebd_lessons       for each row execute function v2_forbid_delete();
create trigger trg_v2_z_no_delete before delete on ebd_attendance    for each row execute function v2_forbid_delete();
create trigger trg_v2_z_no_delete before delete on ebd_student_notes for each row execute function v2_forbid_delete();

-- ================================================================ frequência e evolução (no banco)
-- Regras: só conta aula REALIZADA (HELD) com presença marcada.
--   frequência % = presentes / (presentes + faltas) — falta JUSTIFICADA sai do denominador;
--   faltas seguidas = quantas aulas, da mais recente para trás, sem presença (falta ou justificada),
--   até a primeira presença — é o que importa para o cuidado pastoral.
create or replace function v2_ebd_student_progress(p_student uuid, p_period uuid default null)
returns table (period_id uuid, period_name text, class_id uuid, class_name text,
               lessons_held int, present int, justified int, absent int,
               attendance_pct numeric, absence_streak int, last_present_on date)
language sql stable
set search_path = public, extensions, pg_temp
as $$
  with a as (
    select l.period_id, l.class_id, l.lesson_date, at.status,
           row_number() over (partition by l.period_id, l.class_id order by l.lesson_date desc) as rn
      from ebd_attendance at
      join ebd_lessons l on l.tenant_id = at.tenant_id and l.id = at.lesson_id and l.status = 'HELD'
     where at.tenant_id = app_tenant_id() and at.student_id = p_student
       and (p_period is null or l.period_id = p_period)
  )
  select a.period_id, p.name, a.class_id, c.name,
         count(*)::int,
         (count(*) filter (where a.status = 'PRESENT'))::int,
         (count(*) filter (where a.status = 'JUSTIFIED'))::int,
         (count(*) filter (where a.status = 'ABSENT'))::int,
         case when count(*) filter (where a.status in ('PRESENT','ABSENT')) = 0 then null
              else round(100.0 * count(*) filter (where a.status = 'PRESENT')
                         / count(*) filter (where a.status in ('PRESENT','ABSENT')), 1) end,
         coalesce(min(a.rn) filter (where a.status = 'PRESENT') - 1, count(*))::int,
         max(a.lesson_date) filter (where a.status = 'PRESENT')
    from a
    join ebd_periods p on p.tenant_id = app_tenant_id() and p.id = a.period_id
    join ebd_classes c on c.tenant_id = app_tenant_id() and c.id = a.class_id
   group by a.period_id, p.name, p.starts_on, a.class_id, c.name
   order by p.starts_on desc, c.name
$$;

-- resumo da classe no período: uma linha por aluno matriculado (inclui quem ainda não tem chamada)
create or replace function v2_ebd_class_summary(p_class uuid, p_period uuid)
returns table (student_id uuid, student_name text, enrollment_status text,
               lessons_held int, present int, justified int, absent int,
               attendance_pct numeric, absence_streak int, last_present_on date)
language sql stable
set search_path = public, extensions, pg_temp
as $$
  with enr as (
    select e.student_id, e.status
      from ebd_enrollments e
     where e.tenant_id = app_tenant_id() and e.class_id = p_class and e.period_id = p_period
  ),
  a as (
    select at.student_id, l.lesson_date, at.status,
           row_number() over (partition by at.student_id order by l.lesson_date desc) as rn
      from ebd_attendance at
      join ebd_lessons l on l.tenant_id = at.tenant_id and l.id = at.lesson_id and l.status = 'HELD'
     where at.tenant_id = app_tenant_id() and l.class_id = p_class and l.period_id = p_period
  )
  select s.id, coalesce(s.name, m.name), enr.status,
         coalesce(count(a.*), 0)::int,
         (count(a.*) filter (where a.status = 'PRESENT'))::int,
         (count(a.*) filter (where a.status = 'JUSTIFIED'))::int,
         (count(a.*) filter (where a.status = 'ABSENT'))::int,
         case when count(a.*) filter (where a.status in ('PRESENT','ABSENT')) = 0 then null
              else round(100.0 * count(a.*) filter (where a.status = 'PRESENT')
                         / count(a.*) filter (where a.status in ('PRESENT','ABSENT')), 1) end,
         coalesce(min(a.rn) filter (where a.status = 'PRESENT') - 1, count(a.*))::int,
         max(a.lesson_date) filter (where a.status = 'PRESENT')
    from enr
    join ebd_students s on s.tenant_id = app_tenant_id() and s.id = enr.student_id
    left join members m on m.tenant_id = app_tenant_id() and m.id = s.member_id
    left join a on a.student_id = s.id
   group by s.id, s.name, m.name, enr.status
   order by coalesce(s.name, m.name)
$$;

-- alunos com N faltas seguidas (ou mais) em períodos ATIVOS, para o acompanhamento
create or replace function v2_ebd_absence_alerts(p_min_streak int default 3, p_class uuid default null)
returns table (student_id uuid, student_name text, class_id uuid, class_name text,
               absence_streak int, last_present_on date, guardian_name text, guardian_phone text, phone text)
language sql stable
set search_path = public, extensions, pg_temp
as $$
  with a as (
    select at.student_id, l.class_id, l.lesson_date, at.status,
           row_number() over (partition by at.student_id, l.class_id order by l.lesson_date desc) as rn
      from ebd_attendance at
      join ebd_lessons l on l.tenant_id = at.tenant_id and l.id = at.lesson_id and l.status = 'HELD'
      join ebd_periods p on p.tenant_id = l.tenant_id and p.id = l.period_id and p.status = 'ACTIVE'
      join ebd_enrollments e on e.tenant_id = at.tenant_id and e.student_id = at.student_id
                            and e.class_id = l.class_id and e.period_id = l.period_id and e.status = 'ACTIVE'
     where at.tenant_id = app_tenant_id() and (p_class is null or l.class_id = p_class)
  ),
  streaks as (
    select student_id, class_id,
           coalesce(min(rn) filter (where status = 'PRESENT') - 1, count(*))::int as streak,
           max(lesson_date) filter (where status = 'PRESENT') as last_present
      from a group by student_id, class_id
  )
  select s.id, coalesce(s.name, m.name), st.class_id, c.name, st.streak, st.last_present,
         coalesce(s.guardian_name, gm.name), coalesce(s.guardian_phone, gm.phone), coalesce(s.phone, m.phone)
    from streaks st
    join ebd_students s on s.tenant_id = app_tenant_id() and s.id = st.student_id
    join ebd_classes c  on c.tenant_id = app_tenant_id() and c.id = st.class_id
    left join members m  on m.tenant_id = app_tenant_id() and m.id = s.member_id
    left join members gm on gm.tenant_id = app_tenant_id() and gm.id = s.guardian_member_id
   where st.streak >= greatest(coalesce(p_min_streak, 3), 1)
   order by st.streak desc, coalesce(s.name, m.name)
$$;

-- ================================================================ RLS e privilégios
do $$
declare t text;
begin
  foreach t in array array['ebd_periods','ebd_classes','ebd_class_teachers','ebd_students','ebd_enrollments',
                           'ebd_lessons','ebd_attendance','ebd_student_notes'] loop
    execute format('alter table %I enable row level security', t);
    execute format('create policy tenant_isolation on %I using (tenant_id = app_tenant_id()) with check (tenant_id = app_tenant_id())', t);
    execute format('grant select, insert, update, delete on %I to ibg_api', t);
    execute format('revoke all on %I from anon, authenticated', t);
  end loop;
end $$;
grant execute on function v2_ebd_student_progress(uuid, uuid), v2_ebd_class_summary(uuid, uuid),
                          v2_ebd_absence_alerts(int, uuid), v2_tenant_today(uuid) to ibg_api;
