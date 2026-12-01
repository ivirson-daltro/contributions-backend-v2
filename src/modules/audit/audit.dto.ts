import { createZodDto } from "nestjs-zod";
import { z } from "zod";

const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

export const auditQuerySchema = z.object({
  from: date.optional(),
  to: date.optional(),
  actor: z.union([z.string().uuid(), z.enum(["SYSTEM", "V1"])]).optional(),
  entity: z.string().regex(/^[a-z_]{1,60}$/).optional(),
  action: z.string().regex(/^[A-Za-z_.]{1,80}$/).optional(),
  q: z.string().trim().min(1).max(120).optional(),
  cursor: z.string().max(200).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
}).strict().refine((value) => !value.from || !value.to || value.from <= value.to, {
  message: "O início do período deve ser anterior ao fim.", path: ["to"],
});

export const auditIdSchema = z.object({ id: z.string().uuid() }).strict();

export class AuditQueryDto extends createZodDto(auditQuerySchema) {}
export class AuditIdDto extends createZodDto(auditIdSchema) {}
