import { Injectable } from "@nestjs/common";
import { AsyncLocalStorage } from "node:async_hooks";
import { Permission } from "../authorization/permissions";
import { RoleAccessOverrides, requiresMfa, resolvePermissions, seesAllEbdClasses } from "../authorization/role-access";

export interface TenantRequestContext {
  requestId: string;
  tenantId?: string;
  userId?: string;
  membershipId?: string;
  roles: string[];
  permissions: Permission[];
  /** Vê todas as classes da EBD (perfil que não é só professor, com acesso à EBD nesta igreja) */
  ebdAllClasses?: boolean;
  tenantStatus?: string;
  timezone?: string;
  /** A associação tem alguma permissão de escrita nesta igreja e por isso exige MFA (aal2) */
  mfaRequired: boolean;
}

@Injectable()
export class TenantContext {
  private readonly storage = new AsyncLocalStorage<TenantRequestContext>();

  run(requestId: string, callback: () => void): void {
    this.storage.run(
      { requestId, roles: [], permissions: [], mfaRequired: false },
      callback,
    );
  }

  current(): TenantRequestContext | undefined {
    return this.storage.getStore();
  }

  setTenant(
    context: Omit<TenantRequestContext, "requestId" | "permissions" | "ebdAllClasses" | "mfaRequired"> & {
      requestId?: string;
      /** Ajustes de acesso por perfil desta igreja */
      roleAccess?: RoleAccessOverrides;
    },
  ): void {
    const current = this.storage.getStore();
    if (!current) return;
    const { roleAccess, ...rest } = context;
    const permissions = resolvePermissions(context.roles, roleAccess);
    Object.assign(current, rest, {
      permissions,
      mfaRequired: requiresMfa(permissions),
      ebdAllClasses: seesAllEbdClasses(context.roles, roleAccess),
    });
  }
}
