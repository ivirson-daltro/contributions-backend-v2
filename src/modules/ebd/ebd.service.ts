import {
  ConflictException, ForbiddenException, Injectable, NotFoundException, UnprocessableEntityException,
} from "@nestjs/common";
import { randomUUID } from "node:crypto";
import { Kysely, RawBuilder, sql } from "kysely";
import { AuditService } from "../../common/audit/audit.service";
import { EBD_ALL_CLASSES_ROLES } from "../../common/authorization/permissions";
import { Database, TenantTransactions } from "../../common/database/database.module";
import { pageResponse, parsePagination } from "../../common/http/pagination";
import {
  AttendanceDto, ClassDto, EbdSettingsDto, EnrollmentDto, LessonDto, LessonsQueryDto, NoteDto, PeriodDto, StudentDto, StudentMemberDto, StudentsQueryDto,
  TeachersDto, TransferDto, UpdateLessonDto, UpdateNoteDto, UpdateStudentDto,
} from "./ebd.dto";

export interface EbdContext {
  tenantId: string;
  userId: string;
  membershipId: string;
  roles: readonly string[];
  permissions: readonly string[];
  /** Calculado pela igreja (role-access); sem ele vale a lista padrão de perfis */
  allClasses?: boolean;
}

type Trx = Kysely<Database>;
/** null = todas as classes; lista = só as classes do professor */
type Scope = string[] | null;

/** Lista de uuids como parâmetro único (jsonb), compatível com qualquer driver */
const uuids = (ids: readonly string[]) => sql`array(select jsonb_array_elements_text(${JSON.stringify(ids)}::jsonb)::uuid)`;
const inScope = (scope: Scope, column: string): RawBuilder<unknown> =>
  scope === null ? sql`true` : sql`${sql.raw(column)} = any(${uuids(scope)})`;
/** Nome de quem tem acesso: nome de exibição, ou o nome do membro vinculado */
const MEMBERSHIP_NAME = sql`coalesce(nullif(btrim(up.display_name), ''), mm.name, 'Usuário')`;
/** Aluno membro acompanha a situação do cadastro de membros: membro inativo ou excluído é aluno inativo */
const STUDENT_STATUS = sql`case when s.kind = 'MEMBER' and (m.deleted_at is not null or m.status <> 'ACTIVE') then 'INACTIVE' else s.status end`;
/** Criança: menor de 12 anos no cadastro */
const CHILD_MAX_AGE = 11;

const withoutClass = <T extends { classId: string }>(teacher: T) => { const copy: Partial<T> = { ...teacher }; delete copy.classId; return copy as Omit<T, "classId">; };
/** Classe especial não tem faixa etária */
const ages = (body: ClassDto) => body.kind === "SPECIAL"
  ? { minAge: null, maxAge: null } : { minAge: body.minAge ?? null, maxAge: body.maxAge ?? null };
const notFound = (code: string) => new NotFoundException({ code });
const unprocessable = (code: string, detail: string) => new UnprocessableEntityException({ code, detail });

function ageRangeText(klass: { min_age: number | null; max_age: number | null }): string {
  if (klass.min_age !== null && klass.max_age !== null) return `${klass.min_age} a ${klass.max_age} anos`;
  return klass.min_age !== null ? `${klass.min_age} anos ou mais` : `até ${klass.max_age} anos`;
}

function ageOn(birthDate: string | null | undefined, today: string): number | null {
  if (!birthDate) return null;
  const [by, bm, bd] = birthDate.split("-").map(Number);
  const [ty, tm, td] = today.split("-").map(Number);
  return ty - by - (tm < bm || (tm === bm && td < bd) ? 1 : 0);
}

interface PeriodRow {
  id: string; name: string; starts_on: string; ends_on: string; status: string; notes: string | null;
  closed_at: string | null; students: string; lessons_held: string;
}
const toPeriod = (row: PeriodRow) => ({
  id: row.id, name: row.name, startsOn: row.starts_on, endsOn: row.ends_on, status: row.status, notes: row.notes,
  closedAt: row.closed_at, students: Number(row.students), lessonsHeld: Number(row.lessons_held),
});

interface ClassRow {
  id: string; name: string; kind: string; description: string | null; min_age: number | null; max_age: number | null;
  room: string | null; active: boolean;
}
const toClass = (row: ClassRow) => ({
  id: row.id, name: row.name, kind: row.kind, description: row.description, minAge: row.min_age, maxAge: row.max_age,
  room: row.room, active: row.active,
});

interface LessonRow {
  id: string; class_id: string; class_name: string; period_id: string; period_name: string; period_status: string;
  lesson_date: string; number: number | null; title: string | null; theme: string | null; bible_text: string | null;
  content: string | null; status: string; cancel_reason: string | null; taught_by_member_id: string | null;
  taught_by_name: string | null; visitors_count: number; attendance_closed_at: string | null; version: number;
  present: string; absent: string; justified: string;
}
const toLesson = (row: LessonRow) => ({
  id: row.id, classId: row.class_id, className: row.class_name, periodId: row.period_id, periodName: row.period_name,
  periodClosed: row.period_status === "CLOSED", lessonDate: row.lesson_date, number: row.number, title: row.title,
  theme: row.theme, bibleText: row.bible_text, content: row.content, status: row.status, cancelReason: row.cancel_reason,
  taughtBy: row.taught_by_member_id ? { memberId: row.taught_by_member_id, name: row.taught_by_name } : null,
  visitorsCount: row.visitors_count, attendanceClosed: row.attendance_closed_at !== null,
  attendance: { present: Number(row.present), absent: Number(row.absent), justified: Number(row.justified) },
  version: row.version,
});

const LESSON_SELECT = sql`
  select l.id, l.class_id, c.name as class_name, l.period_id, p.name as period_name, p.status as period_status,
         l.lesson_date::text, l.number, l.title, l.theme, l.bible_text, l.content, l.status, l.cancel_reason,
         l.taught_by_member_id, tb.name as taught_by_name, l.visitors_count,
         l.attendance_closed_at::text, l.version,
         (select count(*) from ebd_attendance a where a.lesson_id = l.id and a.status = 'PRESENT')::text as present,
         (select count(*) from ebd_attendance a where a.lesson_id = l.id and a.status = 'ABSENT')::text as absent,
         (select count(*) from ebd_attendance a where a.lesson_id = l.id and a.status = 'JUSTIFIED')::text as justified
    from ebd_lessons l
    join ebd_classes c on c.tenant_id = l.tenant_id and c.id = l.class_id
    join ebd_periods p on p.tenant_id = l.tenant_id and p.id = l.period_id
    left join members tb on tb.tenant_id = l.tenant_id and tb.id = l.taught_by_member_id
`;

/**
 * F24 — EBD. Professor é um membro da igreja (não precisa de acesso ao sistema). Quem tem acesso com o perfil
 * EBD_TEACHER e está vinculado ao cadastro de membro (tenant_memberships.member_id) só enxerga as classes
 * em que esse membro é professor: fora delas, 404.
 */
@Injectable()
export class EbdService {
  constructor(
    private readonly transactions: TenantTransactions,
    private readonly audit: AuditService,
  ) {}

  private tx<T>(ctx: EbdContext, fn: (trx: Trx, scope: Scope) => Promise<T>): Promise<T> {
    return this.transactions.withTenantTx({ tenantId: ctx.tenantId, userId: ctx.userId }, async (trx) => fn(trx, await this.scope(trx, ctx)));
  }

  private async scope(trx: Trx, ctx: EbdContext): Promise<Scope> {
    const allClasses = ctx.allClasses ?? ctx.roles.some((role) => (EBD_ALL_CLASSES_ROLES as readonly string[]).includes(role));
    if (allClasses) return null;
    return this.ownClasses(trx, ctx);
  }

  /** Classes em que o membro vinculado ao acesso é professor (independe do perfil) */
  private async ownClasses(trx: Trx, ctx: EbdContext) {
    const result = await sql<{ class_id: string }>`
      select t.class_id from ebd_class_teachers t
        join tenant_memberships tm on tm.tenant_id = t.tenant_id and tm.member_id = t.member_id
       where t.tenant_id = ${ctx.tenantId}::uuid and tm.id = ${ctx.membershipId}::uuid
    `.execute(trx);
    return result.rows.map((row) => row.class_id);
  }

  private async today(trx: Trx, tenantId: string): Promise<string> {
    const result = await sql<{ today: string }>`select v2_tenant_today(${tenantId}::uuid)::text as today`.execute(trx);
    return result.rows[0].today;
  }

  // ================================================================ períodos
  listPeriods(ctx: EbdContext) {
    return this.tx(ctx, async (trx) => (await this.periods(trx, ctx.tenantId)).map(toPeriod));
  }

  private async periods(trx: Trx, tenantId: string, id?: string) {
    const result = await sql<PeriodRow>`
      select p.id, p.name, p.starts_on::text, p.ends_on::text, p.status, p.notes, p.closed_at::text,
             (select count(*) from ebd_enrollments e where e.tenant_id = p.tenant_id and e.period_id = p.id
                and e.status in ('ACTIVE', 'COMPLETED'))::text as students,
             (select count(*) from ebd_lessons l where l.tenant_id = p.tenant_id and l.period_id = p.id and l.status = 'HELD')::text as lessons_held
        from ebd_periods p
       where p.tenant_id = ${tenantId}::uuid and (${id ?? null}::uuid is null or p.id = ${id ?? null}::uuid)
       order by p.starts_on desc, p.name
    `.execute(trx);
    return result.rows;
  }

  private async period(trx: Trx, tenantId: string, id: string, lock = false) {
    const result = await sql<{ id: string; name: string; starts_on: string; ends_on: string; status: string }>`
      select id, name, starts_on::text, ends_on::text, status from ebd_periods
       where tenant_id = ${tenantId}::uuid and id = ${id}::uuid ${lock ? sql`for update` : sql``}
    `.execute(trx);
    if (!result.rows[0]) throw notFound("EBD_PERIOD_NOT_FOUND");
    return result.rows[0];
  }

  createPeriod(ctx: EbdContext, body: PeriodDto) {
    return this.tx(ctx, async (trx) => {
      const id = randomUUID();
      await sql`
        insert into ebd_periods (id, tenant_id, name, starts_on, ends_on, notes)
        values (${id}::uuid, ${ctx.tenantId}::uuid, ${body.name}, ${body.startsOn}::date, ${body.endsOn}::date, ${body.notes ?? null})
      `.execute(trx);
      await this.audit.record(trx, { action: "EBD_PERIOD_CREATED", entity: "ebd_period", entityId: id, after: body });
      return toPeriod((await this.periods(trx, ctx.tenantId, id))[0]);
    });
  }

  updatePeriod(ctx: EbdContext, id: string, body: PeriodDto) {
    return this.tx(ctx, async (trx) => {
      const before = await this.period(trx, ctx.tenantId, id, true);
      if (before.status === "CLOSED") {
        throw new ConflictException({ code: "EBD_PERIOD_CLOSED", detail: "Reabra o período para alterá-lo." });
      }
      const outside = await sql<{ n: string }>`
        select count(*)::text as n from ebd_lessons
         where tenant_id = ${ctx.tenantId}::uuid and period_id = ${id}::uuid
           and (lesson_date < ${body.startsOn}::date or lesson_date > ${body.endsOn}::date)
      `.execute(trx);
      if (Number(outside.rows[0].n) > 0) {
        throw unprocessable("EBD_LESSON_OUT_OF_PERIOD", "Há aulas fora das novas datas. Ajuste as aulas antes de mudar o período.");
      }
      await sql`
        update ebd_periods set name = ${body.name}, starts_on = ${body.startsOn}::date, ends_on = ${body.endsOn}::date,
               notes = ${body.notes ?? null}
         where tenant_id = ${ctx.tenantId}::uuid and id = ${id}::uuid
      `.execute(trx);
      await this.audit.record(trx, {
        action: "EBD_PERIOD_UPDATED", entity: "ebd_period", entityId: id,
        before: { name: before.name, startsOn: before.starts_on, endsOn: before.ends_on }, after: body,
      });
      return toPeriod((await this.periods(trx, ctx.tenantId, id))[0]);
    });
  }

  activatePeriod(ctx: EbdContext, id: string) {
    return this.tx(ctx, async (trx) => {
      const before = await this.period(trx, ctx.tenantId, id, true);
      if (before.status !== "PLANNED") throw new ConflictException({ code: "EBD_PERIOD_NOT_PLANNED", detail: "Só um período planejado pode ser iniciado." });
      await sql`update ebd_periods set status = 'ACTIVE' where tenant_id = ${ctx.tenantId}::uuid and id = ${id}::uuid`.execute(trx);
      await this.audit.record(trx, { action: "EBD_PERIOD_UPDATED", entity: "ebd_period", entityId: id, before: { status: "PLANNED" }, after: { status: "ACTIVE" } });
      return toPeriod((await this.periods(trx, ctx.tenantId, id))[0]);
    });
  }

  /** Encerrar trava aulas e chamadas e conclui as matrículas ativas */
  closePeriod(ctx: EbdContext, id: string, reason: string | null) {
    return this.tx(ctx, async (trx) => {
      const before = await this.period(trx, ctx.tenantId, id, true);
      if (before.status === "CLOSED") throw new ConflictException({ code: "EBD_PERIOD_CLOSED", detail: "O período já está encerrado." });
      await sql`
        update ebd_periods set status = 'CLOSED', closed_at = now(), closed_by_user_id = ${ctx.userId}::uuid
         where tenant_id = ${ctx.tenantId}::uuid and id = ${id}::uuid
      `.execute(trx);
      const completed = await sql`
        update ebd_enrollments set status = 'COMPLETED', left_on = greatest(${before.ends_on}::date, enrolled_on), updated_at = now()
         where tenant_id = ${ctx.tenantId}::uuid and period_id = ${id}::uuid and status = 'ACTIVE'
      `.execute(trx);
      await this.audit.record(trx, {
        action: "EBD_PERIOD_CLOSED", entity: "ebd_period", entityId: id, reason: reason ?? undefined,
        before: { status: before.status }, after: { status: "CLOSED", enrollmentsCompleted: Number(completed.numAffectedRows ?? 0) },
      });
      return toPeriod((await this.periods(trx, ctx.tenantId, id))[0]);
    });
  }

  reopenPeriod(ctx: EbdContext, id: string, reason: string) {
    return this.tx(ctx, async (trx) => {
      const before = await this.period(trx, ctx.tenantId, id, true);
      if (before.status !== "CLOSED") throw new ConflictException({ code: "EBD_PERIOD_NOT_CLOSED", detail: "O período não está encerrado." });
      await sql`update ebd_periods set status = 'ACTIVE' where tenant_id = ${ctx.tenantId}::uuid and id = ${id}::uuid`.execute(trx);
      // matrículas concluídas no encerramento voltam a valer
      await sql`
        update ebd_enrollments e set status = 'ACTIVE', left_on = null, updated_at = now()
         where e.tenant_id = ${ctx.tenantId}::uuid and e.period_id = ${id}::uuid and e.status = 'COMPLETED'
           and not exists (select 1 from ebd_enrollments o where o.tenant_id = e.tenant_id and o.period_id = e.period_id
                             and o.student_id = e.student_id and o.status = 'ACTIVE')
      `.execute(trx);
      await this.audit.record(trx, {
        action: "EBD_PERIOD_REOPENED", entity: "ebd_period", entityId: id, reason, before: { status: "CLOSED" }, after: { status: "ACTIVE" },
      });
      return toPeriod((await this.periods(trx, ctx.tenantId, id))[0]);
    });
  }

  /** Período de referência das telas: o informado, senão o ativo mais recente, senão o mais recente */
  private async currentPeriodId(trx: Trx, tenantId: string, periodId?: string): Promise<string | null> {
    if (periodId) return (await this.period(trx, tenantId, periodId)).id;
    const result = await sql<{ id: string }>`
      select id from ebd_periods where tenant_id = ${tenantId}::uuid
       order by (status = 'ACTIVE') desc, (status = 'PLANNED' and starts_on <= v2_tenant_today(tenant_id)) desc, starts_on desc
       limit 1
    `.execute(trx);
    return result.rows[0]?.id ?? null;
  }

  // ================================================================ classes
  listClasses(ctx: EbdContext, periodId?: string) {
    return this.tx(ctx, async (trx, scope) => {
      const current = await this.currentPeriodId(trx, ctx.tenantId, periodId);
      const result = await sql<ClassRow & {
        students: string; lessons_held: string; attendance_pct: string | null;
        next_lesson: { id: string; date: string; title: string | null } | null;
      }>`
        select c.id, c.name, c.kind, c.description, c.min_age, c.max_age, c.room, c.active,
               (select count(*) from ebd_enrollments e where e.tenant_id = c.tenant_id and e.class_id = c.id
                  and e.period_id = ${current}::uuid and e.status in ('ACTIVE', 'COMPLETED'))::text as students,
               (select count(*) from ebd_lessons l where l.tenant_id = c.tenant_id and l.class_id = c.id
                  and l.period_id = ${current}::uuid and l.status = 'HELD')::text as lessons_held,
               (select round(100.0 * count(*) filter (where a.status = 'PRESENT')
                             / nullif(count(*) filter (where a.status in ('PRESENT', 'ABSENT')), 0), 1)::text
                  from ebd_attendance a join ebd_lessons l on l.tenant_id = a.tenant_id and l.id = a.lesson_id
                 where l.tenant_id = c.tenant_id and l.class_id = c.id and l.period_id = ${current}::uuid and l.status = 'HELD') as attendance_pct,
               (select jsonb_build_object('id', l.id, 'date', l.lesson_date::text, 'title', l.title)
                  from ebd_lessons l where l.tenant_id = c.tenant_id and l.class_id = c.id and l.period_id = ${current}::uuid
                   and l.status = 'PLANNED' and l.lesson_date >= v2_tenant_today(c.tenant_id)
                 order by l.lesson_date limit 1) as next_lesson
          from ebd_classes c
         where c.tenant_id = ${ctx.tenantId}::uuid and ${inScope(scope, "c.id")}
         order by c.active desc, c.min_age nulls last, c.name
      `.execute(trx);
      const settings = await this.settings(trx, ctx.tenantId);
      const alerts = await sql<{ class_id: string; n: string }>`
        select class_id, count(*)::text as n from v2_ebd_absence_alerts(${settings.absenceAlertMin}::int, null) group by class_id
      `.execute(trx);
      const alertCount = new Map(alerts.rows.map((row) => [row.class_id, Number(row.n)]));
      const teachers = await this.teachers(trx, ctx.tenantId);
      const own = await this.ownClasses(trx, ctx);
      const period = current ? toPeriod((await this.periods(trx, ctx.tenantId, current))[0]) : null;
      return {
        period,
        settings,
        classes: result.rows.map((row) => ({
          ...toClass(row),
          teachers: teachers.filter((teacher) => teacher.classId === row.id).map(withoutClass),
          students: Number(row.students),
          lessonsHeld: Number(row.lessons_held),
          attendancePct: row.attendance_pct === null ? null : Number(row.attendance_pct),
          alerts: alertCount.get(row.id) ?? 0,
          nextLesson: row.next_lesson,
          mine: own.includes(row.id),
        })),
      };
    });
  }

  private async teachers(trx: Trx, tenantId: string, classId?: string) {
    const result = await sql<{ class_id: string; member_id: string; role: string; name: string; has_access: boolean }>`
      select t.class_id, t.member_id, t.role, m.name,
             exists (select 1 from tenant_memberships tm where tm.tenant_id = t.tenant_id and tm.member_id = t.member_id
                        and tm.status = 'ACTIVE') as has_access
        from ebd_class_teachers t
        join members m on m.tenant_id = t.tenant_id and m.id = t.member_id
       where t.tenant_id = ${tenantId}::uuid and (${classId ?? null}::uuid is null or t.class_id = ${classId ?? null}::uuid)
       order by (t.role = 'TEACHER') desc, app_norm(m.name)
    `.execute(trx);
    return result.rows.map((row) => ({ classId: row.class_id, memberId: row.member_id, role: row.role, name: row.name, hasAccess: row.has_access }));
  }

  getClass(ctx: EbdContext, id: string) {
    return this.tx(ctx, async (trx, scope) => this.classDetail(trx, ctx, scope, id));
  }

  private async classDetail(trx: Trx, ctx: EbdContext, scope: Scope, id: string) {
    const row = await this.findClass(trx, ctx.tenantId, scope, id);
    const teachers = (await this.teachers(trx, ctx.tenantId, id)).map(withoutClass);
    return { ...toClass(row), teachers };
  }

  private async findClass(trx: Trx, tenantId: string, scope: Scope, id: string, lock = false) {
    const result = await sql<ClassRow>`
      select id, name, kind, description, min_age, max_age, room, active from ebd_classes
       where tenant_id = ${tenantId}::uuid and id = ${id}::uuid and ${inScope(scope, "id")}
       ${lock ? sql`for update` : sql``}
    `.execute(trx);
    if (!result.rows[0]) throw notFound("EBD_CLASS_NOT_FOUND");
    return result.rows[0];
  }

  createClass(ctx: EbdContext, body: ClassDto) {
    return this.tx(ctx, async (trx, scope) => {
      const id = randomUUID();
      await sql`
        insert into ebd_classes (id, tenant_id, name, kind, description, min_age, max_age, room, active)
        values (${id}::uuid, ${ctx.tenantId}::uuid, ${body.name}, ${body.kind ?? "AGE"}, ${body.description ?? null}, ${ages(body).minAge},
                ${ages(body).maxAge}, ${body.room ?? null}, ${body.active ?? true})
      `.execute(trx);
      await this.audit.record(trx, { action: "EBD_CLASS_CREATED", entity: "ebd_class", entityId: id, after: body });
      return this.classDetail(trx, ctx, scope, id);
    });
  }

  updateClass(ctx: EbdContext, id: string, body: ClassDto) {
    return this.tx(ctx, async (trx, scope) => {
      const before = toClass(await this.findClass(trx, ctx.tenantId, scope, id, true));
      await sql`
        update ebd_classes set name = ${body.name}, kind = ${body.kind ?? "AGE"}, description = ${body.description ?? null},
               min_age = ${ages(body).minAge}, max_age = ${ages(body).maxAge}, room = ${body.room ?? null}, active = ${body.active ?? before.active}, updated_at = now()
         where tenant_id = ${ctx.tenantId}::uuid and id = ${id}::uuid
      `.execute(trx);
      await this.audit.record(trx, { action: "EBD_CLASS_UPDATED", entity: "ebd_class", entityId: id, before, after: body });
      return this.classDetail(trx, ctx, scope, id);
    });
  }

  /** Substitui os professores da classe; professor é membro ativo da igreja (com ou sem acesso ao sistema) */
  setTeachers(ctx: EbdContext, id: string, body: TeachersDto) {
    return this.tx(ctx, async (trx, scope) => {
      await this.findClass(trx, ctx.tenantId, scope, id, true);
      const ids = body.teachers.map((teacher) => teacher.memberId);
      if (ids.length) {
        const valid = await sql<{ n: string }>`
          select count(*)::text as n from members
           where tenant_id = ${ctx.tenantId}::uuid and status = 'ACTIVE' and deleted_at is null and id = any(${uuids(ids)})
        `.execute(trx);
        if (Number(valid.rows[0].n) !== ids.length) throw unprocessable("INVALID_REFERENCE", "Escolha professores entre os membros ativos da igreja.");
      }
      const before = (await this.teachers(trx, ctx.tenantId, id)).map(({ memberId, role }) => ({ memberId, role }));
      await sql`delete from ebd_class_teachers where tenant_id = ${ctx.tenantId}::uuid and class_id = ${id}::uuid`.execute(trx);
      if (body.teachers.length) {
        await sql`
          insert into ebd_class_teachers (tenant_id, class_id, member_id, role)
          select ${ctx.tenantId}::uuid, ${id}::uuid, t.member_id, t.role
            from jsonb_to_recordset(${JSON.stringify(body.teachers.map((teacher) => ({ member_id: teacher.memberId, role: teacher.role })))}::jsonb)
                 as t(member_id uuid, role text)
        `.execute(trx);
      }
      const added = body.teachers.filter((teacher) => !before.some((old) => old.memberId === teacher.memberId && old.role === teacher.role));
      const removed = before.filter((old) => !body.teachers.some((teacher) => teacher.memberId === old.memberId));
      if (added.length) await this.audit.record(trx, { action: "EBD_TEACHER_ASSIGNED", entity: "ebd_class", entityId: id, before: { teachers: before }, after: { teachers: added } });
      if (removed.length) await this.audit.record(trx, { action: "EBD_TEACHER_REMOVED", entity: "ebd_class", entityId: id, before: { teachers: removed } });
      return this.classDetail(trx, ctx, scope, id);
    });
  }

  /**
   * Membros ativos que podem ser professores. Quem tem acesso vinculado ao cadastro traz os perfis
   * (os da EBD aparecem primeiro); sem acesso, o professor só não entra no sistema.
   */
  teacherOptions(ctx: EbdContext) {
    return this.tx(ctx, async (trx) => {
      const result = await sql<{ member_id: string; name: string; roles: string[]; has_access: boolean }>`
        select m.id as member_id, m.name,
               coalesce(array_agg(distinct mr.role) filter (where mr.role is not null), array[]::text[]) as roles,
               bool_or(tm.id is not null) as has_access
          from members m
          left join tenant_memberships tm on tm.tenant_id = m.tenant_id and tm.member_id = m.id and tm.status = 'ACTIVE'
          left join membership_roles mr on mr.membership_id = tm.id
         where m.tenant_id = ${ctx.tenantId}::uuid and m.deleted_at is null and m.status = 'ACTIVE'
         group by m.id, m.name
         order by coalesce(bool_or(mr.role in ('EBD_TEACHER', 'EBD_SUPERINTENDENT')), false) desc, app_norm(m.name)
      `.execute(trx);
      return result.rows.map((row) => ({ memberId: row.member_id, name: row.name, roles: [...row.roles].sort(), hasAccess: row.has_access }));
    });
  }

  classSummary(ctx: EbdContext, classId: string, periodId?: string) {
    return this.tx(ctx, async (trx, scope) => {
      await this.findClass(trx, ctx.tenantId, scope, classId);
      const current = await this.currentPeriodId(trx, ctx.tenantId, periodId);
      if (!current) return { periodId: null, students: [] };
      const result = await sql<{
        student_id: string; student_name: string; enrollment_status: string; lessons_held: number; present: number;
        justified: number; absent: number; attendance_pct: string | null; absence_streak: number; last_present_on: string | null;
      }>`select student_id, student_name, enrollment_status, lessons_held, present, justified, absent,
                attendance_pct::text, absence_streak, last_present_on::text
           from v2_ebd_class_summary(${classId}::uuid, ${current}::uuid)`.execute(trx);
      const enrollments = await sql<{ id: string; student_id: string; enrolled_on: string; left_on: string | null; left_note: string | null }>`
        select distinct on (student_id) id, student_id, enrolled_on::text, left_on::text, left_note from ebd_enrollments
         where tenant_id = ${ctx.tenantId}::uuid and class_id = ${classId}::uuid and period_id = ${current}::uuid
         order by student_id, (status = 'ACTIVE') desc, enrolled_on desc
      `.execute(trx);
      const byStudent = new Map(enrollments.rows.map((row) => [row.student_id, row]));
      return {
        periodId: current,
        students: result.rows.map((row) => ({
          studentId: row.student_id, name: row.student_name, enrollmentId: byStudent.get(row.student_id)?.id ?? null,
          enrollmentStatus: row.enrollment_status, enrolledOn: byStudent.get(row.student_id)?.enrolled_on ?? null,
          leftOn: byStudent.get(row.student_id)?.left_on ?? null, leftNote: byStudent.get(row.student_id)?.left_note ?? null,
          lessonsHeld: row.lessons_held, present: row.present, justified: row.justified, absent: row.absent,
          attendancePct: row.attendance_pct === null ? null : Number(row.attendance_pct),
          absenceStreak: row.absence_streak, lastPresentOn: row.last_present_on,
        })),
      };
    });
  }

  // ================================================================ alunos
  listStudents(ctx: EbdContext, query: StudentsQueryDto) {
    const pagination = parsePagination({ page: query.page, pageSize: query.pageSize });
    return this.tx(ctx, async (trx, scope) => {
      const today = await this.today(trx, ctx.tenantId);
      const result = await sql<{
        id: string; kind: string; name: string; member_id: string | null; birth_date: string | null; phone: string | null; status: string;
        guardian_name: string | null; guardian_phone: string | null;
        current: { enrollmentId: string; classId: string; className: string; periodId: string; periodName: string } | null;
        total: string;
      }>`
        select s.id, s.kind, coalesce(s.name, m.name) as name, s.member_id, coalesce(s.birth_date, m.birth_date)::text as birth_date,
               coalesce(s.phone, m.phone) as phone, ${STUDENT_STATUS} as status, coalesce(s.guardian_name, gm.name) as guardian_name,
               coalesce(s.guardian_phone, gm.phone) as guardian_phone,
               (select jsonb_build_object('enrollmentId', e.id, 'classId', c.id, 'className', c.name, 'periodId', p.id, 'periodName', p.name)
                  from ebd_enrollments e
                  join ebd_classes c on c.tenant_id = e.tenant_id and c.id = e.class_id
                  join ebd_periods p on p.tenant_id = e.tenant_id and p.id = e.period_id
                 where e.tenant_id = s.tenant_id and e.student_id = s.id and e.status = 'ACTIVE'
                   and (${query.periodId ?? null}::uuid is null or e.period_id = ${query.periodId ?? null}::uuid)
                 order by p.starts_on desc limit 1) as current,
               count(*) over ()::text as total
          from ebd_students s
          left join members m on m.tenant_id = s.tenant_id and m.id = s.member_id
          left join members gm on gm.tenant_id = s.tenant_id and gm.id = s.guardian_member_id
         where s.tenant_id = ${ctx.tenantId}::uuid
           and (s.kind <> 'MEMBER' or m.deleted_at is null)
           and (${query.kind ?? null}::text is null or s.kind = ${query.kind ?? null}::text)
           and (${query.status ?? null}::text is null or ${STUDENT_STATUS} = ${query.status ?? null}::text)
           and (${query.q || null}::text is null or app_norm(coalesce(s.name, m.name)) like '%' || app_norm(${query.q || null}::text) || '%')
           and (${query.classId ?? null}::uuid is null or exists (
                 select 1 from ebd_enrollments e where e.tenant_id = s.tenant_id and e.student_id = s.id and e.status = 'ACTIVE'
                    and e.class_id = ${query.classId ?? null}::uuid
                    and (${query.periodId ?? null}::uuid is null or e.period_id = ${query.periodId ?? null}::uuid)))
           and (${scope === null}::boolean or exists (
                 select 1 from ebd_enrollments e where e.tenant_id = s.tenant_id and e.student_id = s.id
                    and ${inScope(scope, "e.class_id")}))
         order by app_norm(coalesce(s.name, m.name)), s.id
         limit ${pagination.pageSize} offset ${pagination.offset}
      `.execute(trx);
      const data = result.rows.map((row) => {
        const age = ageOn(row.birth_date, today);
        return {
          id: row.id, kind: row.kind, name: row.name, memberId: row.member_id, birthDate: row.birth_date, age, phone: row.phone,
          status: row.status, guardianName: row.guardian_name, guardianPhone: row.guardian_phone,
          minor: age !== null && age < 18, current: row.current,
        };
      });
      return pageResponse(data, Number(result.rows[0]?.total ?? 0), pagination);
    });
  }

  getStudent(ctx: EbdContext, id: string) {
    return this.tx(ctx, async (trx, scope) => this.studentDetail(trx, ctx, scope, id));
  }

  private async assertStudentVisible(trx: Trx, ctx: EbdContext, scope: Scope, id: string) {
    const result = await sql<{ id: string }>`
      select s.id from ebd_students s
       where s.tenant_id = ${ctx.tenantId}::uuid and s.id = ${id}::uuid
         and (${scope === null}::boolean or exists (select 1 from ebd_enrollments e where e.tenant_id = s.tenant_id
               and e.student_id = s.id and ${inScope(scope, "e.class_id")}))
    `.execute(trx);
    if (!result.rows[0]) throw notFound("EBD_STUDENT_NOT_FOUND");
  }

  private async studentDetail(trx: Trx, ctx: EbdContext, scope: Scope, id: string) {
    await this.assertStudentVisible(trx, ctx, scope, id);
    const today = await this.today(trx, ctx.tenantId);
    const result = await sql<{
      id: string; kind: string; member_id: string | null; member_name: string | null; name: string | null; display_name: string;
      birth_date: string | null; phone: string | null; guardian_name: string | null; guardian_phone: string | null;
      guardian_member_id: string | null; guardian_member_name: string | null; guardian_consent_at: string | null;
      status: string; notes: string | null;
    }>`
      select s.id, s.kind, s.member_id, m.name as member_name, s.name, coalesce(s.name, m.name) as display_name,
             coalesce(s.birth_date, m.birth_date)::text as birth_date, coalesce(s.phone, m.phone) as phone,
             s.guardian_name, coalesce(s.guardian_phone, gm.phone) as guardian_phone, s.guardian_member_id,
             gm.name as guardian_member_name, s.guardian_consent_at::text, ${STUDENT_STATUS} as status, s.notes
        from ebd_students s
        left join members m on m.tenant_id = s.tenant_id and m.id = s.member_id
        left join members gm on gm.tenant_id = s.tenant_id and gm.id = s.guardian_member_id
       where s.tenant_id = ${ctx.tenantId}::uuid and s.id = ${id}::uuid
    `.execute(trx);
    const row = result.rows[0];
    const enrollments = await sql<{
      id: string; class_id: string; class_name: string; period_id: string; period_name: string; period_status: string;
      status: string; enrolled_on: string; left_on: string | null; left_note: string | null;
    }>`
      select e.id, e.class_id, c.name as class_name, e.period_id, p.name as period_name, p.status as period_status,
             e.status, e.enrolled_on::text, e.left_on::text, e.left_note
        from ebd_enrollments e
        join ebd_classes c on c.tenant_id = e.tenant_id and c.id = e.class_id
        join ebd_periods p on p.tenant_id = e.tenant_id and p.id = e.period_id
       where e.tenant_id = ${ctx.tenantId}::uuid and e.student_id = ${id}::uuid and ${inScope(scope, "e.class_id")}
       order by p.starts_on desc, e.enrolled_on desc
    `.execute(trx);
    const age = ageOn(row.birth_date, today);
    return {
      id: row.id, kind: row.kind, memberId: row.member_id, memberName: row.member_name, name: row.display_name, ownName: row.name,
      birthDate: row.birth_date, age, minor: age !== null && age < 18, phone: row.phone,
      guardian: { name: row.guardian_name ?? row.guardian_member_name, phone: row.guardian_phone, memberId: row.guardian_member_id,
                  memberName: row.guardian_member_name, consentAt: row.guardian_consent_at },
      status: row.status, notes: row.notes,
      enrollments: enrollments.rows.map((item) => ({
        id: item.id, classId: item.class_id, className: item.class_name, periodId: item.period_id, periodName: item.period_name,
        periodClosed: item.period_status === "CLOSED", status: item.status, enrolledOn: item.enrolled_on, leftOn: item.left_on, leftNote: item.left_note,
      })),
    };
  }

  /** Cadastra visitante ou criança; membros já são alunos (registro criado com o membro) */
  createStudent(ctx: EbdContext, body: StudentDto) {
    return this.tx(ctx, async (trx, scope) => {
      const id = randomUUID();
      const values = await this.studentValues(trx, ctx, body.kind, body, null, true);
      await sql`
        insert into ebd_students (id, tenant_id, kind, name, birth_date, phone, guardian_name, guardian_phone,
                                  guardian_member_id, guardian_consent_at, status, notes)
        values (${id}::uuid, ${ctx.tenantId}::uuid, ${body.kind}, ${values.name}, ${values.birthDate}::date,
                ${values.phone}, ${values.guardianName}, ${values.guardianPhone}, ${values.guardianMemberId}::uuid,
                ${values.consent ? sql`now()` : null}, ${body.status ?? "ACTIVE"}, ${body.notes ?? null})
      `.execute(trx);
      await this.audit.record(trx, { action: "EBD_STUDENT_CREATED", entity: "ebd_student", entityId: id, after: this.auditStudent(body.kind, body) });
      return this.studentDetail(trx, ctx, scope, id);
    });
  }

  updateStudent(ctx: EbdContext, id: string, body: UpdateStudentDto) {
    return this.tx(ctx, async (trx, scope) => {
      await this.assertStudentVisible(trx, ctx, scope, id);
      const before = await sql<{ guardian_consent_at: string | null; kind: string; name: string | null; status: string }>`
        select guardian_consent_at::text, kind, name, status from ebd_students
         where tenant_id = ${ctx.tenantId}::uuid and id = ${id}::uuid for update
      `.execute(trx);
      const current = before.rows[0];
      if (current.kind === "MEMBER") {
        // dados pessoais do aluno membro vêm do cadastro de membros (ver updateStudentMember)
        await sql`
          update ebd_students set status = ${body.status ?? current.status}, notes = ${body.notes ?? null}, updated_at = now()
           where tenant_id = ${ctx.tenantId}::uuid and id = ${id}::uuid
        `.execute(trx);
        await this.audit.record(trx, {
          action: "EBD_STUDENT_UPDATED", entity: "ebd_student", entityId: id,
          before: { kind: "MEMBER", status: current.status }, after: { kind: "MEMBER", status: body.status ?? current.status },
        });
        return this.studentDetail(trx, ctx, scope, id);
      }
      const kind = body.kind ?? (current.kind as "VISITOR" | "CHILD");
      if (!body.name) throw unprocessable("VALIDATION_ERROR", "Informe o nome.");
      // a idade só decide o tipo no cadastro ou quando o tipo muda: a criança que faz 12 anos continua criança
      const values = await this.studentValues(trx, ctx, kind, body, current.guardian_consent_at, kind !== current.kind);
      await sql`
        update ebd_students set kind = ${kind}, name = ${values.name}, birth_date = ${values.birthDate}::date,
               phone = ${values.phone}, guardian_name = ${values.guardianName}, guardian_phone = ${values.guardianPhone},
               guardian_member_id = ${values.guardianMemberId}::uuid,
               guardian_consent_at = ${values.consent ? (current.guardian_consent_at ? sql`guardian_consent_at` : sql`now()`) : null},
               status = ${body.status ?? current.status}, notes = ${body.notes ?? null}, updated_at = now()
         where tenant_id = ${ctx.tenantId}::uuid and id = ${id}::uuid
      `.execute(trx);
      await this.audit.record(trx, {
        action: "EBD_STUDENT_UPDATED", entity: "ebd_student", entityId: id,
        before: { kind: current.kind, name: current.name, status: current.status }, after: this.auditStudent(kind, body),
      });
      return this.studentDetail(trx, ctx, scope, id);
    });
  }

  // ---------------------------------------------------------------- cadastro do membro (pela EBD)
  /** Dados básicos do membro vinculado ao aluno, para quem cuida da EBD manter o cadastro em dia */
  getStudentMember(ctx: EbdContext, id: string) {
    return this.tx(ctx, async (trx, scope) => {
      const memberId = await this.studentMemberId(trx, ctx, scope, id);
      return this.memberBasics(trx, ctx.tenantId, memberId);
    });
  }

  /**
   * Altera só nome, nascimento, sexo, telefone e e-mail do membro, e só de quem é aluno da EBD.
   * O restante do cadastro (tipo, situação, endereço, datas da igreja) continua com a secretaria.
   */
  updateStudentMember(ctx: EbdContext, id: string, body: StudentMemberDto) {
    return this.tx(ctx, async (trx, scope) => {
      const memberId = await this.studentMemberId(trx, ctx, scope, id);
      await sql`select 1 from members where tenant_id = ${ctx.tenantId}::uuid and id = ${memberId}::uuid for update`.execute(trx);
      const before = await this.memberBasics(trx, ctx.tenantId, memberId);
      await sql`
        update members set name = ${body.name}, birth_date = ${body.birthDate}::date, gender = ${body.gender},
               phone = ${body.phone}, email = ${body.email}
         where tenant_id = ${ctx.tenantId}::uuid and id = ${memberId}::uuid and deleted_at is null
      `.execute(trx);
      const after = await this.memberBasics(trx, ctx.tenantId, memberId);
      const changedFields = (Object.keys(after) as (keyof typeof after)[]).filter((key) => key !== "id" && after[key] !== before[key]);
      if (changedFields.length) {
        // Mesma ação do cadastro de membros, marcando a origem: a trilha do membro fica num lugar só
        await this.audit.record(trx, {
          action: "MEMBER_UPDATED", entity: "member", entityId: memberId,
          before, after: { ...after, changedFields, source: "ebd", studentId: id },
        });
      }
      return this.studentDetail(trx, ctx, scope, id);
    });
  }

  private async studentMemberId(trx: Trx, ctx: EbdContext, scope: Scope, id: string): Promise<string> {
    await this.assertStudentVisible(trx, ctx, scope, id);
    const result = await sql<{ member_id: string }>`
      select s.member_id from ebd_students s
        join members m on m.tenant_id = s.tenant_id and m.id = s.member_id and m.deleted_at is null
       where s.tenant_id = ${ctx.tenantId}::uuid and s.id = ${id}::uuid
    `.execute(trx);
    const memberId = result.rows[0]?.member_id;
    if (!memberId) throw unprocessable("EBD_STUDENT_NOT_MEMBER", "Este aluno não está vinculado a um cadastro de membro.");
    return memberId;
  }

  private async memberBasics(trx: Trx, tenantId: string, memberId: string) {
    const result = await sql<{ id: string; name: string; birthDate: string | null; gender: string | null; phone: string | null; email: string | null }>`
      select id, name, birth_date::text as "birthDate", gender, phone, email
        from members where tenant_id = ${tenantId}::uuid and id = ${memberId}::uuid and deleted_at is null
    `.execute(trx);
    const member = result.rows[0];
    if (!member) throw notFound("MEMBER_NOT_FOUND");
    return member;
  }

  /** Dados mínimos no log: sem telefone nem nascimento (podem ser de criança) */
  private auditStudent(kind: string, body: UpdateStudentDto) {
    return { kind, name: body.name ?? null, status: body.status ?? "ACTIVE", guardianConsent: body.guardianConsent ?? null };
  }

  /**
   * Regras de visitante e criança.
   * Criança: menor de 12 anos, com nascimento, responsável (nome e telefone, ou membro responsável) e
   * consentimento do responsável (LGPD art. 14). Visitante: 12 anos ou mais (ou sem nascimento), sem responsável.
   * `checkAge`: a idade decide o tipo no cadastro e quando o tipo muda.
   */
  private async studentValues(
    trx: Trx, ctx: EbdContext, kind: "VISITOR" | "CHILD", body: UpdateStudentDto, existingConsent: string | null, checkAge: boolean,
  ) {
    const age = ageOn(body.birthDate, await this.today(trx, ctx.tenantId));
    if (kind === "VISITOR") {
      if (checkAge && age !== null && age <= CHILD_MAX_AGE) {
        throw unprocessable("EBD_VISITOR_IS_CHILD", "Menor de 12 anos é cadastrado como criança, com o responsável.");
      }
      return { name: body.name ?? null, birthDate: body.birthDate ?? null, phone: body.phone ?? null,
               guardianName: null, guardianPhone: null, guardianMemberId: null, consent: false };
    }
    if (age === null) throw unprocessable("EBD_CHILD_BIRTH_REQUIRED", "Informe a data de nascimento da criança.");
    if (checkAge && age > CHILD_MAX_AGE) {
      throw unprocessable("EBD_CHILD_TOO_OLD", "Criança é quem tem menos de 12 anos. A partir dos 12, cadastre como visitante.");
    }
    if (body.guardianMemberId) {
      const guardian = await sql`select 1 from members where tenant_id = ${ctx.tenantId}::uuid and deleted_at is null and id = ${body.guardianMemberId}::uuid`.execute(trx);
      if (!guardian.rows[0]) throw unprocessable("INVALID_REFERENCE", "Membro não encontrado.");
    }
    const consent = body.guardianConsent ?? existingConsent !== null;
    const guardian = (body.guardianName && body.guardianPhone) || body.guardianMemberId;
    if (!guardian || !consent) {
      throw unprocessable("EBD_GUARDIAN_REQUIRED", "Para a criança, informe o responsável (nome e telefone, ou membro) e registre o consentimento dele.");
    }
    return {
      name: body.name ?? null, birthDate: body.birthDate ?? null, phone: body.phone ?? null,
      guardianName: body.guardianName ?? null, guardianPhone: body.guardianPhone ?? null,
      guardianMemberId: body.guardianMemberId ?? null, consent,
    };
  }

  /** Evolução do aluno por período e classe, mais as últimas presenças */
  studentProgress(ctx: EbdContext, id: string) {
    return this.tx(ctx, async (trx, scope) => {
      await this.assertStudentVisible(trx, ctx, scope, id);
      const progress = await sql<{
        period_id: string; period_name: string; class_id: string; class_name: string; lessons_held: number; present: number;
        justified: number; absent: number; attendance_pct: string | null; absence_streak: number; last_present_on: string | null;
      }>`select period_id, period_name, class_id, class_name, lessons_held, present, justified, absent, attendance_pct::text,
                absence_streak, last_present_on::text
           from v2_ebd_student_progress(${id}::uuid, null)
          where ${inScope(scope, "class_id")}`.execute(trx);
      const timeline = await sql<{ lesson_id: string; lesson_date: string; title: string | null; class_name: string; status: string; note: string | null }>`
        select l.id as lesson_id, l.lesson_date::text, l.title, c.name as class_name, a.status, a.note
          from ebd_attendance a
          join ebd_lessons l on l.tenant_id = a.tenant_id and l.id = a.lesson_id and l.status = 'HELD'
          join ebd_classes c on c.tenant_id = l.tenant_id and c.id = l.class_id
         where a.tenant_id = ${ctx.tenantId}::uuid and a.student_id = ${id}::uuid and ${inScope(scope, "l.class_id")}
         order by l.lesson_date desc limit 40
      `.execute(trx);
      return {
        periods: progress.rows.map((row) => ({
          periodId: row.period_id, periodName: row.period_name, classId: row.class_id, className: row.class_name,
          lessonsHeld: row.lessons_held, present: row.present, justified: row.justified, absent: row.absent,
          attendancePct: row.attendance_pct === null ? null : Number(row.attendance_pct),
          absenceStreak: row.absence_streak, lastPresentOn: row.last_present_on,
        })),
        timeline: timeline.rows.map((row) => ({
          lessonId: row.lesson_id, date: row.lesson_date, title: row.title, className: row.class_name, status: row.status, note: row.note,
        })),
      };
    });
  }

  /** Nome e contato mínimo de membros, para vincular alunos e responsáveis */
  lookupMembers(ctx: EbdContext, q: string) {
    return this.tx(ctx, async (trx) => {
      const result = await sql<{ id: string; name: string; phone: string | null; birth_date: string | null; student_id: string | null }>`
        select m.id, m.name, m.phone, m.birth_date::text, s.id as student_id
          from members m
          left join ebd_students s on s.tenant_id = m.tenant_id and s.member_id = m.id
         where m.tenant_id = ${ctx.tenantId}::uuid and m.deleted_at is null and m.status = 'ACTIVE'
           and app_norm(m.name) like '%' || app_norm(${q}) || '%'
         order by app_norm(m.name) limit 20
      `.execute(trx);
      return result.rows.map((row) => ({ id: row.id, name: row.name, phone: row.phone, birthDate: row.birth_date, studentId: row.student_id }));
    });
  }

  // ================================================================ matrículas
  enroll(ctx: EbdContext, body: EnrollmentDto) {
    return this.tx(ctx, async (trx, scope) => {
      const period = await this.period(trx, ctx.tenantId, body.periodId);
      if (period.status === "CLOSED") throw new ConflictException({ code: "EBD_PERIOD_CLOSED", detail: "O período está encerrado." });
      const klass = await this.findClass(trx, ctx.tenantId, scope, body.classId);
      if (!klass.active) throw unprocessable("EBD_CLASS_INACTIVE", "A classe está inativa.");
      await this.assertStudentExists(trx, ctx.tenantId, body.studentId);
      const today = await this.today(trx, ctx.tenantId);
      // padrão: hoje, limitado às datas do período
      const enrolledOn = body.enrolledOn ?? [[today, period.starts_on].sort()[1], period.ends_on].sort()[0];
      await this.assertPlacement(trx, ctx, body.studentId, klass, enrolledOn);
      if (enrolledOn < period.starts_on || enrolledOn > period.ends_on) {
        throw unprocessable("EBD_ENROLLMENT_OUT_OF_PERIOD", "A data da matrícula precisa estar dentro do período.");
      }
      const id = randomUUID();
      await sql`
        insert into ebd_enrollments (id, tenant_id, period_id, class_id, student_id, enrolled_on)
        values (${id}::uuid, ${ctx.tenantId}::uuid, ${body.periodId}::uuid, ${body.classId}::uuid, ${body.studentId}::uuid, ${enrolledOn}::date)
      `.execute(trx);
      await this.audit.record(trx, { action: "EBD_ENROLLED", entity: "ebd_enrollment", entityId: id, after: { ...body, enrolledOn } });
      return { id, enrolledOn };
    });
  }

  /**
   * Regra de colocação: classe especial (ex.: novos convertidos) só pelo superintendente da EBD;
   * classe por idade só recebe o aluno cuja idade, na data, cabe na faixa da classe.
   */
  private async assertPlacement(trx: Trx, ctx: EbdContext, studentId: string, klass: ClassRow, on: string) {
    if (klass.kind === "SPECIAL") {
      this.assertSuperintendent(ctx, "Colocar alunos em classe especial é decisão do superintendente da EBD.");
      return;
    }
    if (klass.min_age === null && klass.max_age === null) return;
    const result = await sql<{ birth_date: string | null }>`
      select coalesce(s.birth_date, m.birth_date)::text as birth_date from ebd_students s
        left join members m on m.tenant_id = s.tenant_id and m.id = s.member_id
       where s.tenant_id = ${ctx.tenantId}::uuid and s.id = ${studentId}::uuid
    `.execute(trx);
    const age = ageOn(result.rows[0]?.birth_date, on);
    if (age === null) {
      throw unprocessable("EBD_AGE_UNKNOWN", "Informe a data de nascimento do aluno: a classe é definida pela idade.");
    }
    if ((klass.min_age !== null && age < klass.min_age) || (klass.max_age !== null && age > klass.max_age)) {
      throw unprocessable("EBD_AGE_OUT_OF_RANGE", `Com ${age} anos, o aluno não está na faixa da classe ${klass.name} (${ageRangeText(klass)}).`);
    }
  }

  private assertSuperintendent(ctx: EbdContext, detail: string) {
    if (!ctx.roles.includes("EBD_SUPERINTENDENT")) throw new ForbiddenException({ code: "EBD_SUPERINTENDENT_REQUIRED", detail });
  }

  private async assertStudentExists(trx: Trx, tenantId: string, studentId: string) {
    const result = await sql<{ status: string }>`
      select ${STUDENT_STATUS} as status from ebd_students s
        left join members m on m.tenant_id = s.tenant_id and m.id = s.member_id
       where s.tenant_id = ${tenantId}::uuid and s.id = ${studentId}::uuid
    `.execute(trx);
    if (!result.rows[0]) throw notFound("EBD_STUDENT_NOT_FOUND");
    if (result.rows[0].status !== "ACTIVE") throw unprocessable("EBD_STUDENT_INACTIVE", "O aluno está inativo.");
  }

  private async activeEnrollment(trx: Trx, ctx: EbdContext, scope: Scope, id: string) {
    const result = await sql<{ id: string; status: string; period_id: string; class_id: string; student_id: string; enrolled_on: string; period_status: string; ends_on: string }>`
      select e.id, e.status, e.period_id, e.class_id, e.student_id, e.enrolled_on::text, p.status as period_status, p.ends_on::text
        from ebd_enrollments e join ebd_periods p on p.tenant_id = e.tenant_id and p.id = e.period_id
       where e.tenant_id = ${ctx.tenantId}::uuid and e.id = ${id}::uuid and ${inScope(scope, "e.class_id")}
       for update of e
    `.execute(trx);
    const row = result.rows[0];
    if (!row) throw notFound("EBD_ENROLLMENT_NOT_FOUND");
    if (row.period_status === "CLOSED") throw new ConflictException({ code: "EBD_PERIOD_CLOSED", detail: "O período está encerrado." });
    if (row.status !== "ACTIVE") throw new ConflictException({ code: "EBD_ENROLLMENT_NOT_ACTIVE", detail: "A matrícula não está ativa." });
    return row;
  }

  transfer(ctx: EbdContext, id: string, body: TransferDto) {
    return this.tx(ctx, async (trx, scope) => {
      const current = await this.activeEnrollment(trx, ctx, scope, id);
      if (current.class_id === body.classId) throw unprocessable("EBD_SAME_CLASS", "Escolha outra classe.");
      const target = await this.findClass(trx, ctx.tenantId, scope, body.classId);
      if (!target.active) throw unprocessable("EBD_CLASS_INACTIVE", "A classe está inativa.");
      const source = await this.findClass(trx, ctx.tenantId, scope, current.class_id);
      if (source.kind === "SPECIAL") this.assertSuperintendent(ctx, "Sair de uma classe especial é decisão do superintendente da EBD.");
      await this.assertPlacement(trx, ctx, current.student_id, target, body.on);
      if (body.on < current.enrolled_on || body.on > current.ends_on) {
        throw unprocessable("EBD_ENROLLMENT_OUT_OF_PERIOD", "A data da transferência precisa estar entre a matrícula e o fim do período.");
      }
      await sql`
        update ebd_enrollments set status = 'TRANSFERRED', left_on = ${body.on}::date, updated_at = now()
         where tenant_id = ${ctx.tenantId}::uuid and id = ${id}::uuid
      `.execute(trx);
      const newId = randomUUID();
      await sql`
        insert into ebd_enrollments (id, tenant_id, period_id, class_id, student_id, enrolled_on)
        values (${newId}::uuid, ${ctx.tenantId}::uuid, ${current.period_id}::uuid, ${body.classId}::uuid, ${current.student_id}::uuid, ${body.on}::date)
      `.execute(trx);
      await this.audit.record(trx, {
        action: "EBD_TRANSFERRED", entity: "ebd_enrollment", entityId: newId,
        before: { enrollmentId: id, classId: current.class_id }, after: { enrollmentId: newId, classId: body.classId, on: body.on },
      });
      return { id: newId };
    });
  }

  withdraw(ctx: EbdContext, id: string, on: string, note: string | null = null) {
    return this.tx(ctx, async (trx, scope) => {
      const current = await this.activeEnrollment(trx, ctx, scope, id);
      if (on < current.enrolled_on) throw unprocessable("EBD_ENROLLMENT_OUT_OF_PERIOD", "A saída não pode ser anterior à matrícula.");
      await sql`
        update ebd_enrollments set status = 'WITHDRAWN', left_on = ${on}::date, left_note = ${note}, updated_at = now()
         where tenant_id = ${ctx.tenantId}::uuid and id = ${id}::uuid
      `.execute(trx);
      await this.audit.record(trx, { action: "EBD_WITHDRAWN", entity: "ebd_enrollment", entityId: id, before: { status: "ACTIVE" }, after: { status: "WITHDRAWN", on, note } });
      return { id };
    });
  }

  // ================================================================ aulas
  listLessons(ctx: EbdContext, query: LessonsQueryDto) {
    return this.tx(ctx, async (trx, scope) => {
      if (query.classId) await this.findClass(trx, ctx.tenantId, scope, query.classId);
      const periodId = query.periodId ?? (query.classId ? await this.currentPeriodId(trx, ctx.tenantId) : null);
      const result = await sql<LessonRow>`
        ${LESSON_SELECT}
         where l.tenant_id = ${ctx.tenantId}::uuid and ${inScope(scope, "l.class_id")}
           and (${query.classId ?? null}::uuid is null or l.class_id = ${query.classId ?? null}::uuid)
           and (${periodId}::uuid is null or l.period_id = ${periodId}::uuid)
           and (${query.from ?? null}::date is null or l.lesson_date >= ${query.from ?? null}::date)
           and (${query.to ?? null}::date is null or l.lesson_date <= ${query.to ?? null}::date)
         order by l.lesson_date desc, c.name
         limit 200
      `.execute(trx);
      return { periodId, data: result.rows.map(toLesson) };
    });
  }

  getLesson(ctx: EbdContext, id: string) {
    return this.tx(ctx, async (trx, scope) => this.lessonDetail(trx, ctx, scope, id));
  }

  private async findLesson(trx: Trx, ctx: EbdContext, scope: Scope, id: string, lock = false) {
    if (lock) {
      const locked = await sql`select id from ebd_lessons where tenant_id = ${ctx.tenantId}::uuid and id = ${id}::uuid for update`.execute(trx);
      if (!locked.rows[0]) throw notFound("EBD_LESSON_NOT_FOUND");
    }
    const result = await sql<LessonRow>`
      ${LESSON_SELECT}
       where l.tenant_id = ${ctx.tenantId}::uuid and l.id = ${id}::uuid and ${inScope(scope, "l.class_id")}
    `.execute(trx);
    if (!result.rows[0]) throw notFound("EBD_LESSON_NOT_FOUND");
    return toLesson(result.rows[0]);
  }

  /** Aula com a lista de chamada: matriculados na data da aula, marcação atual e as últimas presenças */
  private async lessonDetail(trx: Trx, ctx: EbdContext, scope: Scope, id: string) {
    const lesson = await this.findLesson(trx, ctx, scope, id);
    const roster = await sql<{ student_id: string; name: string; status: string | null; note: string | null; recent: string[] | null }>`
      select s.id as student_id, coalesce(s.name, m.name) as name, a.status, a.note,
             (select array_agg(x.status order by x.lesson_date desc) from (
                select pa.status, pl.lesson_date from ebd_attendance pa
                  join ebd_lessons pl on pl.tenant_id = pa.tenant_id and pl.id = pa.lesson_id and pl.status = 'HELD'
                 where pa.tenant_id = s.tenant_id and pa.student_id = s.id and pl.class_id = l.class_id
                   and pl.lesson_date < l.lesson_date
                 order by pl.lesson_date desc limit 3) x) as recent
        from ebd_lessons l
        join ebd_enrollments e on e.tenant_id = l.tenant_id and e.class_id = l.class_id and e.period_id = l.period_id
                              and e.enrolled_on <= l.lesson_date and (e.left_on is null or e.left_on >= l.lesson_date)
        join ebd_students s on s.tenant_id = e.tenant_id and s.id = e.student_id
        left join members m on m.tenant_id = s.tenant_id and m.id = s.member_id
        left join ebd_attendance a on a.lesson_id = l.id and a.student_id = s.id
       where l.tenant_id = ${ctx.tenantId}::uuid and l.id = ${id}::uuid
       order by app_norm(coalesce(s.name, m.name))
    `.execute(trx);
    return {
      ...lesson,
      roster: roster.rows.map((row) => ({ studentId: row.student_id, name: row.name, status: row.status, note: row.note, recent: row.recent ?? [] })),
    };
  }

  createLesson(ctx: EbdContext, body: LessonDto) {
    return this.tx(ctx, async (trx, scope) => {
      await this.findClass(trx, ctx.tenantId, scope, body.classId);
      await this.period(trx, ctx.tenantId, body.periodId);
      await this.assertTeacherMember(trx, ctx.tenantId, body.taughtByMemberId);
      const id = randomUUID();
      await sql`
        insert into ebd_lessons (id, tenant_id, period_id, class_id, lesson_date, number, title, theme, bible_text, content,
                                 taught_by_member_id, created_by)
        values (${id}::uuid, ${ctx.tenantId}::uuid, ${body.periodId}::uuid, ${body.classId}::uuid, ${body.lessonDate}::date,
                ${body.number ?? null}, ${body.title ?? null}, ${body.theme ?? null}, ${body.bibleText ?? null}, ${body.content ?? null},
                ${body.taughtByMemberId === undefined
                  // padrão: o membro vinculado a quem registra a aula, se houver
                  ? sql`(select member_id from tenant_memberships where tenant_id = ${ctx.tenantId}::uuid and id = ${ctx.membershipId}::uuid)`
                  : sql`${body.taughtByMemberId}::uuid`}, ${ctx.userId}::uuid)
      `.execute(trx);
      await this.audit.record(trx, {
        action: "EBD_LESSON_CREATED", entity: "ebd_lesson", entityId: id,
        after: { classId: body.classId, periodId: body.periodId, lessonDate: body.lessonDate, title: body.title ?? null },
      });
      return this.lessonDetail(trx, ctx, scope, id);
    });
  }

  private async assertTeacherMember(trx: Trx, tenantId: string, memberId: string | null | undefined) {
    if (!memberId) return;
    const result = await sql`select 1 from members where tenant_id = ${tenantId}::uuid and id = ${memberId}::uuid and deleted_at is null`.execute(trx);
    if (!result.rows[0]) throw unprocessable("INVALID_REFERENCE", "Professor não encontrado.");
  }

  updateLesson(ctx: EbdContext, id: string, body: UpdateLessonDto) {
    return this.tx(ctx, async (trx, scope) => {
      const before = await this.findLesson(trx, ctx, scope, id, true);
      if (before.version !== body.version) throw new ConflictException({ code: "STALE_VERSION" });
      await this.assertTeacherMember(trx, ctx.tenantId, body.taughtByMemberId);
      if (before.status !== "PLANNED" && body.lessonDate !== before.lessonDate) {
        throw unprocessable("EBD_LESSON_DATE_LOCKED", "A data só muda enquanto a aula está planejada.");
      }
      await sql`
        update ebd_lessons set lesson_date = ${body.lessonDate}::date, number = ${body.number ?? null}, title = ${body.title ?? null},
               theme = ${body.theme ?? null}, bible_text = ${body.bibleText ?? null}, content = ${body.content ?? null},
               taught_by_member_id = ${body.taughtByMemberId === undefined ? before.taughtBy?.memberId ?? null : body.taughtByMemberId}::uuid
         where tenant_id = ${ctx.tenantId}::uuid and id = ${id}::uuid
      `.execute(trx);
      await this.audit.record(trx, {
        action: "EBD_LESSON_UPDATED", entity: "ebd_lesson", entityId: id,
        before: { lessonDate: before.lessonDate, number: before.number, title: before.title, theme: before.theme, bibleText: before.bibleText },
        after: { lessonDate: body.lessonDate, number: body.number ?? null, title: body.title ?? null, theme: body.theme ?? null, bibleText: body.bibleText ?? null },
      });
      return this.lessonDetail(trx, ctx, scope, id);
    });
  }

  holdLesson(ctx: EbdContext, id: string) {
    return this.tx(ctx, async (trx, scope) => {
      const lesson = await this.findLesson(trx, ctx, scope, id, true);
      if (lesson.status !== "PLANNED") throw new ConflictException({ code: "EBD_LESSON_NOT_PLANNED", detail: "Só uma aula planejada pode ser marcada como realizada." });
      const future = await sql<{ future: boolean }>`
        select ${lesson.lessonDate}::date > v2_tenant_today(${ctx.tenantId}::uuid)
               and not coalesce((select allow_future_dates from tenant_settings where tenant_id = ${ctx.tenantId}::uuid), false) as future
      `.execute(trx);
      if (future.rows[0].future) throw unprocessable("EBD_FUTURE_ATTENDANCE", "A aula ainda não aconteceu.");
      await sql`update ebd_lessons set status = 'HELD' where tenant_id = ${ctx.tenantId}::uuid and id = ${id}::uuid`.execute(trx);
      await this.audit.record(trx, { action: "EBD_LESSON_HELD", entity: "ebd_lesson", entityId: id, before: { status: "PLANNED" }, after: { status: "HELD" } });
      return this.lessonDetail(trx, ctx, scope, id);
    });
  }

  cancelLesson(ctx: EbdContext, id: string, reason: string) {
    return this.tx(ctx, async (trx, scope) => {
      const lesson = await this.findLesson(trx, ctx, scope, id, true);
      if (lesson.status === "CANCELLED") throw new ConflictException({ code: "EBD_LESSON_CANCELLED", detail: "A aula já está cancelada." });
      await sql`
        update ebd_lessons set status = 'CANCELLED', cancel_reason = ${reason}, attendance_closed_at = null, attendance_closed_by = null
         where tenant_id = ${ctx.tenantId}::uuid and id = ${id}::uuid
      `.execute(trx);
      await this.audit.record(trx, { action: "EBD_LESSON_CANCELLED", entity: "ebd_lesson", entityId: id, reason, before: { status: lesson.status }, after: { status: "CANCELLED" } });
      return this.lessonDetail(trx, ctx, scope, id);
    });
  }

  /**
   * Grava a chamada em lote. Com finalize, quem não foi marcado entra como falta e a chamada fica finalizada. Correção depois de finalizada é auditada com antes/depois.
   */
  saveAttendance(ctx: EbdContext, id: string, body: AttendanceDto) {
    return this.tx(ctx, async (trx, scope) => {
      const lesson = await this.findLesson(trx, ctx, scope, id, true);
      if (lesson.periodClosed) throw new ConflictException({ code: "EBD_PERIOD_CLOSED", detail: "O período está encerrado; reabra para alterar a chamada." });
      if (lesson.status !== "HELD") throw unprocessable("EBD_LESSON_NOT_HELD", "Marque a aula como realizada antes de lançar a chamada.");
      const before = await sql<{ student_id: string; status: string; note: string | null }>`
        select student_id, status, note from ebd_attendance where tenant_id = ${ctx.tenantId}::uuid and lesson_id = ${id}::uuid
      `.execute(trx);
      const previous = new Map(before.rows.map((row) => [row.student_id, row]));
      if (body.items.length) {
        await sql`
          insert into ebd_attendance (tenant_id, lesson_id, student_id, status, note, recorded_by)
          select ${ctx.tenantId}::uuid, ${id}::uuid, i.student_id, i.status, i.note, ${ctx.userId}::uuid
            from jsonb_to_recordset(${JSON.stringify(body.items.map((item) => ({ student_id: item.studentId, status: item.status, note: item.note ?? null })))}::jsonb)
                 as i(student_id uuid, status text, note text)
          on conflict (lesson_id, student_id) do update
            set status = excluded.status, note = excluded.note, recorded_by = excluded.recorded_by, recorded_at = now()
        `.execute(trx);
      }
      let completed = 0;
      const closing = body.finalize === true && !lesson.attendanceClosed;
      if (closing) {
        const filled = await sql`
          insert into ebd_attendance (tenant_id, lesson_id, student_id, status, recorded_by)
          select l.tenant_id, l.id, e.student_id, 'ABSENT', ${ctx.userId}::uuid
            from ebd_lessons l
            join ebd_enrollments e on e.tenant_id = l.tenant_id and e.class_id = l.class_id and e.period_id = l.period_id
                                  and e.enrolled_on <= l.lesson_date and (e.left_on is null or e.left_on >= l.lesson_date)
           where l.tenant_id = ${ctx.tenantId}::uuid and l.id = ${id}::uuid
          on conflict (lesson_id, student_id) do nothing
        `.execute(trx);
        completed = Number(filled.numAffectedRows ?? 0);
      }
      await sql`
        update ebd_lessons set visitors_count = ${body.visitorsCount ?? lesson.visitorsCount}
          ${closing ? sql`, attendance_closed_at = now(), attendance_closed_by = ${ctx.userId}::uuid` : sql``}
         where tenant_id = ${ctx.tenantId}::uuid and id = ${id}::uuid
      `.execute(trx);
      const changed = body.items.filter((item) => {
        const old = previous.get(item.studentId);
        return !old || old.status !== item.status || (old.note ?? null) !== (item.note ?? null);
      });
      if (lesson.attendanceClosed && changed.length) {
        await this.audit.record(trx, {
          action: "EBD_ATTENDANCE_CORRECTED", entity: "ebd_lesson", entityId: id,
          before: { items: changed.map((item) => ({ studentId: item.studentId, status: previous.get(item.studentId)?.status ?? null })) },
          after: { items: changed.map((item) => ({ studentId: item.studentId, status: item.status })) },
        });
      } else if (changed.length || completed) {
        await this.audit.record(trx, {
          action: "EBD_ATTENDANCE_RECORDED", entity: "ebd_lesson", entityId: id,
          after: { marked: changed.length, completedAsAbsent: completed, visitorsCount: body.visitorsCount ?? lesson.visitorsCount },
        });
      }
      if (closing) await this.audit.record(trx, { action: "EBD_ATTENDANCE_CLOSED", entity: "ebd_lesson", entityId: id, after: { lessonDate: lesson.lessonDate } });
      return this.lessonDetail(trx, ctx, scope, id);
    });
  }

  // ================================================================ alertas
  absenceAlerts(ctx: EbdContext, requested: number | undefined, classId?: string) {
    return this.tx(ctx, async (trx, scope) => {
      if (classId) await this.findClass(trx, ctx.tenantId, scope, classId);
      const min = requested ?? (await this.settings(trx, ctx.tenantId)).absenceAlertMin;
      const result = await sql<{
        student_id: string; student_name: string; class_id: string; class_name: string; absence_streak: number;
        last_present_on: string | null; guardian_name: string | null; guardian_phone: string | null; phone: string | null;
      }>`select student_id, student_name, class_id, class_name, absence_streak, last_present_on::text, guardian_name, guardian_phone, phone
           from v2_ebd_absence_alerts(${min}::int, ${classId ?? null}::uuid)
          where ${inScope(scope, "class_id")}`.execute(trx);
      return result.rows.map((row) => ({
        studentId: row.student_id, name: row.student_name, classId: row.class_id, className: row.class_name,
        absenceStreak: row.absence_streak, lastPresentOn: row.last_present_on, phone: row.phone,
        guardianName: row.guardian_name, guardianPhone: row.guardian_phone,
      }));
    });
  }

  // ================================================================ ajustes da igreja
  private async settings(trx: Trx, tenantId: string) {
    const result = await sql<{ ebd_absence_alert_min: number }>`
      select ebd_absence_alert_min from tenant_settings where tenant_id = ${tenantId}::uuid
    `.execute(trx);
    return { absenceAlertMin: Number(result.rows[0]?.ebd_absence_alert_min ?? 3) };
  }

  getSettings(ctx: EbdContext) {
    return this.tx(ctx, (trx) => this.settings(trx, ctx.tenantId));
  }

  /** Limiar de faltas seguidas do alerta (1 a 20), por igreja */
  updateSettings(ctx: EbdContext, body: EbdSettingsDto) {
    return this.tx(ctx, async (trx) => {
      const before = await this.settings(trx, ctx.tenantId);
      await sql`
        update tenant_settings set ebd_absence_alert_min = ${body.absenceAlertMin} where tenant_id = ${ctx.tenantId}::uuid
      `.execute(trx);
      await this.audit.record(trx, { action: "EBD_SETTINGS_UPDATED", entity: "tenant_settings", entityId: ctx.tenantId, before, after: body });
      return this.settings(trx, ctx.tenantId);
    });
  }

  // ================================================================ anotações
  /**
   * Anotações são sensíveis: o autor, os professores da classe da anotação e quem tem ebd:notes-read-all.
   * Ler anotação de classe que não é sua (superintendente/presidente) grava EBD_NOTE_READ.
   */
  listNotes(ctx: EbdContext, studentId: string) {
    this.assertNotesAccess(ctx);
    return this.tx(ctx, async (trx, scope) => {
      await this.assertStudentVisible(trx, ctx, scope, studentId);
      const own = await this.ownClasses(trx, ctx);
      const readAll = ctx.permissions.includes("ebd:notes-read-all");
      const result = await sql<{
        id: string; kind: string; note: string; noted_on: string; class_id: string | null; class_name: string | null;
        author_membership_id: string; author_name: string; created_at: string; updated_at: string; version: number;
      }>`
        select n.id, n.kind, n.note, n.noted_on::text, n.class_id, c.name as class_name, n.author_membership_id,
               ${MEMBERSHIP_NAME} as author_name, n.created_at::text, n.updated_at::text, n.version
          from ebd_student_notes n
          left join ebd_classes c on c.tenant_id = n.tenant_id and c.id = n.class_id
          join tenant_memberships tm on tm.tenant_id = n.tenant_id and tm.id = n.author_membership_id
          left join user_profiles up on up.user_id = tm.user_id
          left join members mm on mm.tenant_id = tm.tenant_id and mm.id = tm.member_id
         where n.tenant_id = ${ctx.tenantId}::uuid and n.student_id = ${studentId}::uuid and n.removed_at is null
           and (${readAll}::boolean or n.author_membership_id = ${ctx.membershipId}::uuid or n.class_id = any(${uuids(own)}))
         order by n.noted_on desc, n.created_at desc
      `.execute(trx);
      const foreign = result.rows.filter((row) => row.author_membership_id !== ctx.membershipId && !(row.class_id && own.includes(row.class_id)));
      if (readAll && foreign.length) {
        await this.audit.record(trx, { action: "EBD_NOTE_READ", entity: "ebd_student", entityId: studentId, after: { notes: foreign.length } });
      }
      return result.rows.map((row) => ({
        id: row.id, kind: row.kind, note: row.note, notedOn: row.noted_on,
        class: row.class_id ? { id: row.class_id, name: row.class_name } : null,
        author: { membershipId: row.author_membership_id, name: row.author_name },
        mine: row.author_membership_id === ctx.membershipId, createdAt: row.created_at, updatedAt: row.updated_at, version: row.version,
      }));
    });
  }

  private assertNotesAccess(ctx: EbdContext) {
    if (!ctx.permissions.includes("ebd:notes") && !ctx.permissions.includes("ebd:notes-read-all")) {
      throw new ForbiddenException({ code: "FORBIDDEN" });
    }
  }

  createNote(ctx: EbdContext, studentId: string, body: NoteDto) {
    return this.tx(ctx, async (trx, scope) => {
      await this.assertStudentVisible(trx, ctx, scope, studentId);
      let classId = body.classId ?? null;
      if (classId) {
        await this.findClass(trx, ctx.tenantId, scope, classId);
      } else {
        // sem classe informada: a classe atual do aluno (dentro do alcance de quem escreve)
        const current = await sql<{ class_id: string; period_id: string }>`
          select e.class_id, e.period_id from ebd_enrollments e join ebd_periods p on p.tenant_id = e.tenant_id and p.id = e.period_id
           where e.tenant_id = ${ctx.tenantId}::uuid and e.student_id = ${studentId}::uuid and e.status = 'ACTIVE'
             and ${inScope(scope, "e.class_id")}
           order by p.starts_on desc limit 1
        `.execute(trx);
        classId = current.rows[0]?.class_id ?? null;
        if (!classId && scope !== null) throw unprocessable("EBD_STUDENT_NOT_ENROLLED", "O aluno não está matriculado na sua classe.");
      }
      const period = classId ? await sql<{ period_id: string }>`
        select period_id from ebd_enrollments where tenant_id = ${ctx.tenantId}::uuid and student_id = ${studentId}::uuid
           and class_id = ${classId}::uuid order by (status = 'ACTIVE') desc, enrolled_on desc limit 1
      `.execute(trx) : null;
      const id = randomUUID();
      await sql`
        insert into ebd_student_notes (id, tenant_id, student_id, class_id, period_id, kind, note, noted_on, author_membership_id, author_user_id)
        values (${id}::uuid, ${ctx.tenantId}::uuid, ${studentId}::uuid, ${classId}::uuid, ${period?.rows[0]?.period_id ?? null}::uuid,
                ${body.kind}, ${body.note}, coalesce(${body.notedOn ?? null}::date, v2_tenant_today(${ctx.tenantId}::uuid)),
                ${ctx.membershipId}::uuid, ${ctx.userId}::uuid)
      `.execute(trx);
      // o texto da anotação não vai para o log (é sensível); só o tipo e o vínculo
      await this.audit.record(trx, { action: "EBD_NOTE_CREATED", entity: "ebd_student_note", entityId: id, after: { studentId, classId, kind: body.kind } });
      return { id };
    });
  }

  private async findNote(trx: Trx, ctx: EbdContext, id: string) {
    const result = await sql<{ id: string; author_membership_id: string; version: number; kind: string; student_id: string }>`
      select id, author_membership_id, version, kind, student_id from ebd_student_notes
       where tenant_id = ${ctx.tenantId}::uuid and id = ${id}::uuid and removed_at is null for update
    `.execute(trx);
    if (!result.rows[0]) throw notFound("EBD_NOTE_NOT_FOUND");
    return result.rows[0];
  }

  updateNote(ctx: EbdContext, id: string, body: UpdateNoteDto) {
    return this.tx(ctx, async (trx) => {
      const note = await this.findNote(trx, ctx, id);
      if (note.author_membership_id !== ctx.membershipId) throw notFound("EBD_NOTE_NOT_FOUND");
      if (note.version !== body.version) throw new ConflictException({ code: "STALE_VERSION" });
      await sql`update ebd_student_notes set kind = ${body.kind}, note = ${body.note} where tenant_id = ${ctx.tenantId}::uuid and id = ${id}::uuid`.execute(trx);
      await this.audit.record(trx, { action: "EBD_NOTE_UPDATED", entity: "ebd_student_note", entityId: id, before: { kind: note.kind }, after: { kind: body.kind } });
      return { id };
    });
  }

  /** Remoção lógica: pelo autor, ou por quem gerencia a EBD e lê todas as anotações */
  removeNote(ctx: EbdContext, id: string, version: number) {
    return this.tx(ctx, async (trx) => {
      const note = await this.findNote(trx, ctx, id);
      const manager = ctx.permissions.includes("ebd:notes-read-all") && ctx.permissions.includes("ebd:notes");
      if (note.author_membership_id !== ctx.membershipId && !manager) throw notFound("EBD_NOTE_NOT_FOUND");
      if (note.version !== version) throw new ConflictException({ code: "STALE_VERSION" });
      await sql`update ebd_student_notes set removed_at = now() where tenant_id = ${ctx.tenantId}::uuid and id = ${id}::uuid`.execute(trx);
      await this.audit.record(trx, { action: "EBD_NOTE_REMOVED", entity: "ebd_student_note", entityId: id, before: { studentId: note.student_id, kind: note.kind } });
    });
  }
}
