import { createZodDto } from "nestjs-zod";
import { z } from "zod";

const uuid = z.guid();
const date = z.string().date().refine((value) => value >= "2000-01-01" && value <= "2200-12-31", "Data fora do período permitido.");
const money = z.string().regex(/^\d{1,12}(\.\d{1,2})?$/).refine((value) => /[1-9]/.test(value), "O valor deve ser positivo.");
const attachments = z.array(uuid).max(20).refine((ids) => new Set(ids).size === ids.length, "Anexos duplicados.");
const fields = {
  description: z.string().trim().min(1).max(500),
  categoryId: uuid,
  amount: money.nullable().optional(),
  type: z.enum(["MONTHLY", "ONCE"]),
  dueDay: z.number().int().min(1).max(31).nullable().optional(),
  dueDate: date.nullable().optional(),
  startDate: date,
  endDate: date.nullable().optional(),
  notes: z.string().trim().max(2000).nullable().optional(),
  attachmentIds: attachments.optional(),
};
export const payableSchema = z.object(fields).strict().superRefine((value, ctx) => {
  if (value.type === "MONTHLY" && (!value.dueDay || value.dueDate)) ctx.addIssue({ code: "custom", message: "Conta mensal exige dia de vencimento, sem data avulsa." });
  if (value.type === "ONCE" && (!value.dueDate || value.dueDay || value.endDate)) ctx.addIssue({ code: "custom", message: "Conta avulsa exige data de vencimento, sem recorrência." });
  if (value.endDate && value.endDate < value.startDate) ctx.addIssue({ code: "custom", message: "Fim anterior ao início." });
  if (value.dueDate && value.dueDate < value.startDate) ctx.addIssue({ code: "custom", message: "Vencimento anterior ao início." });
});
export const updatePayableSchema = z.object({ ...fields, version: z.number().int().positive() }).strict().superRefine((value, ctx) => {
  const parsed = payableSchema.safeParse(Object.fromEntries(Object.entries(value).filter(([key]) => key !== "version")));
  if (!parsed.success) for (const issue of parsed.error.issues) ctx.addIssue({ code: "custom", path: issue.path, message: issue.message });
});
export const payableQuerySchema = z.object({
  q: z.string().trim().max(120).optional(), active: z.enum(["true", "false", "all"]).optional(),
  page: z.string().regex(/^[1-9]\d*$/).optional(), pageSize: z.string().regex(/^[1-9]\d*$/).optional(),
}).strict();
export const occurrenceQuerySchema = z.object({
  from: date.optional(), to: date.optional(), payableId: uuid.optional(),
  status: z.enum(["OPEN", "PAID", "CANCELED", "ALL"]).optional(),
  page: z.string().regex(/^[1-9]\d*$/).optional(), pageSize: z.string().regex(/^[1-9]\d*$/).optional(),
}).strict().refine((v) => !v.from || !v.to || v.from <= v.to, "Período inválido.");
export const paymentQuerySchema = z.object({
  from: date.optional(), to: date.optional(), payableId: uuid.optional(), occurrenceId: uuid.optional(),
  status: z.enum(["ACTIVE", "REVERSED", "ALL"]).optional(),
  page: z.string().regex(/^[1-9]\d*$/).optional(), pageSize: z.string().regex(/^[1-9]\d*$/).optional(),
}).strict().refine((v) => !v.from || !v.to || v.from <= v.to, "Período inválido.");
export const stateSchema = z.object({ version: z.number().int().positive() }).strict();
export const reasonSchema = z.object({ reason: z.string().trim().min(5).max(2000) }).strict();
export const paymentSchema = z.object({
  paidAt: date, amount: money, categoryId: uuid, paymentMethodId: uuid, notes: z.string().trim().max(2000).nullable().optional(),
  attachmentIds: attachments.optional(),
}).strict();
export const previewSchema = z.object({
  dueDay: z.number().int().min(1).max(31), startDate: date, endDate: date.nullable().optional(),
}).strict().refine((value) => !value.endDate || value.endDate >= value.startDate, "Fim anterior ao início.");

export class CreatePayableDto extends createZodDto(payableSchema) {}
export class UpdatePayableDto extends createZodDto(updatePayableSchema) {}
export class PayableQueryDto extends createZodDto(payableQuerySchema) {}
export class OccurrenceQueryDto extends createZodDto(occurrenceQuerySchema) {}
export class PaymentQueryDto extends createZodDto(paymentQuerySchema) {}
export class PayableStateDto extends createZodDto(stateSchema) {}
export class PayableReasonDto extends createZodDto(reasonSchema) {}
export class CreatePaymentDto extends createZodDto(paymentSchema) {}
export class PayablePreviewDto extends createZodDto(previewSchema) {}
