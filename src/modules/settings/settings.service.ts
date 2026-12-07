import { ConflictException, Injectable, NotFoundException } from "@nestjs/common";
import { Kysely, sql } from "kysely";
import { AuditService } from "../../common/audit/audit.service";
import { Database, TenantTransactions } from "../../common/database/database.module";
import { CancelRequestDto, TenantSettingsDto, TenantUpdateDto } from "../tenant/tenant.dto";
import {
  ACCESS_MODULE_KEYS, AccessLevel, AccessModuleKey, CONFIGURABLE_ROLES, RoleAccessOverrides,
  defaultLevel, effectiveLevel, moduleHasWrite, overridesFromRows,
} from "../../common/authorization/role-access";
import { RoleAccessDto } from "./role-access.dto";

type AccessMatrix = Record<string, Record<AccessModuleKey, AccessLevel>>;
export interface RoleAccessView {
  roles: string[];
  modules: { key: AccessModuleKey; hasWrite: boolean }[];
  /** Nível em vigor nesta igreja */
  access: AccessMatrix;
  /** Padrão do sistema, para mostrar o que foi alterado e restaurar */
  defaults: AccessMatrix;
}

export interface CancelRequest { requestedAt: string; reason: string; requestedBy: string | null }
/** Dados do cabeçalho dos documentos (RN-1.8) */
export interface Letterhead {
  zipCode: string | null; street: string | null; number: string | null; complement: string | null;
  neighborhood: string | null; city: string | null; state: string | null;
  pastorName: string | null; phone: string | null; email: string | null;
}
/** Campo da API → coluna de `tenants` */
const LETTERHEAD_COLUMNS = {
  zipCode: "address_zip_code", street: "address_street", number: "address_number", complement: "address_complement",
  neighborhood: "address_neighborhood", city: "address_city", state: "address_state",
  pastorName: "pastor_name", phone: "phone", email: "email",
} as const satisfies Record<keyof Letterhead, string>;
export interface TenantInfo extends Letterhead { name: string; document: string | null; timezone: string; cancelRequest: CancelRequest | null }
export interface Preferences {
  weekStartsOn: number;
  allowFutureDates: boolean;
  payableWindowDays: number;
  payableAlertDays: number;
  requirePaymentReceipt: boolean;
  attachmentMaxMb: number;
  attachmentMaxFiles: number;
  cascadeReopen: boolean;
}

@Injectable()
export class SettingsService {
  constructor(private readonly transactions: TenantTransactions, private readonly audit: AuditService) {}

  getTenant(tenantId: string, userId: string) {
    return this.transactions.withTenantTx({ tenantId, userId }, (trx) => this.findTenant(trx, tenantId));
  }

  updateTenant(tenantId: string, userId: string, body: TenantUpdateDto) {
    return this.transactions.withTenantTx({ tenantId, userId }, async (trx) => {
      const before = await this.findTenant(trx, tenantId, true);
      await sql`
        update tenants set name = ${body.name ?? before.name},
          document = ${body.document !== undefined ? body.document : before.document},
          ${sql.join((Object.keys(LETTERHEAD_COLUMNS) as (keyof Letterhead)[]).map((key) =>
            sql`${sql.ref(LETTERHEAD_COLUMNS[key])} = ${body[key] !== undefined ? body[key] : before[key]}`))},
          timezone = 'America/Sao_Paulo'
         where id = ${tenantId}::uuid
      `.execute(trx);
      const after = await this.findTenant(trx, tenantId);
      await this.audit.record(trx, { action: "TENANT_UPDATED", entity: "tenant", entityId: tenantId, before, after });
      return after;
    });
  }

  /** Registra o pedido de cancelamento no cadastro da igreja; a plataforma o vê na grade de igrejas. */
  requestCancellation(tenantId: string, userId: string, body: CancelRequestDto) {
    return this.transactions.withTenantTx({ tenantId, userId }, async (trx) => {
      const before = await this.findTenant(trx, tenantId, true);
      if (before.cancelRequest) {
        throw new ConflictException({ code: "CANCEL_ALREADY_REQUESTED", detail: "Já existe um pedido de cancelamento registrado." });
      }
      await sql`
        update tenants set cancel_requested_at = now(), cancel_request_reason = ${body.reason},
          cancel_requested_by = ${userId}::uuid
         where id = ${tenantId}::uuid
      `.execute(trx);
      const after = await this.findTenant(trx, tenantId);
      await this.audit.record(trx, {
        action: "TENANT_CANCEL_REQUESTED", entity: "tenant", entityId: tenantId,
        before: { cancelRequest: null }, after: { cancelRequest: after.cancelRequest },
      });
      return after;
    });
  }

  /** Retira o pedido de cancelamento enquanto a plataforma não o processou. */
  withdrawCancellation(tenantId: string, userId: string) {
    return this.transactions.withTenantTx({ tenantId, userId }, async (trx) => {
      const before = await this.findTenant(trx, tenantId, true);
      if (!before.cancelRequest) {
        throw new ConflictException({ code: "CANCEL_NOT_REQUESTED", detail: "Não há pedido de cancelamento registrado." });
      }
      await sql`
        update tenants set cancel_requested_at = null, cancel_request_reason = null, cancel_requested_by = null
         where id = ${tenantId}::uuid
      `.execute(trx);
      const after = await this.findTenant(trx, tenantId);
      await this.audit.record(trx, {
        action: "TENANT_CANCEL_REQUEST_WITHDRAWN", entity: "tenant", entityId: tenantId,
        before: { cancelRequest: before.cancelRequest }, after: { cancelRequest: null },
      });
      return after;
    });
  }

  getRoleAccess(tenantId: string, userId: string): Promise<RoleAccessView> {
    return this.transactions.withTenantTx({ tenantId, userId }, async (trx) => this.roleAccessView(await this.findRoleAccess(trx, tenantId)));
  }

  /** Grava só o que difere do padrão; o restante volta ao padrão. Vale na próxima requisição de cada usuário. */
  updateRoleAccess(tenantId: string, userId: string, body: RoleAccessDto): Promise<RoleAccessView> {
    return this.transactions.withTenantTx({ tenantId, userId }, async (trx) => {
      // serializa gravações concorrentes da mesma igreja
      await sql`select 1 from tenant_settings where tenant_id = ${tenantId}::uuid for update`.execute(trx);
      const before = this.roleAccessView(await this.findRoleAccess(trx, tenantId)).access;
      const rows: { role: string; module: AccessModuleKey; level: AccessLevel }[] = [];
      for (const role of CONFIGURABLE_ROLES) {
        for (const key of ACCESS_MODULE_KEYS) {
          const chosen = body.access[role]?.[key];
          if (chosen && chosen !== defaultLevel(role, key)) rows.push({ role, module: key, level: chosen });
        }
      }
      await sql`delete from tenant_role_access where tenant_id = ${tenantId}::uuid`.execute(trx);
      for (const row of rows) {
        await sql`
          insert into tenant_role_access (tenant_id, role, module, level, updated_by)
          values (${tenantId}::uuid, ${row.role}, ${row.module}, ${row.level}, ${userId}::uuid)
        `.execute(trx);
      }
      const view = this.roleAccessView(await this.findRoleAccess(trx, tenantId));
      await this.audit.record(trx, {
        action: "TENANT_ROLE_ACCESS_UPDATED", entity: "tenant_settings", entityId: tenantId,
        before: { access: before }, after: { access: view.access },
      });
      return view;
    });
  }

  private async findRoleAccess(trx: Kysely<Database>, tenantId: string): Promise<RoleAccessOverrides> {
    const result = await sql<{ role: string; module: string; level: string }>`
      select role, module, level from tenant_role_access where tenant_id = ${tenantId}::uuid
    `.execute(trx);
    return overridesFromRows(result.rows);
  }

  private roleAccessView(overrides: RoleAccessOverrides): RoleAccessView {
    const matrix = (pick: (role: string, key: AccessModuleKey) => AccessLevel): AccessMatrix =>
      Object.fromEntries(CONFIGURABLE_ROLES.map((role) => [role,
        Object.fromEntries(ACCESS_MODULE_KEYS.map((key) => [key, pick(role, key)])) as Record<AccessModuleKey, AccessLevel>]));
    return {
      roles: [...CONFIGURABLE_ROLES],
      modules: ACCESS_MODULE_KEYS.map((key) => ({ key, hasWrite: moduleHasWrite(key) })),
      access: matrix((role, key) => effectiveLevel(role, key, overrides)),
      defaults: matrix((role, key) => defaultLevel(role, key)),
    };
  }

  getPreferences(tenantId: string, userId: string) {
    return this.transactions.withTenantTx({ tenantId, userId }, (trx) => this.findPreferences(trx, tenantId));
  }

  updatePreferences(tenantId: string, userId: string, body: TenantSettingsDto) {
    return this.transactions.withTenantTx({ tenantId, userId }, async (trx) => {
      const before = await this.findPreferences(trx, tenantId, true);
      await sql`
        update tenant_settings set
          week_starts_on = ${body.weekStartsOn ?? before.weekStartsOn},
          allow_future_dates = ${body.allowFutureDates ?? before.allowFutureDates},
          payable_window_days = ${body.payableWindowDays ?? before.payableWindowDays},
          payable_alert_days = ${body.payableAlertDays ?? before.payableAlertDays},
          require_payment_receipt = ${body.requirePaymentReceipt ?? before.requirePaymentReceipt},
          attachment_max_mb = ${body.attachmentMaxMb ?? before.attachmentMaxMb},
          attachment_max_files = ${body.attachmentMaxFiles ?? before.attachmentMaxFiles},
          cascade_reopen = ${body.cascadeReopen ?? before.cascadeReopen}, updated_at = now()
         where tenant_id = ${tenantId}::uuid
      `.execute(trx);
      const after = await this.findPreferences(trx, tenantId);
      await this.audit.record(trx, { action: "TENANT_SETTINGS_UPDATED", entity: "tenant_settings", entityId: tenantId, before, after });
      return after;
    });
  }

  private async findTenant(trx: Kysely<Database>, tenantId: string, lock = false): Promise<TenantInfo> {
    const result = await sql<{
      name: string; document: string | null; timezone: string;
      address_zip_code: string | null; address_street: string | null; address_number: string | null;
      address_complement: string | null; address_neighborhood: string | null; address_city: string | null;
      address_state: string | null; pastor_name: string | null; phone: string | null; email: string | null;
      cancel_requested_at: Date | string | null; cancel_request_reason: string | null; cancel_requested_by_name: string | null;
    }>`
      select t.name, t.document, t.timezone, t.address_zip_code, t.address_street, t.address_number,
             t.address_complement, t.address_neighborhood, t.address_city, t.address_state,
             t.pastor_name, t.phone, t.email, t.cancel_requested_at, t.cancel_request_reason,
             (select coalesce(up.display_name, '') from user_profiles up where up.user_id = t.cancel_requested_by) as cancel_requested_by_name
        from tenants t where t.id = ${tenantId}::uuid ${lock ? sql`for update of t` : sql``}
    `.execute(trx);
    const row = result.rows[0];
    if (!row) throw new NotFoundException({ code: "NOT_FOUND" });
    return {
      name: row.name, document: row.document, timezone: row.timezone,
      ...(Object.fromEntries(Object.entries(LETTERHEAD_COLUMNS).map(([key, column]) => [key, row[column]])) as unknown as Letterhead),
      cancelRequest: row.cancel_requested_at && row.cancel_request_reason
        ? {
            requestedAt: new Date(row.cancel_requested_at).toISOString(),
            reason: row.cancel_request_reason,
            requestedBy: row.cancel_requested_by_name || null,
          }
        : null,
    };
  }

  private async findPreferences(trx: Kysely<Database>, tenantId: string, lock = false): Promise<Preferences> {
    const result = await sql<{ item: Preferences }>`
      select jsonb_build_object(
        'weekStartsOn', week_starts_on, 'allowFutureDates', allow_future_dates,
        'payableWindowDays', payable_window_days, 'payableAlertDays', payable_alert_days,
        'requirePaymentReceipt', require_payment_receipt,
        'attachmentMaxMb', attachment_max_mb, 'attachmentMaxFiles', attachment_max_files,
        'cascadeReopen', cascade_reopen
      ) as item from tenant_settings where tenant_id = ${tenantId}::uuid ${lock ? sql`for update` : sql``}
    `.execute(trx);
    if (!result.rows[0]) throw new NotFoundException({ code: "NOT_FOUND" });
    return result.rows[0].item;
  }
}
