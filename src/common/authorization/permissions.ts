export const ROLE_PERMISSIONS = {
  TENANT_ADMIN: [
    "dashboard:read",
    "fees:calculate",
    "members:read-list",
    "members:read-detail",
    "members:write",
    "members:manage",
    "contributors-report:read",
    "users:manage",
    "catalogs:read",
    "catalogs:write",
    "contributions:read",
    "contributions:write",
    "contributions-report:generate",
    "expenses:read",
    "expenses:write",
    "expenses-report:generate",
    "month:read",
    "month:set-opening-balance",
    "month:set-cash-on-hand",
    "month:close",
    "month:reopen",
    "payables:read",
    "payables:write",
    "documents:read",
    "documents:write",
    "audit:read",
    "tenant-settings:write",
    "data:export",
    "ebd:read",
    "ebd:manage",
    "ebd:attendance",
    "ebd:notes",
    "ebd:notes-read-all",
    "ebd:report",
    "ebd:lookup-members",
    "ebd:settings",
    "ebd:edit-member",
    "schedule:read",
    "schedule:write",
  ],
  TREASURER: [
    "dashboard:read",
    "fees:calculate",
    "members:read-list",
    "members:read-detail",
    "members:manage",
    "catalogs:read",
    "catalogs:write",
    "contributions:read",
    "contributions:write",
    "contributions-report:generate",
    "expenses:read",
    "expenses:write",
    "expenses-report:generate",
    "month:read",
    "month:set-opening-balance",
    "month:set-cash-on-hand",
    "month:close",
    "month:reopen",
    "payables:read",
    "payables:write",
    "documents:read",
    "schedule:read",
  ],
  /** Membresia, atas e documentos; o painel, a EBD e a escala do mês só para consulta */
  SECRETARY: [
    "dashboard:read",
    "members:read-list",
    "members:read-detail",
    "members:write",
    "members:manage",
    "catalogs:read",
    "documents:read",
    "documents:write",
    "ebd:read",
    "ebd:report",
    "schedule:read",
  ],
  FISCAL: [
    "dashboard:read",
    "members:read-list",
    "catalogs:read",
    "contributions:read",
    "expenses:read",
    "month:read",
    "payables:read",
    "documents:read",
    "audit:read",
    "schedule:read",
  ],
  PRESIDENT: [
    "dashboard:read",
    "members:read-list",
    "members:read-detail",
    "contributors-report:read",
    "catalogs:read",
    "contributions:read",
    "expenses:read",
    "month:read",
    "month:reopen",
    "payables:read",
    "documents:read",
    "audit:read",
    "ebd:read",
    "ebd:notes-read-all",
    "ebd:report",
    "schedule:read",
    "schedule:write",
  ],
  /** EBD: vê e gerencia toda a escola (classes, períodos, alunos, chamadas, anotações) */
  EBD_SUPERINTENDENT: [
    "ebd:read",
    "ebd:manage",
    "ebd:attendance",
    "ebd:notes",
    "ebd:notes-read-all",
    "ebd:report",
    "ebd:lookup-members",
    "ebd:settings",
    "ebd:edit-member",
  ],
  /** EBD: só as classes em que está atribuído (o recorte por classe é feito pela API) */
  EBD_TEACHER: ["ebd:read", "ebd:attendance", "ebd:notes", "ebd:report"],
  /** Educação religiosa: monta a escala do mês (cultos regulares, atividades e lembretes) */
  RELIGIOUS_EDUCATION: ["schedule:read", "schedule:write"],
} as const;

/** Perfis que enxergam todas as classes da EBD; os demais (EBD_TEACHER) só as próprias */
export const EBD_ALL_CLASSES_ROLES = ["TENANT_ADMIN", "SECRETARY", "PRESIDENT", "EBD_SUPERINTENDENT"] as const;

export type TenantRole = keyof typeof ROLE_PERMISSIONS;
export type Permission = (typeof ROLE_PERMISSIONS)[TenantRole][number];

/** Permissões padrão dos perfis, sem os ajustes da igreja (ver role-access.ts) */
export function permissionsForRoles(roles: readonly string[]): Permission[] {
  const permissions = new Set<Permission>();
  for (const role of roles) {
    if (role in ROLE_PERMISSIONS) {
      for (const permission of ROLE_PERMISSIONS[role as TenantRole]) {
        permissions.add(permission);
      }
    }
  }
  return [...permissions].sort();
}
