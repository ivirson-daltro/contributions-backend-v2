import { createZodDto } from "nestjs-zod";
import { z } from "zod";
import {
  ACCESS_LEVELS, ACCESS_MODULE_KEYS, AccessModuleKey, CONFIGURABLE_ROLES, moduleHasWrite,
} from "../../common/authorization/role-access";

const level = z.enum(ACCESS_LEVELS);
const moduleLevels = z
  .object(Object.fromEntries(ACCESS_MODULE_KEYS.map((key) => [key, level.optional()])) as Record<AccessModuleKey, z.ZodOptional<typeof level>>)
  .strict()
  .superRefine((value, context) => {
    for (const [key, chosen] of Object.entries(value)) {
      if (chosen === "WRITE" && !moduleHasWrite(key as AccessModuleKey)) {
        context.addIssue({ code: z.ZodIssueCode.custom, path: [key], message: "Este módulo é só de consulta." });
      }
    }
  });

/** Matriz completa ou parcial; perfil ou módulo omitido volta ao padrão */
export const roleAccessSchema = z
  .object({
    access: z
      .object(Object.fromEntries(CONFIGURABLE_ROLES.map((role) => [role, moduleLevels.optional()])) as Record<(typeof CONFIGURABLE_ROLES)[number], z.ZodOptional<typeof moduleLevels>>)
      .strict(),
  })
  .strict();

export class RoleAccessDto extends createZodDto(roleAccessSchema) {}
