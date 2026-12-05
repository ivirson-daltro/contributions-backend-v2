import { createZodDto } from "nestjs-zod";
import { z } from "zod";

const uuid = z.string().uuid();
const date = z.string().date();
const positive = z.string().regex(/^[1-9]\d*$/);
/** Texto opcional: vazio vira null */
const optionalText = (max: number) => z.string().trim().max(max).nullable().optional()
  .transform((value) => (value ? value : null));
const reason = z.string().trim().min(5).max(500);

// ---------------------------------------------------------------- períodos
const periodFields = z.object({
  name: z.string().trim().min(1).max(80),
  startsOn: date,
  endsOn: date,
  notes: optionalText(1000),
}).strict();
const periodDates = (value: { startsOn: string; endsOn: string }) => value.startsOn <= value.endsOn;
const periodDatesMessage = { message: "A data final deve ser igual ou posterior à inicial.", path: ["endsOn"] };

export const periodSchema = periodFields.refine(periodDates, periodDatesMessage);
export class PeriodDto extends createZodDto(periodSchema) {}

export const reasonSchema = z.object({ reason }).strict();
export class ReasonDto extends createZodDto(reasonSchema) {}

export const optionalReasonSchema = z.object({ reason: optionalText(500) }).strict();
export class OptionalReasonDto extends createZodDto(optionalReasonSchema) {}

// ---------------------------------------------------------------- classes
export const classSchema = z.object({
  name: z.string().trim().min(1).max(80),
  /** AGE = por faixa etária; SPECIAL = classe especial (ex.: novos convertidos), movimentada só pelo superintendente */
  kind: z.enum(["AGE", "SPECIAL"]).default("AGE"),
  description: optionalText(500),
  minAge: z.number().int().min(0).max(120).nullable().optional(),
  maxAge: z.number().int().min(0).max(120).nullable().optional(),
  room: optionalText(80),
  active: z.boolean().optional(),
}).strict().refine((value) => value.minAge == null || value.maxAge == null || value.maxAge >= value.minAge, {
  message: "A idade máxima deve ser igual ou maior que a mínima.", path: ["maxAge"],
});
export class ClassDto extends createZodDto(classSchema) {}

export const teachersSchema = z.object({
  /** Professor é membro da igreja; não precisa ter acesso ao sistema */
  teachers: z.array(z.object({ memberId: uuid, role: z.enum(["TEACHER", "ASSISTANT"]) }).strict()).max(20)
    .refine((items) => new Set(items.map((item) => item.memberId)).size === items.length, "Professor repetido."),
}).strict();
export class TeachersDto extends createZodDto(teachersSchema) {}

export const periodQuerySchema = z.object({ periodId: uuid.optional() }).strict();
export class PeriodQueryDto extends createZodDto(periodQuerySchema) {}

// ---------------------------------------------------------------- alunos
/** Todo membro já é aluno; o cadastro da EBD é só de visitantes e crianças (menores de 12 anos) */
export const STUDENT_KINDS = ["MEMBER", "VISITOR", "CHILD"] as const;
const studentFields = {
  name: optionalText(120),
  birthDate: date.nullable().optional(),
  phone: optionalText(30),
  guardianName: optionalText(120),
  guardianPhone: optionalText(30),
  guardianMemberId: uuid.nullable().optional(),
  /** Responsável consentiu com o tratamento dos dados do menor (LGPD art. 14) */
  guardianConsent: z.boolean().optional(),
  status: z.enum(["ACTIVE", "INACTIVE"]).optional(),
  notes: optionalText(1000),
};
export const studentSchema = z.object({ kind: z.enum(["VISITOR", "CHILD"]), ...studentFields }).strict()
  .refine((value) => value.name, { message: "Informe o nome.", path: ["name"] });
export class StudentDto extends createZodDto(studentSchema) {}

/** Alterar aluno: visitante/criança muda os dados; aluno membro só muda situação e observações */
export const updateStudentSchema = z.object({ kind: z.enum(["VISITOR", "CHILD"]).optional(), ...studentFields }).strict();
export class UpdateStudentDto extends createZodDto(updateStudentSchema) {}

/** Dados básicos do membro que a EBD pode manter; os demais campos do cadastro seguem com a secretaria */
export const studentMemberSchema = z.object({
  name: z.string().trim().min(1).max(120),
  birthDate: date.nullable(),
  gender: optionalText(40),
  phone: optionalText(40),
  email: z.preprocess((value) => (typeof value === "string" && !value.trim() ? null : value),
    z.string().trim().email().max(254).nullable()),
}).strict();
export class StudentMemberDto extends createZodDto(studentMemberSchema) {}

export const studentsQuerySchema = z.object({
  q: z.string().trim().max(120).optional(),
  classId: uuid.optional(),
  periodId: uuid.optional(),
  status: z.enum(["ACTIVE", "INACTIVE"]).optional(),
  kind: z.enum(STUDENT_KINDS).optional(),
  page: positive.optional(),
  pageSize: positive.optional(),
}).strict();
export class StudentsQueryDto extends createZodDto(studentsQuerySchema) {}

export const lookupQuerySchema = z.object({ q: z.string().trim().min(2).max(120) }).strict();
export class LookupQueryDto extends createZodDto(lookupQuerySchema) {}

// ---------------------------------------------------------------- matrículas
export const enrollmentSchema = z.object({
  studentId: uuid,
  classId: uuid,
  periodId: uuid,
  enrolledOn: date.optional(),
}).strict();
export class EnrollmentDto extends createZodDto(enrollmentSchema) {}

export const transferSchema = z.object({ classId: uuid, on: date }).strict();
export class TransferDto extends createZodDto(transferSchema) {}

export const withdrawSchema = z.object({
  on: date,
  note: z.string().trim().max(500).optional().transform((value) => value || undefined),
}).strict();
export class WithdrawDto extends createZodDto(withdrawSchema) {}

// ---------------------------------------------------------------- aulas e chamada
const lessonContent = {
  lessonDate: date,
  number: z.number().int().positive().max(999).nullable().optional(),
  title: optionalText(200),
  theme: optionalText(200),
  bibleText: optionalText(200),
  content: optionalText(10_000),
  /** Membro que ensinou (não precisa ter acesso ao sistema) */
  taughtByMemberId: uuid.nullable().optional(),
};

export const lessonSchema = z.object({ classId: uuid, periodId: uuid, ...lessonContent }).strict();
export class LessonDto extends createZodDto(lessonSchema) {}

export const updateLessonSchema = z.object({ ...lessonContent, version: z.number().int().positive() }).strict();
export class UpdateLessonDto extends createZodDto(updateLessonSchema) {}

export const lessonsQuerySchema = z.object({
  classId: uuid.optional(),
  periodId: uuid.optional(),
  from: date.optional(),
  to: date.optional(),
}).strict();
export class LessonsQueryDto extends createZodDto(lessonsQuerySchema) {}

export const attendanceSchema = z.object({
  items: z.array(z.object({
    studentId: uuid,
    status: z.enum(["PRESENT", "ABSENT", "JUSTIFIED"]),
    note: optionalText(300),
  }).strict()).max(300)
    .refine((items) => new Set(items.map((item) => item.studentId)).size === items.length, "Aluno repetido."),
  visitorsCount: z.number().int().min(0).max(999).optional(),
  /** Finaliza a chamada: quem não foi marcado entra como falta (ABSENT) */
  finalize: z.boolean().optional(),
}).strict();
export class AttendanceDto extends createZodDto(attendanceSchema) {}

export const ebdSettingsSchema = z.object({ absenceAlertMin: z.number().int().min(1).max(20) }).strict();
export class EbdSettingsDto extends createZodDto(ebdSettingsSchema) {}

export const alertsQuerySchema = z.object({
  min: z.string().regex(/^\d{1,2}$/).optional(),
  classId: uuid.optional(),
}).strict();
export class AlertsQueryDto extends createZodDto(alertsQuerySchema) {}

// ---------------------------------------------------------------- anotações
export const NOTE_KINDS = ["GENERAL", "PASTORAL", "PEDAGOGICAL", "FOLLOW_UP", "MILESTONE"] as const;

export const noteSchema = z.object({
  kind: z.enum(NOTE_KINDS),
  note: z.string().trim().min(1).max(4000),
  notedOn: date.optional(),
  classId: uuid.nullable().optional(),
}).strict();
export class NoteDto extends createZodDto(noteSchema) {}

export const updateNoteSchema = z.object({
  kind: z.enum(NOTE_KINDS),
  note: z.string().trim().min(1).max(4000),
  version: z.number().int().positive(),
}).strict();
export class UpdateNoteDto extends createZodDto(updateNoteSchema) {}

export const versionQuerySchema = z.object({ version: positive }).strict();
export class VersionQueryDto extends createZodDto(versionQuerySchema) {}
