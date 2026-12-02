import { createZodDto } from "nestjs-zod";
import { z } from "zod";

const optionalText = (max: number) => z.string().trim().max(max).nullable().optional()
  .transform((value) => value || null);

/** Contato do cadastro de membro vinculado (substitui todos os campos; omitido = vazio). Tipo e situação ficam com a igreja. */
export const profileContactSchema = z.object({
  email: z.string().trim().email().max(254).nullable().optional().or(z.literal("")).transform((value) => value || null),
  phone: optionalText(40),
  gender: optionalText(40),
  birthDate: z.string().date().nullable().optional().or(z.literal("")).transform((value) => value || null),
  zipCode: optionalText(20),
  street: optionalText(200),
  number: optionalText(30),
  complement: optionalText(120),
  neighborhood: optionalText(120),
  city: optionalText(120),
  state: optionalText(40),
}).strict();

export const updateProfileSchema = z.object({
  displayName: z.string().trim().min(2).max(120),
  contact: profileContactSchema.optional(),
}).strict();

export class UpdateProfileDto extends createZodDto(updateProfileSchema) {}
