import {
  BadRequestException, ConflictException, Injectable, InternalServerErrorException,
  NotFoundException, UnprocessableEntityException,
} from "@nestjs/common";
import { createHash } from "node:crypto";
import { Kysely, sql } from "kysely";
import { AuditService } from "../../common/audit/audit.service";
import { Database, TenantTransactions } from "../../common/database/database.module";
import { pageResponse, parsePagination } from "../../common/http/pagination";
import { AttachmentsService } from "../attachments/attachments.service";
import { CreateExpenseDto, ExpenseQueryDto, UpdateExpenseDto, VoidExpenseDto } from "./expenses.dto";

export interface ExpenseItem {
  id: string;
  description: string | null;
  amount: string;
  occurredOn: string;
  category: { id: string; description: string } | null;
  /** Null em despesas antigas, lançadas antes do campo existir ("não informado"). */
  paymentMethod: { id: string; description: string; kind: string } | null;
  notes: string | null;
  status: "ACTIVE" | "VOIDED";
  origin: "MANUAL" | "PAYABLE";
  voidReason: string | null;
  attachmentsCount: number;
  isMonthClosed: boolean;
  version: number;
}

export interface ExpenseDetail extends ExpenseItem {
  attachments: { id: string; name: string; mimeType: string | null; sizeBytes: number | null }[];
  payment: {
    id: string; occurrenceId: string; payableId: string; status: string;
    paidAt: string; paidAmount: string; dueDate: string | null;
    payableDescription: string | null;
  } | null;
  createdBy: { id: string; name: string | null } | null;
}

interface ExpenseRow {
  id: string;
  description: string | null;
  amount: string;
  occurred_on: string;
  category_id: string | null;
  payment_method_id: string | null;
  notes: string | null;
  status: string;
  origin: string;
  version: number;
}

const item = sql`jsonb_build_object(
  'id', e.id, 'description', e.description, 'amount', e.amount::text,
  'occurredOn', to_char(e.occurred_on, 'YYYY-MM-DD'),
  'category', case when ec.id is null then null
    else jsonb_build_object('id', ec.id, 'description', ec.description) end,
  'paymentMethod', (select jsonb_build_object('id', pm.id, 'description', pm.description, 'kind', e.kind_snapshot)
    from payment_methods pm where pm.tenant_id = e.tenant_id and pm.id = e.payment_method_id),
  'notes', e.notes, 'status', e.status, 'origin', e.origin, 'voidReason', e.void_reason,
  'attachmentsCount', (select count(*) from attachments a where a.tenant_id = e.tenant_id
                        and a.expense_id = e.id and a.status = 'CONFIRMED'),
  'isMonthClosed', v2_is_month_closed(e.tenant_id, e.occurred_on),
  'version', e.version
)`;

/** Meio de pagamento (flow EXPENSE) ativo da igreja; compartilhado com o pagamento de contas a pagar. */
export async function validatePaymentMethod(trx: Kysely<Database>, tenantId: string, id: string): Promise<void> {
  const result = await sql<{ id: string }>`
    select id from payment_methods
     where tenant_id = ${tenantId}::uuid and id = ${id}::uuid and flow = 'EXPENSE' and active for share
  `.execute(trx);
  if (!result.rows[0]) {
    throw new UnprocessableEntityException({ code: "INVALID_REFERENCE", detail: "Meio de pagamento inválido ou inativo." });
  }
}

@Injectable()
export class ExpensesService {
  constructor(
    private readonly transactions: TenantTransactions,
    private readonly audit: AuditService,
    private readonly attachments: AttachmentsService,
  ) {}

  list(tenantId: string, userId: string, query: ExpenseQueryDto) {
    const pagination = parsePagination({ ...query }, ["date", "amount", "description", "category"]);
    const columns = {
      date: "f.occurred_on", amount: "f.amount", description: "f.description", category: "f.category_name",
    } as const;
    const direction = pagination.order === "asc" ? "asc" : "desc";
    const order = sql.raw(`${columns[query.sort ?? "date"]} ${direction} nulls last, f.id ${direction}`);
    return this.transactions.withTenantTx({ tenantId, userId }, async (trx) => {
      const result = await sql<{ data: ExpenseItem[]; total: string; active_count: string; active_amount: string }>`
        with filtered as (
          select e.id, e.description, e.occurred_on, e.amount, e.status,
                 ec.description as category_name, ${item} as item
            from expenses e
            left join expense_categories ec on ec.tenant_id = e.tenant_id and ec.id = e.category_id
           where e.tenant_id = ${tenantId}::uuid
             and (${query.categoryId ?? null}::uuid is null or e.category_id = ${query.categoryId ?? null}::uuid)
             and (${query.origin ?? null}::text is null or e.origin = ${query.origin ?? null}::text)
             and (${query.from ?? null}::date is null or e.occurred_on >= ${query.from ?? null}::date)
             and (${query.to ?? null}::date is null or e.occurred_on <= ${query.to ?? null}::date)
             and (${query.q || null}::text is null or app_norm(e.description) like '%' || app_norm(${query.q || null}::text) || '%')
             and (${query.status ?? "ACTIVE"} = 'ALL' or e.status = ${query.status ?? "ACTIVE"})
        ),
        paged as (
          select f.item, row_number() over (order by ${order}) as ordinal
            from filtered f order by ${order} limit ${pagination.pageSize} offset ${pagination.offset}
        )
        select (select coalesce(jsonb_agg(item order by ordinal), '[]'::jsonb) from paged) as data,
               count(*)::text as total,
               count(*) filter (where status = 'ACTIVE')::text as active_count,
               coalesce(sum(amount) filter (where status = 'ACTIVE'), 0.00)::text as active_amount
          from filtered
      `.execute(trx);
      const row = result.rows[0];
      if (!row) throw new InternalServerErrorException({ code: "INTERNAL" });
      return pageResponse(row.data, Number(row.total), pagination, {
        amount: row.active_amount, count: Number(row.active_count),
      });
    });
  }

  get(tenantId: string, userId: string, expenseId: string) {
    return this.transactions.withTenantTx({ tenantId, userId }, (trx) => this.findDetail(trx, tenantId, expenseId));
  }

  async create(tenantId: string, userId: string, keyHeader: string | undefined, payload: CreateExpenseDto) {
    const key = keyHeader?.trim();
    if (!key) throw new BadRequestException({ code: "IDEMPOTENCY_KEY_REQUIRED" });
    if (key.length > 200) throw new BadRequestException({ code: "VALIDATION_ERROR" });
    const hash = createHash("sha256").update(JSON.stringify([
      "POST /expenses", userId, payload.description, payload.amount, payload.occurredOn,
      payload.categoryId, payload.paymentMethodId, payload.notes ?? null, payload.attachmentIds ?? [],
    ])).digest("hex");
    return this.transactions.withTenantTx({ tenantId, userId }, async (trx) => {
      const reserved = await sql<{ key: string }>`
        insert into idempotency_keys (tenant_id, key, request_hash)
        values (${tenantId}::uuid, ${key}, ${hash})
        on conflict (tenant_id, key) do nothing returning key
      `.execute(trx);
      if (!reserved.rows.length) {
        const existing = await sql<{ request_hash: string; status_code: number | null; response: ExpenseDetail | null }>`
          select request_hash, status_code, response from idempotency_keys
           where tenant_id = ${tenantId}::uuid and key = ${key}
        `.execute(trx);
        const saved = existing.rows[0];
        if (!saved) throw new ConflictException({ code: "IDEMPOTENCY_IN_PROGRESS" });
        if (saved.request_hash !== hash) throw new UnprocessableEntityException({ code: "IDEMPOTENCY_KEY_REUSED" });
        if (saved.status_code === null) throw new ConflictException({ code: "IDEMPOTENCY_IN_PROGRESS" });
        if (saved.status_code !== 201 || !saved.response) throw new InternalServerErrorException({ code: "INTERNAL" });
        return saved.response;
      }
      this.assertPositive(payload.amount);
      await this.validateCategory(trx, tenantId, payload.categoryId);
      await validatePaymentMethod(trx, tenantId, payload.paymentMethodId);
      await this.validateDate(trx, tenantId, payload.occurredOn);
      const result = await sql<{ id: string }>`
        insert into expenses (tenant_id, description, amount, occurred_on, category_id, payment_method_id, notes, origin, created_by)
        values (${tenantId}::uuid, ${payload.description}, ${payload.amount}::numeric, ${payload.occurredOn}::date,
                ${payload.categoryId}::uuid, ${payload.paymentMethodId}::uuid, ${payload.notes ?? null}, 'MANUAL', ${userId}::uuid)
        returning id
      `.execute(trx);
      const id = result.rows[0]?.id;
      if (!id) throw new InternalServerErrorException({ code: "INTERNAL" });
      await this.attachments.confirmExpenseAttachments(trx, tenantId, userId, id, payload.attachmentIds ?? []);
      const response = await this.findDetail(trx, tenantId, id);
      await this.audit.record(trx, { action: "EXPENSE_CREATED", entity: "expense", entityId: id, after: response });
      await sql`
        update idempotency_keys set status_code = 201, response = ${JSON.stringify(response)}::jsonb
         where tenant_id = ${tenantId}::uuid and key = ${key}
      `.execute(trx);
      return response;
    });
  }

  async update(tenantId: string, userId: string, id: string, payload: UpdateExpenseDto) {
    return this.transactions.withTenantTx({ tenantId, userId }, async (trx) => {
      const row = await this.lockExpense(trx, tenantId, id, payload.version);
      const before = await this.findDetail(trx, tenantId, id);
      const amount = payload.amount ?? row.amount;
      this.assertPositive(amount);
      const categoryId = payload.categoryId ?? row.category_id;
      const paymentMethodId = payload.paymentMethodId ?? row.payment_method_id;
      if (before.isMonthClosed) {
        if (payload.amount !== undefined) {
          const result = await sql<{ changed: boolean }>`
            select ${payload.amount}::numeric is distinct from ${row.amount}::numeric as changed
          `.execute(trx);
          if (!result.rows[0]) throw new InternalServerErrorException({ code: "INTERNAL" });
          if (result.rows[0].changed) throw new ConflictException({ code: "MONTH_CLOSED" });
        }
        if ((payload.occurredOn !== undefined && payload.occurredOn !== row.occurred_on) ||
            (payload.categoryId !== undefined && payload.categoryId !== row.category_id) ||
            (payload.paymentMethodId !== undefined && payload.paymentMethodId !== row.payment_method_id)) {
          throw new ConflictException({ code: "MONTH_CLOSED" });
        }
      } else {
        if (!categoryId) throw new UnprocessableEntityException({ code: "INVALID_REFERENCE", detail: "Informe uma categoria ativa." });
        await this.validateCategory(trx, tenantId, categoryId);
        // Só valida quando o meio muda: uma despesa pode manter um meio que foi inativado depois.
        if (payload.paymentMethodId !== undefined && payload.paymentMethodId !== row.payment_method_id) {
          await validatePaymentMethod(trx, tenantId, payload.paymentMethodId);
        }
        await this.validateDate(trx, tenantId, payload.occurredOn ?? row.occurred_on);
        await this.assertOpen(trx, tenantId, row.occurred_on);
      }
      const updated = await sql<{ id: string }>`
        update expenses set description = ${payload.description ?? row.description}, amount = ${amount}::numeric,
          occurred_on = ${payload.occurredOn ?? row.occurred_on}::date, category_id = ${categoryId}::uuid,
          payment_method_id = ${paymentMethodId}::uuid,
          notes = ${payload.notes !== undefined ? payload.notes : row.notes}
         where tenant_id = ${tenantId}::uuid and id = ${id}::uuid and version = ${payload.version}
        returning id
      `.execute(trx);
      if (!updated.rows[0]) throw new ConflictException({ code: "STALE_VERSION" });
      await this.attachments.confirmExpenseAttachments(trx, tenantId, userId, id, payload.attachmentIds ?? []);
      const after = await this.findDetail(trx, tenantId, id);
      await this.audit.record(trx, { action: "EXPENSE_UPDATED", entity: "expense", entityId: id, before, after });
      return after;
    });
  }

  async void(tenantId: string, userId: string, id: string, payload: VoidExpenseDto) {
    return this.transactions.withTenantTx({ tenantId, userId }, async (trx) => {
      const row = await this.lockExpense(trx, tenantId, id, payload.version);
      await this.assertOpen(trx, tenantId, row.occurred_on);
      const before = await this.findDetail(trx, tenantId, id);
      const voided = await sql<{ id: string }>`
        update expenses set status = 'VOIDED', voided_at = now(), voided_by = ${userId}::uuid, void_reason = ${payload.reason}
         where tenant_id = ${tenantId}::uuid and id = ${id}::uuid and version = ${payload.version}
        returning id
      `.execute(trx);
      if (!voided.rows[0]) throw new ConflictException({ code: "STALE_VERSION" });
      const after = await this.findDetail(trx, tenantId, id);
      await this.audit.record(trx, { action: "EXPENSE_VOIDED", entity: "expense", entityId: id, before, after, reason: payload.reason });
      return after;
    });
  }

  private async lockExpense(trx: Kysely<Database>, tenantId: string, id: string, version: number): Promise<ExpenseRow> {
    const result = await sql<ExpenseRow>`
      select id, description, amount::text, to_char(occurred_on, 'YYYY-MM-DD') as occurred_on,
             category_id, payment_method_id, notes, status, origin, version
        from expenses where tenant_id = ${tenantId}::uuid and id = ${id}::uuid for update
    `.execute(trx);
    const row = result.rows[0];
    if (!row) throw new NotFoundException({ code: "EXPENSE_NOT_FOUND" });
    if (row.origin === "PAYABLE") throw new ConflictException({ code: "EXPENSE_FROM_PAYABLE" });
    if (row.status !== "ACTIVE") throw new ConflictException({ code: "EXPENSE_VOIDED" });
    if (row.version !== version) throw new ConflictException({ code: "STALE_VERSION" });
    return row;
  }

  private async findDetail(trx: Kysely<Database>, tenantId: string, id: string): Promise<ExpenseDetail> {
    const result = await sql<{ item: ExpenseDetail }>`
      select ${item} || jsonb_build_object(
        'attachments', (select coalesce(jsonb_agg(jsonb_build_object(
          'id', a.id, 'name', a.name, 'mimeType', a.mime_type, 'sizeBytes', a.size_bytes
        ) order by a.created_at, a.id), '[]'::jsonb)
          from attachments a where a.tenant_id = e.tenant_id and a.expense_id = e.id and a.status = 'CONFIRMED'),
        'payment', (select jsonb_build_object(
          'id', p.id, 'occurrenceId', o.id, 'payableId', o.payable_id, 'status', p.status,
          'paidAt', to_char(p.paid_at, 'YYYY-MM-DD'), 'paidAmount', p.paid_amount::text,
          'dueDate', to_char(o.due_date, 'YYYY-MM-DD'), 'payableDescription', coalesce(o.description_snapshot, payable.description)
        ) from payments p join payable_occurrences o on o.tenant_id = p.tenant_id and o.id = p.occurrence_id
          join payables payable on payable.tenant_id = o.tenant_id and payable.id = o.payable_id
          where p.tenant_id = e.tenant_id and p.expense_id = e.id
          order by (p.status = 'ACTIVE') desc, p.created_at desc, p.id limit 1),
        'createdBy', case when e.created_by is null then null
          else jsonb_build_object('id', e.created_by, 'name', up.display_name) end
      ) as item
        from expenses e
        left join expense_categories ec on ec.tenant_id = e.tenant_id and ec.id = e.category_id
        left join user_profiles up on up.user_id = e.created_by
       where e.tenant_id = ${tenantId}::uuid and e.id = ${id}::uuid
    `.execute(trx);
    if (!result.rows[0]) throw new NotFoundException({ code: "EXPENSE_NOT_FOUND" });
    return result.rows[0].item;
  }

  private assertPositive(amount: string): void {
    if (!/[1-9]/.test(amount)) throw new UnprocessableEntityException({ code: "INVALID_AMOUNT", detail: "O valor deve ser positivo." });
  }

  private async validateCategory(trx: Kysely<Database>, tenantId: string, id: string): Promise<void> {
    const result = await sql<{ id: string }>`
      select id from expense_categories where tenant_id = ${tenantId}::uuid and id = ${id}::uuid and active for share
    `.execute(trx);
    if (!result.rows[0]) throw new UnprocessableEntityException({ code: "INVALID_REFERENCE", detail: "Categoria inválida ou inativa." });
  }

  private async validateDate(trx: Kysely<Database>, tenantId: string, date: string): Promise<void> {
    const result = await sql<{ allow_future_dates: boolean; today: string }>`
      select s.allow_future_dates, to_char(now() at time zone t.timezone, 'YYYY-MM-DD') as today
        from tenants t join tenant_settings s on s.tenant_id = t.id where t.id = ${tenantId}::uuid
    `.execute(trx);
    const config = result.rows[0];
    if (!config) throw new InternalServerErrorException({ code: "INTERNAL" });
    if (!config.allow_future_dates && date > config.today) throw new UnprocessableEntityException({ code: "FUTURE_DATE_NOT_ALLOWED" });
    await this.assertOpen(trx, tenantId, date);
  }

  private async assertOpen(trx: Kysely<Database>, tenantId: string, date: string): Promise<void> {
    const result = await sql<{ closed: boolean }>`
      select v2_is_month_closed(${tenantId}::uuid, ${date}::date) as closed
    `.execute(trx);
    if (!result.rows[0]) throw new InternalServerErrorException({ code: "INTERNAL" });
    if (result.rows[0].closed) throw new ConflictException({ code: "MONTH_CLOSED" });
  }
}
