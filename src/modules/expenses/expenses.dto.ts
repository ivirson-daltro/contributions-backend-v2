import { createZodDto } from "nestjs-zod";
import { z } from "zod";

const uuid = z.string().uuid();
const date = z.string().date();
const amount = z.string().regex(/^\d{1,12}(\.\d{1,2})?$/);
const attachmentIds = z.array(uuid).max(20).refine(
  (ids) => new Set(ids).size === ids.length,
  "Anexos duplicados não são permitidos.",
);

export const expenseQuerySchema = z.object({
  q: z.string().trim().max(120).optional(),
  categoryId: uuid.optional(),
  origin: z.enum(["MANUAL", "PAYABLE"]).optional(),
  from: date.optional(),
  to: date.optional(),
  status: z.enum(["ACTIVE", "VOIDED", "ALL"]).optional(),
  page: z.string().regex(/^[1-9]\d*$/).optional(),
  pageSize: z.string().regex(/^[1-9]\d*$/).optional(),
  sort: z.enum(["date", "amount", "description", "category"]).optional(),
  order: z.enum(["asc", "desc"]).optional(),
}).strict().refine((value) => !value.from || !value.to || value.from <= value.to, {
  message: "A data inicial deve ser anterior ou igual à data final.",
});

export const createExpenseSchema = z.object({
  description: z.string().trim().min(1).max(500),
  amount,
  occurredOn: date,
  categoryId: uuid,
  paymentMethodId: uuid,
  notes: z.string().trim().max(2000).nullable().optional(),
  attachmentIds: attachmentIds.optional(),
}).strict();

export const updateExpenseSchema = z.object({
  description: z.string().trim().min(1).max(500).optional(),
  amount: amount.optional(),
  occurredOn: date.optional(),
  categoryId: uuid.optional(),
  paymentMethodId: uuid.optional(),
  notes: z.string().trim().max(2000).nullable().optional(),
  attachmentIds: attachmentIds.optional(),
  version: z.number().int().positive(),
}).strict().refine((value) => Object.keys(value).length > 1, {
  message: "Pelo menos um campo deve ser atualizado além da versão.",
});

export const voidExpenseSchema = z.object({
  reason: z.string().trim().min(5).max(2000),
  version: z.number().int().positive(),
}).strict();

export const monthlyExpenseReportQuerySchema = z.object({
  year: z.coerce.number().int().min(2000).max(2200),
  month: z.coerce.number().int().min(1).max(12),
}).strict();

export class ExpenseQueryDto extends createZodDto(expenseQuerySchema) {}
export class CreateExpenseDto extends createZodDto(createExpenseSchema) {}
export class UpdateExpenseDto extends createZodDto(updateExpenseSchema) {}
export class VoidExpenseDto extends createZodDto(voidExpenseSchema) {}
export class MonthlyExpenseReportQueryDto extends createZodDto(monthlyExpenseReportQuerySchema) {}
