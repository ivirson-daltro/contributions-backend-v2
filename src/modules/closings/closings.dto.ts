import { createZodDto } from "nestjs-zod";
import { z } from "zod";

export const periodParamsSchema = z.object({
  year: z.coerce.number().int().min(2000).max(2200),
  month: z.coerce.number().int().min(1).max(12),
}).strict();

const reason = z.string().trim().min(5).max(2000);

export const setOpeningBalanceSchema = z.object({
  amount: z.string().regex(/^-?\d{1,12}(\.\d{1,2})?$/),
  /** Parte da abertura que estava em mãos; omitida, mantém a atual */
  cash: z.string().regex(/^\d{1,12}(\.\d{1,2})?$/).optional(),
  reason: reason.nullable().optional(),
}).strict();

export const reopenMonthSchema = z.object({
  reason,
  cascade: z.boolean().optional(),
}).strict();

export const weekParamsSchema = periodParamsSchema.extend({
  weekStart: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
}).strict();

export const setCashOnHandSchema = z.object({
  amount: z.string().regex(/^\d{1,12}(\.\d{1,2})?$/),
  notes: z.string().trim().max(500).nullable().optional(),
}).strict();

export class PeriodParamsDto extends createZodDto(periodParamsSchema) {}
export class SetOpeningBalanceDto extends createZodDto(setOpeningBalanceSchema) {}
export class ReopenMonthDto extends createZodDto(reopenMonthSchema) {}
export class WeekParamsDto extends createZodDto(weekParamsSchema) {}
export class SetCashOnHandDto extends createZodDto(setCashOnHandSchema) {}

export const cashTransferSchema = z.object({
  direction: z.enum(["DEPOSIT", "WITHDRAWAL"]),
  occurredOn: z.string().date(),
  amount: z.string().regex(/^\d{1,12}(\.\d{1,2})?$/).refine((value) => /[1-9]/.test(value), "O valor deve ser positivo."),
  notes: z.string().trim().max(500).nullable().optional(),
}).strict();

export const transferParamsSchema = periodParamsSchema.extend({
  id: z.string().uuid(),
}).strict();

export class CashTransferDto extends createZodDto(cashTransferSchema) {}
export class TransferParamsDto extends createZodDto(transferParamsSchema) {}
