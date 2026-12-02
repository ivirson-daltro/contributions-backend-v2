import { createZodDto } from "nestjs-zod";
import { z } from "zod";

export const tenantSlugSchema = z
  .string()
  .trim()
  .min(2)
  .max(40)
  .regex(/^[a-z0-9][a-z0-9-]{1,40}$/)
  .refine(
    (value) =>
      !["www", "api", "app", "admin", "platform", "auth", "static"].includes(
        value,
      ),
    {
      message: "slug reservado",
    },
  );

export const createTenantSchema = z.object({
  name: z.string().trim().min(2).max(120),
  slug: tenantSlugSchema,
  document: z.string().trim().max(50).optional().nullable(),
  timezone: z.string().trim().min(3).max(80).optional(),
  adminEmail: z.string().trim().email(),
  adminName: z.string().trim().min(2).max(120).optional(),
  expiresAt: z.string().datetime().optional(),
});

export class CreateTenantDto extends createZodDto(createTenantSchema) {}

const issueAdminInvitationSchema = z.object({
  email: z.string().trim().email(),
  name: z.string().trim().min(2).max(120),
});

export class IssueAdminInvitationDto extends createZodDto(
  issueAdminInvitationSchema,
) {}

export type CreateTenantResult = {
  tenant: {
    id: string;
    slug: string;
    name: string;
    status: string;
    trial_ends_at: Date | null;
    timezone: string;
  };
  invite: {
    token: string;
    expiresAt: Date;
    email: string;
    roles: string[];
  };
};

const uuid = z.string().uuid();
const reason = z.string().trim().min(5).max(2000);

export const TENANT_STATUSES = ["TRIAL", "ACTIVE", "PAST_DUE", "SUSPENDED", "CANCELLED"] as const;

export const tenantParamsSchema = z.object({ id: uuid }).strict();
export const invitationParamsSchema = z.object({ id: uuid, invitationId: uuid }).strict();
export const adminParamsSchema = z.object({ userId: uuid }).strict();

export const setTenantStatusSchema = z.object({
  status: z.enum(TENANT_STATUSES),
  reason,
}).strict();

export const inviteGlobalAdminSchema = z.object({
  name: z.string().trim().min(2).max(120),
  email: z.string().trim().toLowerCase().email().max(254),
}).strict();

export const changeAdminAccessSchema = z.object({
  action: z.enum(["SUSPEND", "REACTIVATE", "REMOVE"]),
  reason,
}).strict();

export const PLATFORM_AUDIT_ACTIONS = [
  "platform.tenant.created",
  "platform.tenant.status_changed",
  "platform.admin_invitation.issued",
  "platform.admin_invitation.revoked",
  "platform.admin.added",
  "platform.admin.status_changed",
  "platform.admin.removed",
] as const;

export const platformAuditQuerySchema = z.object({
  from: z.string().date().optional(),
  to: z.string().date().optional(),
  actor: uuid.optional(),
  tenantId: uuid.optional(),
  action: z.enum(PLATFORM_AUDIT_ACTIONS).optional(),
  /** Cursor opaco devolvido em meta.next */
  cursor: z.string().regex(/^\d{4}-\d{2}-\d{2}T[\d:.]+Z\|[0-9a-f-]{36}$/).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
}).strict();

export class TenantParamsDto extends createZodDto(tenantParamsSchema) {}
export class InvitationParamsDto extends createZodDto(invitationParamsSchema) {}
export class AdminParamsDto extends createZodDto(adminParamsSchema) {}
export class SetTenantStatusDto extends createZodDto(setTenantStatusSchema) {}
export class InviteGlobalAdminDto extends createZodDto(inviteGlobalAdminSchema) {}
export class ChangeAdminAccessDto extends createZodDto(changeAdminAccessSchema) {}
export class PlatformAuditQueryDto extends createZodDto(platformAuditQuerySchema) {}
