import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  InternalServerErrorException,
  Logger,
  NotFoundException,
  Optional,
} from "@nestjs/common";
import { SupabaseClient } from "@supabase/supabase-js";
import { Kysely, sql } from "kysely";
import { createHash, randomBytes } from "node:crypto";
import { AuthenticatedUser } from "../../common/auth/authenticated-user";
import {
  DATABASE,
  Database,
  PLATFORM_DATABASE,
} from "../../common/database/database.module";
import { environment } from "../../config/env";
import { SUPABASE_ADMIN } from "../auth/auth.tokens";
import {
  ChangeAdminAccessDto,
  CreateTenantDto,
  InviteGlobalAdminDto,
  IssueAdminInvitationDto,
  PlatformAuditQueryDto,
  SetTenantStatusDto,
} from "./platform.dto";

interface AdminRow {
  user_id: string;
  email: string | null;
  status: string;
  created_at: Date;
  display_name: string | null;
  mfa_enabled: boolean;
}

interface AuditRow {
  id: string;
  created_at: Date;
  actor_user_id: string | null;
  actor_name: string | null;
  tenant_id: string | null;
  tenant_name: string | null;
  action: string;
  detail: Record<string, unknown> | null;
}

interface HistoryRow {
  created_at: Date;
  action: string;
  actor_name: string | null;
  detail: Record<string, unknown> | null;
}

export interface TenantRow {
  id: string;
  slug: string;
  name: string;
  status: string;
  trial_ends_at: Date | null;
  timezone: string;
}

export interface TenantListRow {
  id: string;
  slug: string;
  name: string;
  status: string;
  timezone: string;
  trial_ends_at: Date | null;
  created_at: Date;
  active_users: number;
  active_members: number;
  storage_bytes: number;
  has_active_tenant_admin: boolean;
  pending_admin_invitation_expires_at: Date | null;
  document?: string | null;
  pending_invitation_id?: string | null;
  pending_invitation_email?: string | null;
  pending_invitation_name?: string | null;
  cancel_requested_at?: Date | null;
  cancel_request_reason?: string | null;
  cancel_requested_by_name?: string | null;
}

@Injectable()
export class PlatformService {
  private readonly logger = new Logger(PlatformService.name);

  constructor(
    @Inject(DATABASE) private readonly database: Kysely<Database>,
    @Inject(PLATFORM_DATABASE) private readonly platformDb: Kysely<Database>,
    @Optional() @Inject(SUPABASE_ADMIN) private readonly supabase?: SupabaseClient,
  ) {}

  /**
   * Transação no banco da plataforma (role ibg_platform), com o usuário em `app.user_id`
   * para as funções v2_platform_* conferirem o ADMIN global e registrarem a auditoria.
   */
  private platformTx<T>(userId: string, operation: (trx: Kysely<Database>) => Promise<T>): Promise<T> {
    return this.platformDb.transaction().execute(async (trx) => {
      await sql`select set_config('app.user_id', ${userId}, true)`.execute(trx);
      return operation(trx);
    });
  }

  async ensurePlatformAdmin(user: AuthenticatedUser): Promise<void> {
    const result = await sql<{ exists: boolean }>`
      select v2_is_platform_admin(${user.userId}::uuid) as exists
    `.execute(this.platformDb);

    if (!result.rows[0]?.exists) {
      throw new ForbiddenException({ code: "FORBIDDEN" });
    }
    if (user.aal !== "aal2") {
      throw new ForbiddenException({ code: "MFA_REQUIRED" });
    }
  }

  async listTenants(user: AuthenticatedUser) {
    await this.ensurePlatformAdmin(user);
    const result = await this.platformTx(user.userId, (trx) =>
      sql<TenantListRow>`
        select * from v2_platform_list_tenants()
      `.execute(trx),
    );

    return {
      items: result.rows.map((tenant) => this.toTenant(tenant)),
      meta: { count: result.rows.length },
    };
  }

  /** Detalhe de uma igreja: metadados, contadores, convite pendente e histórico na plataforma */
  async getTenant(user: AuthenticatedUser, tenantId: string) {
    await this.ensurePlatformAdmin(user);
    return this.platformTx(user.userId, async (trx) => {
      const tenant = (await sql<TenantListRow>`
        select * from v2_platform_list_tenants() where id = ${tenantId}::uuid
      `.execute(trx)).rows[0];
      if (!tenant) throw new NotFoundException({ code: "NOT_FOUND" });
      const history = await sql<HistoryRow>`
        select * from v2_platform_tenant_history(${tenantId}::uuid)
      `.execute(trx);
      return {
        ...this.toTenant(tenant),
        history: history.rows.map((row) => ({
          at: row.created_at,
          action: row.action,
          actor: row.actor_name,
          detail: row.detail,
        })),
      };
    });
  }

  async setTenantStatus(user: AuthenticatedUser, tenantId: string, body: SetTenantStatusDto) {
    await this.ensurePlatformAdmin(user);
    await this.platformTx(user.userId, (trx) =>
      sql`select v2_platform_set_tenant_status(${tenantId}::uuid, ${body.status}, ${body.reason})`.execute(trx));
    return this.getTenant(user, tenantId);
  }

  async revokeAdminInvitation(user: AuthenticatedUser, tenantId: string, invitationId: string) {
    await this.ensurePlatformAdmin(user);
    const tenant = await this.getTenant(user, tenantId);
    if (tenant.pendingInvitation?.id !== invitationId) throw new NotFoundException({ code: "NOT_FOUND" });
    await this.platformTx(user.userId, (trx) =>
      sql`select v2_platform_revoke_admin_invitation(${invitationId}::uuid)`.execute(trx));
    return this.getTenant(user, tenantId);
  }

  async listAdmins(user: AuthenticatedUser) {
    await this.ensurePlatformAdmin(user);
    const result = await this.platformTx(user.userId, (trx) =>
      sql<AdminRow>`select * from v2_platform_list_admins()`.execute(trx));
    return {
      items: result.rows.map((row) => ({
        userId: row.user_id,
        name: row.display_name,
        email: row.email,
        status: row.status,
        mfaEnabled: row.mfa_enabled,
        createdAt: row.created_at,
        isSelf: row.user_id === user.userId,
      })),
    };
  }

  /**
   * Convida um ADMIN global. Conta nova: criada no Auth sem senha e recebe o e-mail para definir a senha
   * (o MFA é exigido no primeiro acesso ao console). Conta existente: só passa a ser ADMIN global.
   */
  async inviteAdmin(user: AuthenticatedUser, body: InviteGlobalAdminDto, origin?: string) {
    await this.ensurePlatformAdmin(user);
    if (!this.supabase) throw new InternalServerErrorException({ code: "INTERNAL" });
    const existing = await this.platformTx(user.userId, (trx) =>
      sql<{ id: string | null }>`select v2_platform_user_id_by_email(${body.email}) as id`.execute(trx));
    let userId = existing.rows[0]?.id ?? undefined;
    const created = !userId;
    if (!userId) {
      const { data, error } = await this.supabase.auth.admin.createUser({
        email: body.email,
        email_confirm: true,
        user_metadata: { display_name: body.name },
      });
      if (error || !data.user) {
        this.logger.error(`Falha ao criar ADMIN global: ${error?.message ?? "sem usuário"}`);
        throw new InternalServerErrorException({ code: "INTERNAL" });
      }
      userId = data.user.id;
    }

    try {
      await this.platformTx(user.userId, (trx) =>
        sql`select v2_platform_add_admin(${userId}::uuid, ${body.name})`.execute(trx));
    } catch (error) {
      if (created) await this.supabase.auth.admin.deleteUser(userId).catch(() => undefined);
      throw error;
    }

    let emailSent = false;
    if (created) {
      const { error } = await this.supabase.auth.resetPasswordForEmail(body.email, {
        redirectTo: `${this.appOrigin(origin)}/reset-password`,
      });
      emailSent = !error;
      if (error) this.logger.warn(`E-mail de definição de senha não enviado: ${error.message}`);
    }
    return { userId, email: body.email, name: body.name, accountCreated: created, emailSent };
  }

  async changeAdminAccess(user: AuthenticatedUser, targetUserId: string, body: ChangeAdminAccessDto) {
    await this.ensurePlatformAdmin(user);
    if (targetUserId === user.userId) {
      throw new ConflictException({ code: "PLATFORM_SELF_CHANGE", detail: "Você não pode alterar o próprio acesso." });
    }
    await this.platformTx(user.userId, (trx) => {
      if (body.action === "REMOVE") {
        return sql`select v2_platform_remove_admin(${targetUserId}::uuid, ${body.reason})`.execute(trx);
      }
      const status = body.action === "SUSPEND" ? "SUSPENDED" : "ACTIVE";
      return sql`select v2_platform_set_admin_status(${targetUserId}::uuid, ${status}, ${body.reason})`.execute(trx);
    });
    return this.listAdmins(user);
  }

  async audit(user: AuthenticatedUser, query: PlatformAuditQueryDto) {
    await this.ensurePlatformAdmin(user);
    const limit = query.limit ?? 50;
    const [beforeAt, beforeId] = query.cursor ? query.cursor.split("|") : [null, null];
    const result = await this.platformTx(user.userId, (trx) =>
      sql<AuditRow>`
        select * from v2_platform_audit(
          ${query.from ?? null}::date, ${query.to ?? null}::date, ${query.actor ?? null}::uuid,
          ${query.tenantId ?? null}::uuid, ${query.action ?? null}::text,
          ${beforeAt}::timestamptz, ${beforeId}::uuid, ${limit + 1}::int)
      `.execute(trx));
    const rows = result.rows.slice(0, limit);
    const last = rows.at(-1);
    return {
      items: rows.map((row) => ({
        id: row.id,
        at: row.created_at,
        actorUserId: row.actor_user_id,
        actor: row.actor_name,
        tenantId: row.tenant_id,
        tenant: row.tenant_name,
        action: row.action,
        detail: row.detail,
      })),
      meta: {
        next: result.rows.length > limit && last
          ? `${new Date(last.created_at).toISOString()}|${last.id}`
          : null,
      },
    };
  }

  /** URL do app para o link de definição de senha: APP_URL; sem ela, só aceita as origens liberadas no CORS */
  private appOrigin(origin?: string): string {
    if (environment.APP_URL) return environment.APP_URL.replace(/\/+$/, "");
    const allowed = environment.CORS_ORIGINS.split(",")
      .map((item) => item.trim().replace(/\/+$/, ""))
      .filter(Boolean);
    const requested = origin?.replace(/\/+$/, "");
    return requested && allowed.includes(requested) ? requested : allowed[0];
  }

  private toTenant(tenant: TenantListRow) {
    return {
      id: tenant.id,
      slug: tenant.slug,
      name: tenant.name,
      document: tenant.document ?? null,
      status: tenant.status,
      timezone: tenant.timezone,
      trialEndsAt: tenant.trial_ends_at,
      createdAt: tenant.created_at,
      metrics: {
        activeUsers: Number(tenant.active_users),
        activeMembers: Number(tenant.active_members),
        storageBytes: Number(tenant.storage_bytes),
      },
      hasActiveTenantAdmin: tenant.has_active_tenant_admin,
      pendingAdminInvitationExpiresAt: tenant.pending_admin_invitation_expires_at,
      pendingInvitation: tenant.pending_invitation_id
        ? {
            id: tenant.pending_invitation_id,
            email: tenant.pending_invitation_email ?? null,
            name: tenant.pending_invitation_name ?? null,
            expiresAt: tenant.pending_admin_invitation_expires_at,
          }
        : null,
      cancelRequest: tenant.cancel_requested_at
        ? {
            requestedAt: tenant.cancel_requested_at,
            reason: tenant.cancel_request_reason ?? "",
            requestedBy: tenant.cancel_requested_by_name ?? null,
          }
        : null,
    };
  }

  async createTenant(user: AuthenticatedUser, payload: CreateTenantDto) {
    await this.ensurePlatformAdmin(user);

    if (!payload.name || !payload.slug || !payload.adminEmail) {
      throw new BadRequestException({ code: "VALIDATION_ERROR" });
    }

    const expiresAt = payload.expiresAt
      ? new Date(payload.expiresAt)
      : new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
    const token = this.makeInviteToken();
    const tokenHash = createHash("sha256").update(token).digest("hex");

    const tenant = await this.platformTx(
      user.userId,
      async (trx) => {
        const result = await sql<{ tenant_id: string }>`
        select v2_platform_create_tenant(
          ${payload.slug},
          ${payload.name},
          ${payload.document ?? null},
          ${payload.timezone ?? "America/Sao_Paulo"},
          ${payload.adminEmail},
          ${payload.adminName ?? payload.name},
          ${tokenHash},
          ${expiresAt.toISOString()}
        ) as tenant_id
      `.execute(trx);

        const tenantId = result.rows[0]?.tenant_id;
        if (!tenantId) {
          throw new InternalServerErrorException({ code: "INTERNAL" });
        }

        const tenantResult = await sql<TenantRow>`
        select id, slug, name, status, trial_ends_at, timezone
          from tenants where id = ${tenantId}::uuid
      `.execute(trx);
        return tenantResult;
      },
    );

    return {
      tenant: tenant.rows[0],
      invite: {
        token,
        expiresAt,
        email: payload.adminEmail,
        roles: ["TENANT_ADMIN"],
      },
    };
  }

  async issueAdminInvitation(
    user: AuthenticatedUser,
    tenantId: string,
    payload: IssueAdminInvitationDto,
  ) {
    await this.ensurePlatformAdmin(user);

    if (
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
        tenantId,
      )
    ) {
      throw new BadRequestException({ code: "VALIDATION_ERROR" });
    }

    const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
    const token = this.makeInviteToken();
    const tokenHash = createHash("sha256").update(token).digest("hex");

    const invitationId = await this.platformTx(
      user.userId,
      async (trx) => {
        const result = await sql<{ invitation_id: string }>`
          select v2_platform_issue_admin_invitation(
            ${tenantId}::uuid,
            ${payload.email},
            ${payload.name},
            ${tokenHash},
            ${expiresAt.toISOString()}
          ) as invitation_id
        `.execute(trx);
        return result.rows[0]?.invitation_id;
      },
    );

    if (!invitationId) {
      throw new InternalServerErrorException({ code: "INTERNAL" });
    }

    return {
      tenantId,
      invitation: {
        id: invitationId,
        token,
        expiresAt,
        email: payload.email,
        roles: ["TENANT_ADMIN"],
      },
    };
  }

  async findTenantBySlug(slug: string) {
    const result = await sql<TenantRow>`
      select id, slug, name, status, trial_ends_at, timezone
        from tenants where lower(slug) = lower(${slug})
    `.execute(this.database);

    const tenant = result.rows[0];
    if (!tenant) throw new NotFoundException({ code: "NOT_FOUND" });
    return {
      id: tenant.id,
      slug: tenant.slug,
      name: tenant.name,
      status: tenant.status,
      timezone: tenant.timezone,
      trialEndsAt: tenant.trial_ends_at,
    };
  }

  private makeInviteToken() {
    return `invite_${randomBytes(32).toString("base64url")}`;
  }
}
