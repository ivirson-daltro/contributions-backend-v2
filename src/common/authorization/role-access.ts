import { Permission, ROLE_PERMISSIONS, TenantRole } from "./permissions";

/**
 * Acesso por perfil configurável por igreja.
 *
 * A matriz padrão continua em permissions.ts. Cada igreja pode ajustar, por perfil e por módulo,
 * o nível de acesso: sem acesso, só ver ou ver e alterar. Só os ajustes ficam gravados
 * (tabela tenant_role_access); sem ajuste vale exatamente o padrão do perfil, com as nuances dele
 * (ex.: o tesoureiro cadastra membros só com nome e tipo).
 *
 * O administrador da igreja tem sempre acesso total e não é configurável. Permissões fora dos
 * módulos (usuários, configurações, exportação, cadastros auxiliares) seguem o padrão do perfil.
 */
export const ACCESS_LEVELS = ["NONE", "READ", "WRITE"] as const;
export type AccessLevel = (typeof ACCESS_LEVELS)[number];

export const CONFIGURABLE_ROLES = [
  "TREASURER", "SECRETARY", "FISCAL", "PRESIDENT", "EBD_SUPERINTENDENT", "EBD_TEACHER", "RELIGIOUS_EDUCATION",
] as const satisfies readonly TenantRole[];
export type ConfigurableRole = (typeof CONFIGURABLE_ROLES)[number];

interface AccessModule {
  /** Permissões de consulta do módulo */
  read: readonly Permission[];
  /** Permissões de alteração; vazio quando o módulo é só de consulta */
  write: readonly Permission[];
  /** Permissões do padrão do perfil que só valem enquanto o módulo estiver liberado */
  extras?: readonly Permission[];
}

export const ACCESS_MODULES = {
  dashboard: { read: ["dashboard:read"], write: [] },
  members: { read: ["members:read-list", "members:read-detail"], write: ["members:manage", "members:write"] },
  contributions: {
    read: ["contributions:read", "contributions-report:generate", "contributors-report:read"],
    write: ["contributions:write"],
  },
  expenses: { read: ["expenses:read", "expenses-report:generate"], write: ["expenses:write"] },
  closings: {
    read: ["month:read"],
    write: ["month:set-opening-balance", "month:set-cash-on-hand", "month:close", "month:reopen"],
  },
  payables: { read: ["payables:read"], write: ["payables:write"] },
  fees: { read: ["fees:calculate"], write: [] },
  documents: { read: ["documents:read"], write: ["documents:write"] },
  ebd: {
    read: ["ebd:read", "ebd:report"],
    write: ["ebd:manage", "ebd:attendance", "ebd:notes", "ebd:lookup-members", "ebd:edit-member", "ebd:settings"],
    extras: ["ebd:notes-read-all"],
  },
  schedule: { read: ["schedule:read"], write: ["schedule:write"] },
  audit: { read: ["audit:read"], write: [] },
} as const satisfies Record<string, AccessModule>;

export type AccessModuleKey = keyof typeof ACCESS_MODULES;
export const ACCESS_MODULE_KEYS = Object.keys(ACCESS_MODULES) as AccessModuleKey[];

/** Ajustes gravados da igreja: perfil → módulo → nível */
export type RoleAccessOverrides = Partial<Record<string, Partial<Record<AccessModuleKey, AccessLevel>>>>;

/** Módulos que usam os cadastros auxiliares (tipos, meios, categorias) nos formulários e filtros */
const CATALOG_CONSUMERS: readonly Permission[] = [
  "dashboard:read", "members:read-list", "contributions:read", "expenses:read", "payables:read", "month:read",
];

function moduleOf(key: AccessModuleKey): AccessModule {
  return ACCESS_MODULES[key];
}

export function isConfigurableRole(role: string): role is ConfigurableRole {
  return (CONFIGURABLE_ROLES as readonly string[]).includes(role);
}

/** Módulo aceita "ver e alterar"? */
export function moduleHasWrite(key: AccessModuleKey): boolean {
  return moduleOf(key).write.length > 0;
}

/** Nível equivalente ao padrão do perfil, para mostrar na tela e comparar com o ajuste */
export function defaultLevel(role: string, key: AccessModuleKey): AccessLevel {
  const base = (ROLE_PERMISSIONS[role as TenantRole] ?? []) as readonly Permission[];
  const module = moduleOf(key);
  if (module.write.some((permission) => base.includes(permission))) return "WRITE";
  if (module.read.some((permission) => base.includes(permission))) return "READ";
  return "NONE";
}

/** Nível em vigor: o ajuste da igreja ou, sem ajuste, o padrão */
export function effectiveLevel(role: string, key: AccessModuleKey, overrides?: RoleAccessOverrides): AccessLevel {
  if (role === "TENANT_ADMIN") return moduleHasWrite(key) ? "WRITE" : "READ";
  return overrides?.[role]?.[key] ?? defaultLevel(role, key);
}

/** Permissões de um perfil nesta igreja */
export function permissionsForRole(role: string, overrides?: RoleAccessOverrides): Permission[] {
  if (!(role in ROLE_PERMISSIONS)) return [];
  const base = ROLE_PERMISSIONS[role as TenantRole] as readonly Permission[];
  const adjustments = role === "TENANT_ADMIN" ? undefined : overrides?.[role];
  if (!adjustments || !Object.keys(adjustments).length) return [...base];

  const result = new Set<Permission>(base);
  for (const [key, level] of Object.entries(adjustments) as [AccessModuleKey, AccessLevel][]) {
    const module = moduleOf(key);
    if (!module) continue;
    for (const permission of [...module.read, ...module.write, ...(module.extras ?? [])]) result.delete(permission);
    if (level === "NONE") continue;
    // "Só ver" preserva o recorte de consulta do padrão (ex.: fiscal vê a lista de membros, não a ficha);
    // "ver e alterar" libera o módulo inteiro.
    const defaultRead = module.read.filter((permission) => base.includes(permission));
    const read = level === "WRITE" || !defaultRead.length ? module.read : defaultRead;
    for (const permission of read) result.add(permission);
    if (level === "WRITE") for (const permission of module.write) result.add(permission);
    for (const permission of module.extras ?? []) if (base.includes(permission)) result.add(permission);
  }
  if (CATALOG_CONSUMERS.some((permission) => result.has(permission))) result.add("catalogs:read");
  return [...result];
}

/** Permissões da associação (união dos perfis) nesta igreja */
export function resolvePermissions(roles: readonly string[], overrides?: RoleAccessOverrides): Permission[] {
  const permissions = new Set<Permission>();
  for (const role of roles) for (const permission of permissionsForRole(role, overrides)) permissions.add(permission);
  return [...permissions].sort();
}

/**
 * Vê todas as classes da EBD? Qualquer perfil, exceto o professor, que tenha `ebd:read` nesta igreja.
 * O professor vê só as classes em que está atribuído, mesmo que a igreja amplie o acesso dele.
 */
export function seesAllEbdClasses(roles: readonly string[], overrides?: RoleAccessOverrides): boolean {
  return roles.some((role) => role !== "EBD_TEACHER" && permissionsForRole(role, overrides).includes("ebd:read"));
}

/**
 * Permissões de escrita: alterar dados de algum módulo, os cadastros auxiliares, os usuários ou as
 * configurações da igreja, e exportar os dados. Quem tem alguma delas precisa de MFA (aal2) nesta igreja;
 * quem só consulta entra sem MFA.
 */
export const MFA_PERMISSIONS: readonly Permission[] = [
  ...Object.values(ACCESS_MODULES).flatMap((module) => module.write as readonly Permission[]),
  "catalogs:write", "users:manage", "tenant-settings:write", "data:export",
];

/** A associação exige MFA? Sim quando as permissões em vigor nesta igreja incluem alguma de escrita */
export function requiresMfa(permissions: readonly string[]): boolean {
  return permissions.some((permission) => (MFA_PERMISSIONS as readonly string[]).includes(permission));
}

/** Perfis que exigem MFA nesta igreja, já com os ajustes de acesso (para mostrar na tela da equipe) */
export function mfaRoles(overrides?: RoleAccessOverrides): TenantRole[] {
  return (Object.keys(ROLE_PERMISSIONS) as TenantRole[]).filter((role) => requiresMfa(permissionsForRole(role, overrides)));
}

/** Converte as linhas gravadas no formato de ajustes */
export function overridesFromRows(rows: readonly { role: string; module: string; level: string }[]): RoleAccessOverrides {
  const overrides: RoleAccessOverrides = {};
  for (const row of rows) {
    if (!isConfigurableRole(row.role) || !(row.module in ACCESS_MODULES)) continue;
    if (!(ACCESS_LEVELS as readonly string[]).includes(row.level)) continue;
    (overrides[row.role] ??= {})[row.module as AccessModuleKey] = row.level as AccessLevel;
  }
  return overrides;
}
