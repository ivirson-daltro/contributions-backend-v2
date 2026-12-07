import { BadRequestException, Injectable, InternalServerErrorException, NotFoundException } from "@nestjs/common";
import { Kysely, RawBuilder, sql } from "kysely";
import { Database, TenantTransactions } from "../../common/database/database.module";
import { TenantContext } from "../../common/tenant/tenant-context";
import { AuditQueryDto } from "./audit.dto";

export const EXPORT_LIMIT = 10000;
const PAGE_SIZE = 25;
const BOM = String.fromCharCode(0xfeff);

type Json = Record<string, unknown> | null;

interface AuditRow {
  id: string;
  at: string;
  action: string;
  entity: string;
  entity_id: string | null;
  source: "APP" | "V1" | "SYSTEM";
  reason: string | null;
  request_id: string | null;
  actor_user_id: string | null;
  actor: string | null;
  subject: string | null;
  before: Json;
  after: Json;
}

export interface AuditEntry {
  id: string;
  at: string;
  action: string;
  entity: string;
  entityId: string | null;
  record: string;
  actor: string;
  actorUserId: string | null;
  source: "APP" | "V1" | "SYSTEM";
  reason: string | null;
}

export interface AuditSnapshot {
  /** Estado do registro imediatamente antes da operação (null: ainda não existia) */
  before: Json;
  /** Estado logo após a operação (null: registro excluído) */
  after: Json;
  /** true quando o retrato completa os dados desta operação com registros anteriores do histórico */
  reconstructed: boolean;
}

export interface AuditDetail extends AuditEntry {
  requestId: string | null;
  before: Json;
  after: Json;
  snapshot: AuditSnapshot;
  /** Outras operações sobre o mesmo registro, mais recente primeiro */
  history: AuditEntry[];
}

/** Entidades cujo log grava o próprio registro (completo ou em partes), permitindo montar o retrato */
const SNAPSHOT_ENTITIES = new Set([
  "contribution", "expense", "member", "payable", "payable_occurrence", "payment", "membership", "invitation",
  "tenant_settings", "member_types", "contribution_types", "payment_methods", "expense_categories", "ministries",
]);
const CREATE_ACTION = /(_CREATED|\.created)$/;
const DELETE_ACTION = /(_DELETED)$/;
/** Metadados de operação que não fazem parte do retrato */
const OPERATION_KEYS = new Set(["changedFields"]);

/** Dados pessoais de membros: só para quem pode ver o cadastro detalhado */
export const MEMBER_PERSONAL_FIELDS = [
  "phone", "email", "gender", "birthDate", "baptismDate", "zipCode", "street", "number", "complement",
  "neighborhood", "city", "state", "consentAt",
];
export const RESTRICTED = "[restrito]";
const HISTORY_LIMIT = 200;

function isObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

export function deepMerge(base: Json, patch: Json): Json {
  if (!patch) return base;
  const result: Record<string, unknown> = { ...(base ?? {}) };
  for (const [key, value] of Object.entries(patch)) {
    if (OPERATION_KEYS.has(key)) continue;
    result[key] = isObject(value) && isObject(result[key]) ? deepMerge(result[key] as Json, value) : value;
  }
  return result;
}

/**
 * Retrato antes/depois da operação `targetId`, aplicando em ordem as operações anteriores
 * do mesmo registro. `chain` vem em ordem cronológica.
 */
export function buildSnapshot(
  chain: Pick<AuditRow, "id" | "action" | "entity" | "before" | "after">[], targetId: string,
): AuditSnapshot {
  const target = chain.find((row) => row.id === targetId);
  if (!target) return { before: null, after: null, reconstructed: false };
  if (!SNAPSHOT_ENTITIES.has(target.entity)) {
    return { before: target.before, after: target.after, reconstructed: false };
  }
  let state: Json = null;
  for (const row of chain) {
    if (row.id === targetId) break;
    state = DELETE_ACTION.test(row.action) ? null : deepMerge(deepMerge(state, row.before), row.after);
  }
  const creates = CREATE_ACTION.test(target.action);
  const before = creates ? null : deepMerge(state, target.before);
  const after = DELETE_ACTION.test(target.action) ? null : deepMerge(before, target.after);
  return { before, after, reconstructed: !creates && state !== null };
}

function redactValue(value: Json): Json {
  if (!value) return value;
  const copy: Record<string, unknown> = { ...value };
  for (const field of MEMBER_PERSONAL_FIELDS) {
    if (copy[field] !== undefined && copy[field] !== null) copy[field] = RESTRICTED;
  }
  return copy;
}

/** Oculta os dados pessoais de membros para perfis sem `members:read-detail` */
export function redactRow<T extends Pick<AuditRow, "entity" | "before" | "after">>(row: T, canSeePersonalData: boolean): T {
  if (canSeePersonalData || row.entity !== "member") return row;
  return { ...row, before: redactValue(row.before), after: redactValue(row.after) };
}

const MONTHS = ["janeiro", "fevereiro", "março", "abril", "maio", "junho", "julho", "agosto", "setembro", "outubro",
  "novembro", "dezembro"];

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function pick(record: Json, ...path: string[]): string | null {
  let current: unknown = record;
  for (const key of path) {
    if (!current || typeof current !== "object") return null;
    current = (current as Record<string, unknown>)[key];
  }
  return text(current);
}

function monthLabel(key: string | null, short = false): string | null {
  const match = key ? /^(\d{4})-(\d{2})/.exec(key) : null;
  if (!match) return null;
  const name = MONTHS[Number(match[2]) - 1];
  if (!name) return null;
  return short ? `${name.slice(0, 3)}/${match[1]}` : `${name.charAt(0).toUpperCase()}${name.slice(1)} de ${match[1]}`;
}

/** Referência legível do registro afetado, a partir dos dados gravados na auditoria */
export function recordLabel(row: Pick<AuditRow, "entity" | "entity_id" | "before" | "after" | "subject">): string {
  const both = (...path: string[]) => pick(row.after, ...path) ?? pick(row.before, ...path);
  switch (row.entity) {
    case "monthly_balance":
      return monthLabel(row.entity_id) ?? row.entity_id ?? "Fechamento";
    case "contribution":
      return both("member", "name") ?? both("type", "description") ?? both("memberName") ?? "Contribuição";
    case "expense": {
      const description = both("description") ?? "Despesa";
      const month = monthLabel(both("occurredOn"), true);
      return month ? `${description} · ${month}` : description;
    }
    case "minute":
      return both("title") || "Ata";
    case "document_file":
      return both("name") ?? "Documento";
    case "ebd_period":
      return both("name") ?? "Período da EBD";
    case "ebd_class":
      return both("name") ?? "Classe da EBD";
    case "ebd_student":
      return both("name") ?? "Aluno da EBD";
    case "ebd_lesson":
      return both("title") ?? both("lessonDate") ?? "Aula da EBD";
    case "ebd_enrollment":
      return "Matrícula na EBD";
    case "ebd_student_note":
      return "Anotação da EBD";
    case "member":
      return both("name") ?? "Membro";
    case "invitation":
      return both("email") ?? row.subject ?? "Convite";
    case "membership":
      return row.subject ?? "Usuário";
    case "tenant":
    case "tenant_settings":
      return "Configurações da igreja";
    default:
      return both("description") ?? both("name") ?? both("email") ?? row.subject ?? row.entity_id ?? row.entity;
  }
}

export function actorLabel(row: Pick<AuditRow, "source" | "actor" | "actor_user_id">): string {
  if (row.source === "SYSTEM") return "Sistema";
  if (row.actor) return row.actor;
  if (row.source === "V1") return "Sistema anterior (v1)";
  return row.actor_user_id ? "Usuário sem nome" : "Sistema";
}

function toEntry(row: AuditRow): AuditEntry {
  return {
    id: row.id,
    at: row.at,
    action: row.action,
    entity: row.entity,
    entityId: row.entity_id,
    record: recordLabel(row),
    actor: actorLabel(row),
    actorUserId: row.actor_user_id,
    source: row.source,
    reason: row.reason,
  };
}

export function encodeCursor(row: { at: string; id: string }): string {
  return Buffer.from(`${row.at}|${row.id}`, "utf8").toString("base64url");
}

export function decodeCursor(cursor: string): { at: string; id: string } {
  const [at, id] = Buffer.from(cursor, "base64url").toString("utf8").split("|");
  if (!at || !id || Number.isNaN(Date.parse(at)) || !/^[0-9a-f-]{36}$/i.test(id)) {
    throw new BadRequestException({ code: "VALIDATION_ERROR", detail: "Cursor inválido." });
  }
  return { at, id };
}

function csvCell(value: unknown): string {
  const raw = value === null || value === undefined ? "" : typeof value === "string" ? value : JSON.stringify(value);
  // Evita que planilhas interpretem o conteúdo como fórmula
  const safe = /^[=+\-@\t\r]/.test(raw) ? `'${raw}` : raw;
  return /[";\n\r]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

@Injectable()
export class AuditLogService {
  constructor(
    private readonly transactions: TenantTransactions,
    private readonly tenantContext: TenantContext,
  ) {}

  list(tenantId: string, userId: string, query: AuditQueryDto) {
    return this.transactions.withTenantTx({ tenantId, userId }, async (trx) => {
      const limit = query.limit ?? PAGE_SIZE;
      const rows = await this.rows(trx, tenantId, query, limit + 1, query.cursor ? decodeCursor(query.cursor) : null);
      const page = rows.slice(0, limit);
      const last = page[page.length - 1];
      return {
        items: page.map(toEntry),
        nextCursor: rows.length > limit && last ? encodeCursor(last) : null,
      };
    });
  }

  detail(tenantId: string, userId: string, id: string): Promise<AuditDetail> {
    return this.transactions.withTenantTx({ tenantId, userId }, async (trx) => {
      const [row] = await this.rows(trx, tenantId, {}, 1, null, { id });
      if (!row) throw new NotFoundException({ code: "AUDIT_ENTRY_NOT_FOUND", detail: "Registro de auditoria não encontrado." });
      const record = row.entity_id ? { entity: row.entity, entityId: row.entity_id } : null;
      // Até a operação consultada (inclusive), em ordem cronológica: base do retrato
      const chain = record
        ? (await this.rows(trx, tenantId, {}, HISTORY_LIMIT, null, { ...record, until: row })).reverse()
        : [row];
      const later = record ? await this.rows(trx, tenantId, {}, 15, null, { ...record, since: row }) : [];
      return {
        ...toEntry(row),
        requestId: row.request_id,
        before: row.before,
        after: row.after,
        snapshot: buildSnapshot(chain, row.id),
        history: [...later.reverse(), ...[...chain].reverse()].slice(0, 30).map(toEntry),
      };
    });
  }

  filters(tenantId: string, userId: string) {
    return this.transactions.withTenantTx({ tenantId, userId }, async (trx) => {
      const result = await sql<{ actors: { id: string; name: string }[]; entities: string[]; actions: string[]; has_system: boolean; has_v1: boolean }>`
        select
          (select coalesce(jsonb_agg(jsonb_build_object('id', x.actor_user_id, 'name', coalesce(up.display_name, 'Usuário sem nome'))
                    order by lower(coalesce(up.display_name, ''))), '[]'::jsonb)
             from (select distinct actor_user_id from audit_log
                    where tenant_id = ${tenantId}::uuid and actor_user_id is not null and source <> 'SYSTEM') x
             left join user_profiles up on up.user_id = x.actor_user_id) as actors,
          (select coalesce(array_agg(distinct entity order by entity), array[]::text[])
             from audit_log where tenant_id = ${tenantId}::uuid) as entities,
          (select coalesce(array_agg(distinct action order by action), array[]::text[])
             from audit_log where tenant_id = ${tenantId}::uuid) as actions,
          exists (select 1 from audit_log where tenant_id = ${tenantId}::uuid and source = 'SYSTEM') as has_system,
          exists (select 1 from audit_log where tenant_id = ${tenantId}::uuid and source = 'V1') as has_v1
      `.execute(trx);
      const row = result.rows[0];
      return {
        actors: row?.actors ?? [],
        entities: row?.entities ?? [],
        actions: row?.actions ?? [],
        hasSystem: row?.has_system ?? false,
        hasV1: row?.has_v1 ?? false,
      };
    });
  }

  exportCsv(tenantId: string, userId: string, query: AuditQueryDto): Promise<string> {
    return this.transactions.withTenantTx({ tenantId, userId }, async (trx) => {
      const rows = await this.rows(trx, tenantId, { ...query, cursor: undefined }, EXPORT_LIMIT, null);
      const header = ["data_hora", "responsavel", "acao", "entidade", "registro", "id_registro", "origem", "motivo", "antes", "depois", "id_solicitacao"];
      const lines = rows.map((row) => {
        const entry = toEntry(row);
        return [row.at, entry.actor, row.action, row.entity, entry.record, row.entity_id, row.source, row.reason,
          row.before, row.after, row.request_id].map(csvCell).join(";");
      });
      return `${BOM}${[header.join(";"), ...lines].join("\r\n")}\r\n`;
    });
  }

  private async rows(
    trx: Kysely<Database>, tenantId: string, query: Partial<AuditQueryDto>, limit: number,
    cursor: { at: string; id: string } | null,
    target: {
      id?: string; entity?: string; entityId?: string;
      /** Operações até este ponto (inclusive), mais recentes primeiro */
      until?: { at: string; id: string };
      /** Operações posteriores a este ponto, mais antigas primeiro */
      since?: { at: string; id: string };
    } = {},
  ): Promise<AuditRow[]> {
    const { id } = target;
    const canSeePersonalData = this.tenantContext.current()?.permissions.includes("members:read-detail") ?? false;
    const tz = await sql<{ timezone: string }>`select timezone from tenants where id = ${tenantId}::uuid`.execute(trx);
    const timezone = tz.rows[0]?.timezone;
    if (!timezone) throw new InternalServerErrorException({ code: "TENANT_UNAVAILABLE" });

    const conditions: RawBuilder<unknown>[] = [sql`a.tenant_id = ${tenantId}::uuid`];
    if (id) conditions.push(sql`a.id = ${id}::uuid`);
    if (query.from) conditions.push(sql`a.created_at >= (${query.from}::date)::timestamp at time zone ${timezone}`);
    if (query.to) conditions.push(sql`a.created_at < (${query.to}::date + 1)::timestamp at time zone ${timezone}`);
    if (query.actor === "SYSTEM") conditions.push(sql`a.source = 'SYSTEM'`);
    else if (query.actor === "V1") conditions.push(sql`a.source = 'V1'`);
    else if (query.actor) conditions.push(sql`a.actor_user_id = ${query.actor}::uuid and a.source <> 'SYSTEM'`);
    if (query.entity) conditions.push(sql`a.entity = ${query.entity}`);
    if (query.action) conditions.push(sql`a.action = ${query.action}`);
    if (query.q) {
      const like = `%${query.q.replace(/[\\%_]/g, (char) => `\\${char}`)}%`;
      // Sem acesso ao cadastro detalhado, o conteúdo de membros não entra na busca (não revela dados pessoais)
      conditions.push(sql`(a.entity_id = ${query.q} or a.request_id = ${query.q} or a.reason ilike ${like}
        or ((a.entity <> 'member' or ${canSeePersonalData}) and (a."after"::text ilike ${like} or a."before"::text ilike ${like})))`);
    }
    if (target.entity && target.entityId) {
      conditions.push(sql`a.entity = ${target.entity} and a.entity_id = ${target.entityId}`);
    }
    if (target.until) conditions.push(sql`(a.created_at, a.id) <= (${target.until.at}::timestamptz, ${target.until.id}::uuid)`);
    if (target.since) conditions.push(sql`(a.created_at, a.id) > (${target.since.at}::timestamptz, ${target.since.id}::uuid)`);
    const chronological = !!target.since;
    if (cursor) conditions.push(sql`(a.created_at, a.id) < (${cursor.at}::timestamptz, ${cursor.id}::uuid)`);

    const result = await sql<AuditRow>`
      select a.id, to_jsonb(a.created_at) #>> '{}' as at, a.action, a.entity, a.entity_id, a.source, a.reason, a.request_id,
             a.actor_user_id, up.display_name as actor,
             case when a.entity = 'membership' and a.entity_id ~ '^[0-9a-f-]{36}$' then (
               select sp.display_name from tenant_memberships tm join user_profiles sp on sp.user_id = tm.user_id
                where tm.tenant_id = a.tenant_id and tm.id = a.entity_id::uuid)
             end as subject,
             a."before", a."after"
        from audit_log a
        left join user_profiles up on up.user_id = a.actor_user_id
       where ${sql.join(conditions, sql` and `)}
       order by ${chronological ? sql`a.created_at asc, a.id asc` : sql`a.created_at desc, a.id desc`}
       limit ${limit}
    `.execute(trx);
    return result.rows.map((row) => redactRow(row, canSeePersonalData));
  }
}
