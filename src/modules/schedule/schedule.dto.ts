import { createZodDto } from "nestjs-zod";
import { z } from "zod";

/** Texto opcional: espaços nas pontas saem; vazio vira null */
const optionalText = (max: number) => z.preprocess(
  (value) => (typeof value === "string" ? value.trim() || null : value),
  z.string().max(max).nullable().optional(),
);
const time = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "Use o horário no formato 00:00.");
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use a data no formato AAAA-MM-DD.");

/** Cultos regulares (parâmetro da igreja); a ordem da lista é a ordem de exibição */
export const regularServicesSchema = z.object({
  services: z.array(z.object({
    id: z.string().uuid().optional(),
    name: z.string().trim().min(1).max(80),
    weekday: z.number().int().min(0).max(6),
    startsAt: time,
    active: z.boolean().default(true),
    /** Sem mensagem, a escala do culto tem só destaque e dirigente */
    hasMessage: z.boolean().default(true),
    /** Fora da escala, o culto não gera datas na escala nem tabela no PDF; continua na relação de cultos regulares */
    inSchedule: z.boolean().default(true),
  }).strict()).max(30),
}).strict();
export class RegularServicesDto extends createZodDto(regularServicesSchema) {}

/** Escala do mês: substitui o mês inteiro (versão otimista do mês; 0 quando ainda não existe) */
export const scheduleMonthSchema = z.object({
  version: z.number().int().min(0),
  notes: optionalText(1000),
  services: z.array(z.object({
    date,
    regularServiceId: z.string().uuid(),
    tag: optionalText(40),
    leader: optionalText(120),
    speaker: optionalText(120),
  }).strict()).max(250),
  /** Atividades: data, horário opcional, descrição e responsável (ministério) opcional */
  events: z.array(z.object({
    date,
    startsAt: time.nullable().optional(),
    title: z.string().trim().min(1).max(120),
    ministryId: z.string().uuid().nullable().optional(),
  }).strict()).max(200),
  /** Lembretes: descrição e responsável (ministério) opcional, sem data */
  reminders: z.array(z.object({
    title: z.string().trim().min(1).max(120),
    ministryId: z.string().uuid().nullable().optional(),
  }).strict()).max(100).default([]),
}).strict();
export class ScheduleMonthDto extends createZodDto(scheduleMonthSchema) {}
