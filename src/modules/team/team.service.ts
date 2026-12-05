import { ForbiddenException, Injectable, NotFoundException, ConflictException } from "@nestjs/common";
import { Kysely, sql } from "kysely";
import { createHash, randomBytes } from "node:crypto";
import { AuditService } from "../../common/audit/audit.service";
import { mfaRoles, overridesFromRows } from "../../common/authorization/role-access";
import { Database, TenantTransactions } from "../../common/database/database.module";
import { CreateInvitationDto, LinkMemberDto, UpdateRolesDto, UpdateStatusDto } from "./team.dto";

export const INVITATION_TTL_DAYS = 7;

export type MembershipStatus = "ACTIVE" | "SUSPENDED" | "INVITED" | "REMOVED";

export interface TeamUser {
  membershipId: string;
  userId: string;
  name: string | null;
  email: string | null;
  status: MembershipStatus;
  statusReason: string | null;
  roles: string[];
  mfaEnabled: boolean;
  member: { id: string; name: string; status: string } | null;
  isSelf: boolean;
  joinedAt: string;
}

export interface TeamInvitation {
  id: string;
  email: string;
  name: string | null;
  roles: string[];
  status: "PENDING" | "EXPIRED";
  expiresAt: string;
  createdAt: string;
  createdBy: string | null;
  createdByPlatform: boolean;
  member: { id: string; name: string } | null;
}

interface UserRow {
  membership_id: string;
  user_id: string;
  name: string | null;
  email: string | null;
  status: MembershipStatus;
  status_reason: string | null;
  roles: string[];
  mfa_enabled: boolean | null;
  member_id: string | null;
  member_name: string | null;
  member_status: string | null;
  joined_at: string;
}

interface InvitationRow {
  id: string;
  email: string;
  name: string | null;
  roles: string[];
  expired: boolean;
  expires_at: string;
  created_at: string;
  created_by: string | null;
  created_by_platform: boolean;
  member_id: string | null;
  member_name: string | null;
}

export function toTeamUser(row: UserRow, currentUserId: string): TeamUser {
  return {
    membershipId: row.membership_id,
    userId: row.user_id,
    name: row.name,
    email: row.email,
    status: row.status,
    statusReason: row.status_reason,
    roles: [...(row.roles ?? [])].sort(),
    mfaEnabled: row.mfa_enabled === true,
    member: row.member_id ? { id: row.member_id, name: row.member_name ?? "", status: row.member_status ?? "" } : null,
    isSelf: row.user_id === currentUserId,
    joinedAt: row.joined_at,
  };
}

export function toTeamInvitation(row: InvitationRow): TeamInvitation {
  return {
    id: row.id,
    email: row.email,
    name: row.name,
    roles: [...row.roles].sort(),
    status: row.expired ? "EXPIRED" : "PENDING",
    expiresAt: row.expires_at,
    createdAt: row.created_at,
    createdBy: row.created_by,
    createdByPlatform: row.created_by_platform,
    member: row.member_id ? { id: row.member_id, name: row.member_name ?? "" } : null,
  };
}

function makeToken() {
  const token = `invite_${randomBytes(32).toString("base64url")}`;
  return { token, hash: createHash("sha256").update(token).digest("hex") };
}

@Injectable()
export class TeamService {
  constructor(
    private readonly transactions: TenantTransactions,
    private readonly audit: AuditService,
  ) {}

  overview(tenantId: string, userId: string) {
    return this.transactions.withTenantTx({ tenantId, userId }, async (trx) => {
      const users = await this.users(trx, tenantId, userId);
      const invitations = await this.invitations(trx, tenantId);
      const access = await sql<{ role: string; module: string; level: string }>`
        select role, module, level from tenant_role_access where tenant_id = ${tenantId}::uuid
      `.execute(trx);
      return {
        users,
        invitations,
        // perfis com alguma permissão de escrita nesta igreja
        requireMfaRoles: mfaRoles(overridesFromRows(access.rows)),
        invitationTtlDays: INVITATION_TTL_DAYS,
      };
    });
  }

  createInvitation(tenantId: string, userId: string, body: CreateInvitationDto) {
    return this.transactions.withTenantTx({ tenantId, userId }, async (trx) => {
      const access = await sql<{ has_access: boolean }>`
        select v2_tenant_email_has_access(${body.email}) as has_access
      `.execute(trx);
      if (access.rows[0]?.has_access) {
        throw new ConflictException({ code: "ALREADY_HAS_ACCESS", detail: "Este e-mail já tem acesso a esta igreja." });
      }
      const pending = await sql<{ id: string }>`
        select id from invitations
         where tenant_id = ${tenantId}::uuid and email = ${body.email}
           and accepted_at is null and revoked_at is null
      `.execute(trx);
      if (pending.rows[0]) {
        throw new ConflictException({
          code: "INVITATION_PENDING",
          detail: "Já existe um convite pendente para este e-mail. Reenvie o convite existente.",
        });
      }
      const memberId = body.memberId ?? null;
      if (memberId) await this.assertMemberAvailable(trx, tenantId, memberId);
      const { token, hash } = makeToken();
      const created = await sql<{ id: string }>`
        insert into invitations (tenant_id, email, name, member_id, roles, token_hash, expires_at, created_by)
        values (${tenantId}::uuid, ${body.email}, ${body.name?.trim() || null}, ${memberId}::uuid,
                ${[...new Set(body.roles)]}::text[],
                ${hash}, now() + make_interval(days => ${INVITATION_TTL_DAYS}), ${userId}::uuid)
        returning id
      `.execute(trx);
      const id = created.rows[0]!.id;
      await this.audit.record(trx, {
        action: "invitation.created",
        entity: "invitation",
        entityId: id,
        after: { email: body.email, roles: body.roles, memberId },
      });
      return { invitation: await this.invitation(trx, tenantId, id), token };
    });
  }

  resendInvitation(tenantId: string, userId: string, id: string) {
    return this.transactions.withTenantTx({ tenantId, userId }, async (trx) => {
      await this.editableInvitation(trx, tenantId, id);
      const { token, hash } = makeToken();
      await sql`
        update invitations
           set token_hash = ${hash}, expires_at = now() + make_interval(days => ${INVITATION_TTL_DAYS})
         where tenant_id = ${tenantId}::uuid and id = ${id}::uuid
      `.execute(trx);
      await this.audit.record(trx, { action: "invitation.resent", entity: "invitation", entityId: id });
      return { invitation: await this.invitation(trx, tenantId, id), token };
    });
  }

  revokeInvitation(tenantId: string, userId: string, id: string) {
    return this.transactions.withTenantTx({ tenantId, userId }, async (trx) => {
      const invitation = await this.editableInvitation(trx, tenantId, id);
      await sql`
        update invitations set revoked_at = now()
         where tenant_id = ${tenantId}::uuid and id = ${id}::uuid
      `.execute(trx);
      await this.audit.record(trx, {
        action: "invitation.revoked",
        entity: "invitation",
        entityId: id,
        before: { email: invitation.email, roles: invitation.roles },
      });
      return { id };
    });
  }

  updateRoles(tenantId: string, userId: string, membershipId: string, body: UpdateRolesDto) {
    return this.transactions.withTenantTx({ tenantId, userId }, async (trx) => {
      // O administrador pode ajustar os próprios perfis; a regra do último administrador vale para todos
      const target = await this.editableUser(trx, tenantId, userId, membershipId, { allowSelf: true });
      const next: string[] = [...new Set(body.roles)].sort();
      const removed = target.roles.filter((role) => !next.includes(role));
      const added = next.filter((role) => !target.roles.includes(role));
      if (!removed.length && !added.length) return target;
      if (removed.includes("TENANT_ADMIN") && target.status === "ACTIVE") {
        await this.assertAnotherActiveAdmin(trx, tenantId, membershipId, target.isSelf);
      }
      // Inclusões antes das remoções: trocar um administrador por outro perfil nunca deixa a igreja sem TENANT_ADMIN por engano
      for (const role of added) {
        await sql`
          insert into membership_roles (tenant_id, membership_id, role, granted_by)
          values (${tenantId}::uuid, ${membershipId}::uuid, ${role}, ${userId}::uuid)
        `.execute(trx);
      }
      if (removed.length) {
        await sql`
          delete from membership_roles
           where tenant_id = ${tenantId}::uuid and membership_id = ${membershipId}::uuid
             and role = any(${removed}::text[])
        `.execute(trx);
      }
      await this.audit.record(trx, {
        action: "membership.roles_changed",
        entity: "membership",
        entityId: membershipId,
        before: { roles: target.roles },
        after: { roles: next },
        reason: body.reason.trim(),
      });
      return this.user(trx, tenantId, userId, membershipId);
    });
  }

  updateStatus(tenantId: string, userId: string, membershipId: string, body: UpdateStatusDto) {
    return this.transactions.withTenantTx({ tenantId, userId }, async (trx) => {
      const target = await this.editableUser(trx, tenantId, userId, membershipId);
      if (target.status === body.status) return target;
      const reason = body.reason.trim();
      await sql`
        update tenant_memberships
           set status = ${body.status}, status_reason = ${reason}, status_changed_at = now(),
               status_changed_by = ${userId}::uuid, updated_at = now()
         where tenant_id = ${tenantId}::uuid and id = ${membershipId}::uuid
      `.execute(trx);
      if (body.status === "REMOVED") {
        // Um novo convite concede apenas os perfis convidados
        await sql`
          delete from membership_roles where tenant_id = ${tenantId}::uuid and membership_id = ${membershipId}::uuid
        `.execute(trx);
      }
      await this.audit.record(trx, {
        action: "membership.status_changed",
        entity: "membership",
        entityId: membershipId,
        before: { status: target.status, roles: target.roles },
        after: { status: body.status },
        reason,
      });
      return body.status === "REMOVED" ? { ...target, status: "REMOVED" as const, roles: [] } : this.user(trx, tenantId, userId, membershipId);
    });
  }

  linkMember(tenantId: string, userId: string, membershipId: string, body: LinkMemberDto) {
    return this.transactions.withTenantTx({ tenantId, userId }, async (trx) => {
      const target = await this.user(trx, tenantId, userId, membershipId);
      const memberId = body.memberId;
      if ((target.member?.id ?? null) === memberId) return target;
      if (memberId) await this.assertMemberAvailable(trx, tenantId, memberId, membershipId);
      await sql`
        update tenant_memberships set member_id = ${memberId}::uuid, updated_at = now()
         where tenant_id = ${tenantId}::uuid and id = ${membershipId}::uuid
      `.execute(trx);
      await this.audit.record(trx, {
        action: memberId ? "membership.member_linked" : "membership.member_unlinked",
        entity: "membership",
        entityId: membershipId,
        before: target.member ? { memberId: target.member.id, memberName: target.member.name } : undefined,
        after: memberId ? { memberId } : undefined,
      });
      return this.user(trx, tenantId, userId, membershipId);
    });
  }

  private async assertMemberAvailable(trx: Kysely<Database>, tenantId: string, memberId: string, exceptMembership?: string) {
    const result = await sql<{ exists: boolean; linked: boolean }>`
      select true as exists,
             exists (select 1 from tenant_memberships tm
                      where tm.tenant_id = m.tenant_id and tm.member_id = m.id and tm.status <> 'REMOVED'
                        and tm.id is distinct from ${exceptMembership ?? null}::uuid) as linked
        from members m
       where m.tenant_id = ${tenantId}::uuid and m.id = ${memberId}::uuid
    `.execute(trx);
    const row = result.rows[0];
    if (!row) throw new NotFoundException({ code: "MEMBER_NOT_FOUND", detail: "Membro não encontrado." });
    if (row.linked) {
      throw new ConflictException({ code: "MEMBER_ALREADY_LINKED", detail: "Este membro já está vinculado a outro acesso ativo." });
    }
  }

  private async editableUser(
    trx: Kysely<Database>, tenantId: string, userId: string, membershipId: string, options: { allowSelf?: boolean } = {},
  ) {
    const target = await this.user(trx, tenantId, userId, membershipId);
    if (target.isSelf && !options.allowSelf) {
      throw new ForbiddenException({
        code: "SELF_CHANGE_FORBIDDEN",
        detail: "Você não pode alterar a própria situação.",
      });
    }
    // Serializa alterações concorrentes sobre a mesma associação
    await sql`select 1 from tenant_memberships where id = ${membershipId}::uuid for update`.execute(trx);
    return target;
  }

  /** Mensagem clara antes do gatilho do banco (v2_guard_last_tenant_admin), que continua como garantia final */
  private async assertAnotherActiveAdmin(trx: Kysely<Database>, tenantId: string, membershipId: string, self: boolean) {
    // Mesma trava do gatilho: duas saídas simultâneas de administradores da igreja não passam juntas
    await sql`select pg_advisory_xact_lock(hashtext('tenant-admins'), hashtext(${tenantId}::uuid::text))`.execute(trx);
    const result = await sql<{ exists: boolean }>`
      select exists (
        select 1 from membership_roles mr
          join tenant_memberships tm on tm.id = mr.membership_id
         where mr.tenant_id = ${tenantId}::uuid and mr.role = 'TENANT_ADMIN'
           and tm.status = 'ACTIVE' and mr.membership_id <> ${membershipId}::uuid
      ) as exists
    `.execute(trx);
    if (!result.rows[0]?.exists) {
      throw new ConflictException({
        code: "LAST_TENANT_ADMIN",
        detail: self
          ? "Você é o único administrador ativo. Dê o perfil de administrador a outra pessoa antes de deixá-lo."
          : "A igreja precisa manter ao menos um administrador ativo.",
      });
    }
  }

  private async editableInvitation(trx: Kysely<Database>, tenantId: string, id: string) {
    const result = await sql<{ email: string; roles: string[]; created_by_platform: boolean }>`
      select email::text, roles, created_by_platform from invitations
       where tenant_id = ${tenantId}::uuid and id = ${id}::uuid
         and accepted_at is null and revoked_at is null
       for update
    `.execute(trx);
    const row = result.rows[0];
    if (!row) throw new NotFoundException({ code: "INVITATION_NOT_FOUND", detail: "Convite não encontrado ou já utilizado." });
    if (row.created_by_platform) {
      throw new ForbiddenException({
        code: "PLATFORM_INVITATION_READONLY",
        detail: "Convites emitidos pela plataforma são somente leitura nesta área.",
      });
    }
    return row;
  }

  private async user(trx: Kysely<Database>, tenantId: string, userId: string, membershipId: string) {
    const [user] = await this.users(trx, tenantId, userId, membershipId);
    if (!user) throw new NotFoundException({ code: "USER_NOT_FOUND", detail: "Usuário não encontrado nesta igreja." });
    return user;
  }

  private async users(trx: Kysely<Database>, tenantId: string, userId: string, membershipId?: string) {
    const result = await sql<UserRow>`
      select tm.id as membership_id, tm.user_id, up.display_name as name, acc.email, tm.status,
             tm.status_reason, acc.mfa_enabled,
             coalesce(array_agg(mr.role order by mr.role) filter (where mr.role is not null), array[]::text[]) as roles,
             m.id as member_id, m.name as member_name, m.status as member_status,
             to_jsonb(tm.created_at) #>> '{}' as joined_at
        from tenant_memberships tm
        left join v2_tenant_user_accounts() acc on acc.membership_id = tm.id
        left join user_profiles up on up.user_id = tm.user_id
        left join membership_roles mr on mr.membership_id = tm.id
        left join members m on m.tenant_id = tm.tenant_id and m.id = tm.member_id
       where tm.tenant_id = ${tenantId}::uuid and tm.status <> 'REMOVED'
         and (${membershipId ?? null}::uuid is null or tm.id = ${membershipId ?? null}::uuid)
       group by tm.id, up.display_name, acc.email, acc.mfa_enabled, m.id
       order by (tm.user_id = ${userId}::uuid) desc, lower(coalesce(up.display_name, acc.email, ''))
    `.execute(trx);
    return result.rows.map((row) => toTeamUser(row, userId));
  }

  private async invitation(trx: Kysely<Database>, tenantId: string, id: string) {
    const [invitation] = await this.invitations(trx, tenantId, id);
    if (!invitation) throw new NotFoundException({ code: "INVITATION_NOT_FOUND" });
    return invitation;
  }

  private async invitations(trx: Kysely<Database>, tenantId: string, id?: string) {
    const result = await sql<InvitationRow>`
      select i.id, i.email::text as email, i.name, i.roles, (i.expires_at < now()) as expired,
             to_jsonb(i.expires_at) #>> '{}' as expires_at, to_jsonb(i.created_at) #>> '{}' as created_at,
             up.display_name as created_by, i.created_by_platform, m.id as member_id, m.name as member_name
        from invitations i
        left join user_profiles up on up.user_id = i.created_by
        left join members m on m.tenant_id = i.tenant_id and m.id = i.member_id
       where i.tenant_id = ${tenantId}::uuid and i.accepted_at is null and i.revoked_at is null
         and (${id ?? null}::uuid is null or i.id = ${id ?? null}::uuid)
       order by i.created_at desc
    `.execute(trx);
    return result.rows.map(toTeamInvitation);
  }
}
