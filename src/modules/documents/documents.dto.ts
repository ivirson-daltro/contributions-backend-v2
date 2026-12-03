import { createZodDto } from "nestjs-zod";
import { z } from "zod";

export const DOCUMENT_MIME_TYPES = ["application/pdf", "image/png", "image/jpeg", "image/heic", "image/webp"] as const;
export const DOCUMENT_MAX_BYTES = 50 * 1024 * 1024;
export const DOCUMENT_MAX_PAGES = 200;

const page = z.number().int().min(1).max(DOCUMENT_MAX_PAGES);
const positive = z.string().regex(/^[1-9]\d*$/);
const meetingType = z.enum(["ORDINARY", "EXTRAORDINARY", "OTHER"]);

export const documentUploadSchema = z.object({
  fileName: z.string().trim().min(1).max(200),
  mimeType: z.enum(DOCUMENT_MIME_TYPES),
  sizeBytes: z.number().int().positive().max(DOCUMENT_MAX_BYTES),
}).strict();
export class DocumentUploadDto extends createZodDto(documentUploadSchema) {}

export const documentFilesQuerySchema = z.object({
  page: positive.optional(),
  pageSize: positive.optional(),
}).strict();
export class DocumentFilesQueryDto extends createZodDto(documentFilesQuerySchema) {}

export const minutesQuerySchema = z.object({
  year: z.string().regex(/^\d{4}$/).optional(),
  type: meetingType.optional(),
  q: z.string().trim().max(120).optional(),
  page: positive.optional(),
  pageSize: positive.optional(),
}).strict();
export class MinutesQueryDto extends createZodDto(minutesQuerySchema) {}

export const minutesSearchSchema = z.object({
  q: z.string().trim().min(2).max(200),
  from: z.string().date().optional(),
  to: z.string().date().optional(),
  page: positive.optional(),
  pageSize: positive.optional(),
}).strict().refine((value) => !value.from || !value.to || value.from <= value.to, {
  message: "A data inicial deve ser anterior ou igual à data final.",
});
export class MinutesSearchDto extends createZodDto(minutesSearchSchema) {}

const nullableText = (max: number) => z.string().trim().max(max).nullable().optional()
  .transform((value) => (value ? value : null));

const minuteFields = {
  title: z.string().trim().max(200),
  meetingDate: z.string().date().nullable().optional(),
  meetingType: meetingType.nullable().optional(),
  minuteNumber: nullableText(40),
  pageFrom: page.nullable().optional(),
  pageTo: page.nullable().optional(),
  summary: nullableText(4000),
  topics: z.array(z.string().trim().min(1).max(60)).max(20).optional()
    .transform((topics) => [...new Set(topics ?? [])]),
  text: z.array(z.object({ page: page.nullable(), content: z.string().max(60_000) }).strict()).max(DOCUMENT_MAX_PAGES).optional(),
  /** Origem do texto: digitado ou lido da camada de texto do PDF (e revisado). Na edição, omitido mantém o atual. */
  textSource: z.enum(["MANUAL", "PDF_TEXT"]).optional(),
};

const pagesInOrder = (value: { pageFrom?: number | null; pageTo?: number | null }) =>
  !value.pageFrom || !value.pageTo || value.pageFrom <= value.pageTo;
const pagesMessage = { message: "A página inicial deve ser anterior ou igual à final.", path: ["pageTo"] };

export const createMinuteSchema = z.object({ ...minuteFields, confirm: z.boolean().optional() })
  .strict().refine(pagesInOrder, pagesMessage);
export class CreateMinuteDto extends createZodDto(createMinuteSchema) {}

export const updateMinuteSchema = z.object({ ...minuteFields, version: z.number().int().positive(), confirm: z.boolean().optional() })
  .strict().refine(pagesInOrder, pagesMessage);
export class UpdateMinuteDto extends createZodDto(updateMinuteSchema) {}

export const minuteVersionSchema = z.object({ version: z.number().int().positive() }).strict();
export class MinuteVersionDto extends createZodDto(minuteVersionSchema) {}

export const minuteVersionQuerySchema = z.object({ version: positive }).strict();
export class MinuteVersionQueryDto extends createZodDto(minuteVersionQuerySchema) {}

/** Máximo de páginas lidas do PDF por pedido (o editor cria um bloco por página) */
export const PDF_TEXT_MAX_PAGES = 60;

export const documentTextQuerySchema = z.object({
  from: positive,
  to: positive.optional(),
}).strict().refine((value) => Number(value.from) <= Number(value.to ?? value.from), {
  message: "A página inicial deve ser anterior ou igual à final.",
}).refine((value) => Number(value.to ?? value.from) - Number(value.from) < PDF_TEXT_MAX_PAGES, {
  message: `Leia no máximo ${PDF_TEXT_MAX_PAGES} páginas por vez.`,
});
export class DocumentTextQueryDto extends createZodDto(documentTextQuerySchema) {}
