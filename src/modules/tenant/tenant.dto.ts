import { createZodDto } from "nestjs-zod";
import { z } from "zod";

/** Texto opcional do cabeçalho: vazio vira null (não imprime) */
const blankToNull = (value: unknown) => (typeof value === "string" && !value.trim() ? null : typeof value === "string" ? value.trim() : value);
const optionalText = (max: number) => z.preprocess(blankToNull, z.string().max(max).nullable().optional());
/** CEP e telefone: grava só os números (a máscara é aplicada ao exibir) */
const optionalDigits = (pattern: RegExp, message: string) => z.preprocess(
  (value) => (typeof value === "string" ? value.replace(/\D/g, "") || null : value),
  z.string().regex(pattern, message).nullable().optional(),
);
const BRAZIL_STATES = [
  "AC", "AL", "AP", "AM", "BA", "CE", "DF", "ES", "GO", "MA", "MT", "MS", "MG", "PA",
  "PB", "PR", "PE", "PI", "RJ", "RN", "RS", "RO", "RR", "SC", "SP", "SE", "TO",
] as const;

export const tenantUpdateSchema = z
  .object({
    name: z.string().trim().min(2).max(120).optional(),
    document: z.string().trim().max(50).optional().nullable(),
    timezone: z.string().trim().min(3).max(80).optional(),
    // Cabeçalho dos documentos (RN-1.8)
    zipCode: optionalDigits(/^\d{8}$/, "CEP deve ter 8 dígitos."),
    street: optionalText(200),
    number: optionalText(30),
    complement: optionalText(120),
    neighborhood: optionalText(120),
    city: optionalText(120),
    state: z.preprocess(
      (value) => (typeof value === "string" ? value.trim().toUpperCase() || null : value),
      z.enum(BRAZIL_STATES).nullable().optional(),
    ),
    pastorName: optionalText(120),
    phone: optionalDigits(/^\d{10,11}$/, "Telefone deve ter DDD e 8 ou 9 dígitos."),
    email: z.preprocess(
      (value) => (typeof value === "string" && !value.trim() ? null : typeof value === "string" ? value.trim() : value),
      z.string().max(254).email().nullable().optional(),
    ),
  })
  .strict();

export const tenantSettingsSchema = z
  .object({
    weekStartsOn: z.number().int().min(0).max(6).optional(),
    allowFutureDates: z.boolean().optional(),
    payableWindowDays: z.number().int().min(0).max(60).optional(),
    payableAlertDays: z.number().int().min(0).max(30).optional(),
    requirePaymentReceipt: z.boolean().optional(),
    attachmentMaxMb: z.number().int().min(1).max(25).optional(),
    attachmentMaxFiles: z.number().int().min(1).max(20).optional(),
    cascadeReopen: z.boolean().optional(),
  })
  .strict();

export const cancelRequestSchema = z
  .object({
    reason: z.string().trim().min(5).max(500),
  })
  .strict();

export const tenantExportQuerySchema = z
  .object({
    includeMembers: z
      .enum(["true", "false"])
      .default("true")
      .transform((value) => value === "true"),
  })
  .strict();

export class TenantExportQueryDto extends createZodDto(tenantExportQuerySchema) {}
export class TenantUpdateDto extends createZodDto(tenantUpdateSchema) {}
export class TenantSettingsDto extends createZodDto(tenantSettingsSchema) {}
export class CancelRequestDto extends createZodDto(cancelRequestSchema) {}
