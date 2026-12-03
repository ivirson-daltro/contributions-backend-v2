import { createZodDto } from "nestjs-zod";
import { z } from "zod";

export const TEAM_ROLES = ["TENANT_ADMIN", "TREASURER", "SECRETARY", "FISCAL", "PRESIDENT", "EBD_SUPERINTENDENT", "EBD_TEACHER"] as const;

const roles = z.array(z.enum(TEAM_ROLES)).min(1).max(TEAM_ROLES.length)
  .refine((items) => new Set(items).size === items.length, "Perfis repetidos.");
const reason = z.string().trim().min(5).max(2000);

export const idParamSchema = z.object({ id: z.string().uuid() }).strict();

export const createInvitationSchema = z.object({
  email: z.string().trim().toLowerCase().email().max(254),
  name: z.string().trim().min(1).max(120).nullable().optional(),
  roles,
  memberId: z.string().uuid().nullable().optional(),
}).strict();

export const updateRolesSchema = z.object({ roles, reason }).strict();

export const updateStatusSchema = z.object({
  status: z.enum(["ACTIVE", "SUSPENDED", "REMOVED"]),
  reason,
}).strict();

export const linkMemberSchema = z.object({ memberId: z.string().uuid().nullable() }).strict();

export class IdParamDto extends createZodDto(idParamSchema) {}
export class CreateInvitationDto extends createZodDto(createInvitationSchema) {}
export class UpdateRolesDto extends createZodDto(updateRolesSchema) {}
export class UpdateStatusDto extends createZodDto(updateStatusSchema) {}
export class LinkMemberDto extends createZodDto(linkMemberSchema) {}
