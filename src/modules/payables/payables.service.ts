import { BadRequestException, ConflictException, Injectable, InternalServerErrorException, NotFoundException, UnprocessableEntityException } from "@nestjs/common";
import { createHash } from "node:crypto";
import { Kysely, sql } from "kysely";
import { AuditService } from "../../common/audit/audit.service";
import { Database, TenantTransactions } from "../../common/database/database.module";
import { pageResponse, parsePagination } from "../../common/http/pagination";
import { AttachmentsService } from "../attachments/attachments.service";
import { validatePaymentMethod } from "../expenses/expenses.service";
import { CreatePayableDto, CreatePaymentDto, OccurrenceQueryDto, PayablePreviewDto, PayableQueryDto, PayableReasonDto, PayableStateDto, PaymentQueryDto, UpdatePayableDto } from "./payables.dto";
import { OccurrencesService } from "./occurrences.service";

type JsonObject = Record<string, unknown>;
interface PayableRow { id: string; type: "MONTHLY" | "ONCE"; active: boolean; version: number }
interface OccurrenceRow {
  id: string; payable_id: string; status: string; description_snapshot: string | null;
}

const payableItem = sql`jsonb_build_object(
  'id', p.id, 'description', p.description, 'type', p.type, 'categoryId', p.category_id,
  'category', case when c.id is null then null else jsonb_build_object('id', c.id, 'description', c.description) end,
  'amount', p.amount::text, 'dueDay', p.due_day, 'dueDate', to_char(p.due_date, 'YYYY-MM-DD'),
  'startDate', to_char(p.start_date, 'YYYY-MM-DD'), 'endDate', to_char(p.end_date, 'YYYY-MM-DD'),
  'notes', p.notes, 'active', p.active, 'version', p.version,
  'attachments', (select coalesce(jsonb_agg(jsonb_build_object('id', a.id, 'name', a.name, 'mimeType', a.mime_type, 'sizeBytes', a.size_bytes)
    order by a.created_at, a.id), '[]'::jsonb) from attachments a where a.tenant_id = p.tenant_id
    and a.payable_id = p.id and a.status = 'CONFIRMED')
)`;
const occurrenceItem = sql`jsonb_build_object(
  'id', o.id, 'payableId', o.payable_id, 'description', coalesce(o.description_snapshot, p.description),
  'categoryId', coalesce(o.category_id_snapshot, p.category_id),
  'category', (select jsonb_build_object('id', c.id, 'description', c.description) from expense_categories c
    where c.tenant_id = o.tenant_id and c.id = coalesce(o.category_id_snapshot, p.category_id)),
  'notes', o.notes_snapshot, 'year', o.competence_year, 'month', o.competence_month,
  'dueDate', to_char(o.due_date, 'YYYY-MM-DD'), 'amount', o.amount::text, 'status', o.status,
  'cancelReason', o.cancel_reason,
  'paymentId', (select pm.id from payments pm where pm.tenant_id = o.tenant_id
    and pm.occurrence_id = o.id and pm.status = 'ACTIVE' limit 1)
)`;
const paymentItem = sql`jsonb_build_object(
  'id', pm.id, 'occurrenceId', pm.occurrence_id, 'payableId', o.payable_id, 'expenseId', pm.expense_id,
  'paidAt', to_char(pm.paid_at, 'YYYY-MM-DD'), 'amount', pm.paid_amount::text,
  'categoryId', e.category_id,
  'paymentMethod', (select jsonb_build_object('id', m.id, 'description', m.description, 'kind', e.kind_snapshot)
    from payment_methods m where m.tenant_id = e.tenant_id and m.id = e.payment_method_id),
  'notes', pm.notes, 'status', pm.status,
  'reversedAt', pm.reversed_at, 'reverseReason', pm.reverse_reason,
  'isMonthClosed', v2_is_month_closed(pm.tenant_id, pm.paid_at),
  'attachments', (select coalesce(jsonb_agg(jsonb_build_object('id', a.id, 'name', a.name, 'mimeType', a.mime_type, 'sizeBytes', a.size_bytes)
    order by a.created_at, a.id), '[]'::jsonb) from attachments a where a.tenant_id = pm.tenant_id
    and a.expense_id = pm.expense_id and a.purpose = 'PAYMENT' and a.status = 'CONFIRMED')
)`;

@Injectable()
export class PayablesService {
  constructor(
    private readonly transactions: TenantTransactions,
    private readonly audit: AuditService,
    private readonly attachments: AttachmentsService,
    private readonly occurrences: OccurrencesService,
  ) {}

  settings(tenantId: string, userId: string) {
    return this.transactions.withTenantTx({ tenantId, userId }, async (trx) => {
      const result = await sql<{ require_payment_receipt: boolean; attachment_max_mb: number; attachment_max_files: number }>`
        select require_payment_receipt, attachment_max_mb, attachment_max_files
        from tenant_settings where tenant_id = ${tenantId}::uuid
      `.execute(trx);
      const row = result.rows[0];
      if (!row) throw new InternalServerErrorException({ code: "INTERNAL" });
      return { requirePaymentReceipt: row.require_payment_receipt, attachmentMaxMb: row.attachment_max_mb, attachmentMaxFiles: row.attachment_max_files };
    });
  }

  preview(tenantId: string, userId: string, body: PayablePreviewDto) {
    return this.transactions.withTenantTx({ tenantId, userId }, async (trx) => {
      const result = await sql<{ year: number; month: number; due_date: string }>`
        with calendar as (
          select greatest((now() at time zone timezone)::date, ${body.startDate}::date) as first_day
          from tenants where id = ${tenantId}::uuid
        ), candidates as (
          select least((m.month_start + interval '1 month - 1 day')::date,
            m.month_start::date + (${body.dueDay} - 1)) as due_date, c.first_day
          from calendar c cross join lateral generate_series(date_trunc('month', c.first_day),
            date_trunc('month', c.first_day) + interval '4 months', interval '1 month') as m(month_start)
        )
        select extract(year from due_date)::int as year, extract(month from due_date)::int as month,
          to_char(due_date, 'YYYY-MM-DD') as due_date
        from candidates where due_date >= first_day and (${body.endDate ?? null}::date is null or due_date <= ${body.endDate ?? null}::date)
        order by due_date limit 3
      `.execute(trx);
      return result.rows.map((row) => ({ year: row.year, month: row.month, dueDate: row.due_date }));
    });
  }

  list(tenantId: string, userId: string, query: PayableQueryDto) {
    const pagination = parsePagination({ ...query });
    return this.transactions.withTenantTx({ tenantId, userId }, async (trx) => {
      await this.occurrences.generate(trx, tenantId);
      const result = await sql<{ data: JsonObject[]; total: string }>`
        with filtered as (
          select p.id, p.description, ${payableItem} as item from payables p
          left join expense_categories c on c.tenant_id = p.tenant_id and c.id = p.category_id
          where p.tenant_id = ${tenantId}::uuid
            and (${query.active ?? "true"} = 'all' or p.active = (${query.active ?? "true"} = 'true'))
            and (${query.q || null}::text is null or app_norm(p.description) like '%' || app_norm(${query.q || null}::text) || '%')
        ), paged as (
          select item, row_number() over (order by description, id) as ordinal from filtered
          order by description, id limit ${pagination.pageSize} offset ${pagination.offset}
        )
        select (select coalesce(jsonb_agg(item order by ordinal), '[]'::jsonb) from paged) as data, count(*)::text as total from filtered
      `.execute(trx);
      const row = result.rows[0];
      if (!row) throw new InternalServerErrorException({ code: "INTERNAL" });
      return pageResponse(row.data, Number(row.total), pagination);
    });
  }

  get(tenantId: string, userId: string, id: string) {
    return this.transactions.withTenantTx({ tenantId, userId }, (trx) => this.findPayable(trx, tenantId, id));
  }

  create(tenantId: string, userId: string, key: string | undefined, body: CreatePayableDto) {
    return this.transactions.withTenantTx({ tenantId, userId }, (trx) =>
      this.idempotent(trx, tenantId, userId, key, "POST /payables", body, async () => {
        await this.validateCategory(trx, tenantId, body.categoryId);
        const inserted = await sql<{ id: string }>`
          insert into payables (tenant_id, description, category_id, amount, type, due_day, due_date, start_date, end_date, notes, generation_start_date)
          values (${tenantId}::uuid, ${body.description}, ${body.categoryId}::uuid, ${body.amount ?? null}::numeric,
            ${body.type}, ${body.dueDay ?? null}, ${body.dueDate ?? null}::date, ${body.startDate}::date,
            ${body.endDate ?? null}::date, ${body.notes ?? null}, ${body.startDate}::date) returning id
        `.execute(trx);
        const id = inserted.rows[0]?.id;
        if (!id) throw new InternalServerErrorException({ code: "INTERNAL" });
        await this.attachments.confirmPayableAttachments(trx, tenantId, userId, id, body.attachmentIds ?? []);
        await this.occurrences.generate(trx, tenantId);
        const after = await this.findPayable(trx, tenantId, id);
        await this.audit.record(trx, { action: "PAYABLE_CREATED", entity: "payable", entityId: id, after });
        return after;
      }));
  }

  update(tenantId: string, userId: string, id: string, body: UpdatePayableDto) {
    return this.transactions.withTenantTx({ tenantId, userId }, async (trx) => {
      await this.occurrences.generate(trx, tenantId);
      const row = await this.lockPayable(trx, tenantId, id, body.version);
      if (!row.active) throw new ConflictException({ code: "PAYABLE_INACTIVE" });
      if (row.type !== body.type) throw new UnprocessableEntityException({ code: "PAYABLE_TYPE_IMMUTABLE" });
      await this.validateCategory(trx, tenantId, body.categoryId);
      const before = await this.findPayable(trx, tenantId, id);
      await sql`
        update payables set description = ${body.description}, category_id = ${body.categoryId}::uuid,
          amount = ${body.amount ?? null}::numeric, due_day = ${body.dueDay ?? null},
          due_date = ${body.dueDate ?? null}::date, start_date = ${body.startDate}::date,
          end_date = ${body.endDate ?? null}::date, notes = ${body.notes ?? null},
          generation_start_date = greatest(coalesce(generation_start_date, ${body.startDate}::date), ${body.startDate}::date)
        where tenant_id = ${tenantId}::uuid and id = ${id}::uuid
      `.execute(trx);
      await sql`
        with new_dates as (
          select o.id, case when p.type = 'ONCE' then p.due_date
             else least((make_date(o.competence_year, o.competence_month, 1) + interval '1 month - 1 day')::date,
               make_date(o.competence_year, o.competence_month, 1) + (p.due_day - 1)) end as new_due,
            p.start_date, p.end_date, p.type, p.amount, p.description, p.category_id, p.notes
          from payable_occurrences o join payables p on p.tenant_id = o.tenant_id and p.id = o.payable_id
          join tenants t on t.id = o.tenant_id
          where o.tenant_id = ${tenantId}::uuid and o.payable_id = ${id}::uuid and o.status = 'OPEN'
            and o.due_date > (now() at time zone t.timezone)::date
        )
        update payable_occurrences o set
          status = case when n.new_due < n.start_date or (n.end_date is not null and n.new_due > n.end_date)
            then 'CANCELED' else 'OPEN' end,
          cancel_reason = case when n.new_due < n.start_date or (n.end_date is not null and n.new_due > n.end_date)
            then 'Alteração da conta' else null end,
          due_date = case when n.new_due < n.start_date or (n.end_date is not null and n.new_due > n.end_date)
            then o.due_date else n.new_due end,
          competence_year = case when n.type = 'ONCE' then extract(year from n.new_due)::int else o.competence_year end,
          competence_month = case when n.type = 'ONCE' then extract(month from n.new_due)::int else o.competence_month end,
          amount = case when n.new_due < n.start_date or (n.end_date is not null and n.new_due > n.end_date) then o.amount else n.amount end,
          description_snapshot = case when n.new_due < n.start_date or (n.end_date is not null and n.new_due > n.end_date) then o.description_snapshot else n.description end,
          category_id_snapshot = case when n.new_due < n.start_date or (n.end_date is not null and n.new_due > n.end_date) then o.category_id_snapshot else n.category_id end,
          notes_snapshot = case when n.new_due < n.start_date or (n.end_date is not null and n.new_due > n.end_date) then o.notes_snapshot else n.notes end
        from new_dates n where o.tenant_id = ${tenantId}::uuid and o.id = n.id and o.status = 'OPEN'
      `.execute(trx);
      await this.attachments.confirmPayableAttachments(trx, tenantId, userId, id, body.attachmentIds ?? []);
      await this.occurrences.generate(trx, tenantId);
      const after = await this.findPayable(trx, tenantId, id);
      await this.audit.record(trx, { action: "PAYABLE_UPDATED", entity: "payable", entityId: id, before, after });
      return after;
    });
  }

  setActive(tenantId: string, userId: string, id: string, body: PayableStateDto, active: boolean) {
    return this.transactions.withTenantTx({ tenantId, userId }, async (trx) => {
      await this.occurrences.generate(trx, tenantId);
      const row = await this.lockPayable(trx, tenantId, id, body.version);
      if (row.active === active) throw new ConflictException({ code: active ? "PAYABLE_ALREADY_ACTIVE" : "PAYABLE_INACTIVE" });
      const before = await this.findPayable(trx, tenantId, id);
      await sql`
        update payables p set active = ${active},
          generation_start_date = case when ${active} then greatest(coalesce(p.start_date, p.due_date),
            ((now() at time zone t.timezone)::date + 1)) else p.generation_start_date end
        from tenants t where p.tenant_id = ${tenantId}::uuid and p.id = ${id}::uuid and t.id = p.tenant_id
      `.execute(trx);
      if (!active) await sql`
        update payable_occurrences o set status = 'CANCELED', cancel_reason = 'Conta inativada'
        from tenants t where o.tenant_id = ${tenantId}::uuid and o.payable_id = ${id}::uuid
          and t.id = o.tenant_id and o.status = 'OPEN' and o.due_date > (now() at time zone t.timezone)::date
      `.execute(trx);
      if (active) await this.occurrences.generate(trx, tenantId);
      const after = await this.findPayable(trx, tenantId, id);
      await this.audit.record(trx, { action: active ? "PAYABLE_REACTIVATED" : "PAYABLE_DEACTIVATED", entity: "payable", entityId: id, before, after });
      return after;
    });
  }

  listOccurrences(tenantId: string, userId: string, query: OccurrenceQueryDto) {
    const pagination = parsePagination({ ...query });
    return this.transactions.withTenantTx({ tenantId, userId }, async (trx) => {
      await this.occurrences.generate(trx, tenantId, query.to ?? query.from);
      const result = await sql<{ data: JsonObject[]; total: string; open_count: string; open_amount: string; overdue_count: string }>`
        with filtered as (
          select o.id, o.due_date, o.status, o.amount, (now() at time zone t.timezone)::date as today,
            (${query.from ?? null}::date is not null or ${query.to ?? null}::date is not null
              or o.due_date < (date_trunc('month', now() at time zone t.timezone) + interval '1 month')::date) as in_summary,
            ${occurrenceItem} as item
          from payable_occurrences o join payables p on p.tenant_id = o.tenant_id and p.id = o.payable_id
          join tenants t on t.id = o.tenant_id
          where o.tenant_id = ${tenantId}::uuid
            and (${query.payableId ?? null}::uuid is null or o.payable_id = ${query.payableId ?? null}::uuid)
            and (${query.from ?? null}::date is null or o.due_date >= ${query.from ?? null}::date)
            and (${query.to ?? null}::date is null or o.due_date <= ${query.to ?? null}::date)
            and (${query.status ?? "OPEN"} = 'ALL' or o.status = ${query.status ?? "OPEN"})
        ), paged as (
          select item, row_number() over (order by due_date, id) as ordinal from filtered
          order by due_date, id limit ${pagination.pageSize} offset ${pagination.offset}
        )
        select (select coalesce(jsonb_agg(item order by ordinal), '[]'::jsonb) from paged) as data,
          count(*)::text as total, count(*) filter (where status = 'OPEN' and in_summary)::text as open_count,
          coalesce(sum(amount) filter (where status = 'OPEN' and in_summary), 0)::text as open_amount,
          count(*) filter (where status = 'OPEN' and in_summary and due_date < today)::text as overdue_count from filtered
      `.execute(trx);
      const row = result.rows[0];
      if (!row) throw new InternalServerErrorException({ code: "INTERNAL" });
      return pageResponse(row.data, Number(row.total), pagination, { openCount: Number(row.open_count), openAmount: row.open_amount, overdueCount: Number(row.overdue_count) });
    });
  }

  getOccurrence(tenantId: string, userId: string, id: string) {
    return this.transactions.withTenantTx({ tenantId, userId }, (trx) => this.findOccurrence(trx, tenantId, id));
  }

  cancelOccurrence(tenantId: string, userId: string, id: string, body: PayableReasonDto) {
    return this.transactions.withTenantTx({ tenantId, userId }, async (trx) => {
      const row = await this.lockOccurrence(trx, tenantId, id);
      if (row.status !== "OPEN") throw new ConflictException({ code: "OCCURRENCE_NOT_OPEN" });
      const before = await this.findOccurrence(trx, tenantId, id);
      await sql`update payable_occurrences set status = 'CANCELED', cancel_reason = ${body.reason} where tenant_id = ${tenantId}::uuid and id = ${id}::uuid`.execute(trx);
      const after = await this.findOccurrence(trx, tenantId, id);
      await this.audit.record(trx, { action: "PAYABLE_OCCURRENCE_CANCELED", entity: "payable_occurrence", entityId: id, before, after, reason: body.reason });
      return after;
    });
  }

  pay(tenantId: string, userId: string, id: string, key: string | undefined, body: CreatePaymentDto) {
    return this.transactions.withTenantTx({ tenantId, userId }, (trx) =>
      this.idempotent(trx, tenantId, userId, key, `POST /payable-occurrences/${id}/payments`, body, async () => {
        const occurrence = await this.lockOccurrence(trx, tenantId, id);
        if (occurrence.status !== "OPEN") throw new ConflictException({ code: occurrence.status === "PAID" ? "ALREADY_PAID" : "OCCURRENCE_NOT_OPEN" });
        await this.validateCategory(trx, tenantId, body.categoryId);
        await validatePaymentMethod(trx, tenantId, body.paymentMethodId);
        const configResult = await sql<{ require_payment_receipt: boolean; allow_future_dates: boolean; today: string; closed: boolean }>`
          select s.require_payment_receipt, s.allow_future_dates, to_char(now() at time zone t.timezone, 'YYYY-MM-DD') as today,
            v2_is_month_closed(t.id, ${body.paidAt}::date) as closed
          from tenants t join tenant_settings s on s.tenant_id = t.id where t.id = ${tenantId}::uuid for share of s
        `.execute(trx);
        const config = configResult.rows[0];
        if (!config) throw new InternalServerErrorException({ code: "INTERNAL" });
        if (config.closed) throw new ConflictException({ code: "MONTH_CLOSED" });
        if (!config.allow_future_dates && body.paidAt > config.today) throw new UnprocessableEntityException({ code: "FUTURE_DATE_NOT_ALLOWED" });
        if (config.require_payment_receipt && !body.attachmentIds?.length) throw new UnprocessableEntityException({ code: "PAYMENT_RECEIPT_REQUIRED" });
        const expense = await sql<{ id: string }>`
          insert into expenses (tenant_id, description, amount, occurred_on, category_id, payment_method_id, notes, origin, created_by)
          values (${tenantId}::uuid, ${occurrence.description_snapshot}, ${body.amount}::numeric, ${body.paidAt}::date,
            ${body.categoryId}::uuid, ${body.paymentMethodId}::uuid, ${body.notes ?? null}, 'PAYABLE', ${userId}::uuid) returning id
        `.execute(trx);
        const expenseId = expense.rows[0]?.id;
        if (!expenseId) throw new InternalServerErrorException({ code: "INTERNAL" });
        await this.attachments.confirmExpenseAttachments(trx, tenantId, userId, expenseId, body.attachmentIds ?? [], "PAYMENT");
        const result = await sql<{ id: string }>`
          insert into payments (tenant_id, occurrence_id, expense_id, paid_at, paid_amount, notes, created_by)
          values (${tenantId}::uuid, ${id}::uuid, ${expenseId}::uuid, ${body.paidAt}::date, ${body.amount}::numeric,
            ${body.notes ?? null}, ${userId}::uuid) returning id
        `.execute(trx);
        const paymentId = result.rows[0]?.id;
        if (!paymentId) throw new InternalServerErrorException({ code: "INTERNAL" });
        await sql`update payable_occurrences set status = 'PAID' where tenant_id = ${tenantId}::uuid and id = ${id}::uuid`.execute(trx);
        const after = await this.findPayment(trx, tenantId, paymentId);
        await this.audit.record(trx, { action: "PAYMENT_CREATED", entity: "payment", entityId: paymentId, after });
        await this.audit.record(trx, { action: "EXPENSE_CREATED", entity: "expense", entityId: expenseId, after: { origin: "PAYABLE", paymentId, occurrenceId: id } });
        return after;
      }));
  }

  getPayment(tenantId: string, userId: string, id: string) {
    return this.transactions.withTenantTx({ tenantId, userId }, (trx) => this.findPayment(trx, tenantId, id));
  }

  listPayments(tenantId: string, userId: string, query: PaymentQueryDto) {
    const pagination = parsePagination({ ...query });
    return this.transactions.withTenantTx({ tenantId, userId }, async (trx) => {
      const result = await sql<{ data: JsonObject[]; total: string; active_amount: string }>`
        with filtered as (
          select pm.id, pm.paid_at, pm.status, pm.paid_amount, ${paymentItem} as item from payments pm
          join payable_occurrences o on o.tenant_id = pm.tenant_id and o.id = pm.occurrence_id
          left join expenses e on e.tenant_id = pm.tenant_id and e.id = pm.expense_id
          where pm.tenant_id = ${tenantId}::uuid
            and (${query.payableId ?? null}::uuid is null or o.payable_id = ${query.payableId ?? null}::uuid)
            and (${query.occurrenceId ?? null}::uuid is null or pm.occurrence_id = ${query.occurrenceId ?? null}::uuid)
            and (${query.from ?? null}::date is null or pm.paid_at >= ${query.from ?? null}::date)
            and (${query.to ?? null}::date is null or pm.paid_at <= ${query.to ?? null}::date)
            and (${query.status ?? "ALL"} = 'ALL' or pm.status = ${query.status ?? "ALL"})
        ), paged as (
          select item, row_number() over (order by paid_at desc, id desc) as ordinal from filtered
          order by paid_at desc, id desc limit ${pagination.pageSize} offset ${pagination.offset}
        )
        select (select coalesce(jsonb_agg(item order by ordinal), '[]'::jsonb) as data from paged),
          count(*)::text as total, coalesce(sum(paid_amount) filter (where status = 'ACTIVE'), 0)::text as active_amount from filtered
      `.execute(trx);
      const row = result.rows[0];
      if (!row) throw new InternalServerErrorException({ code: "INTERNAL" });
      return pageResponse(row.data, Number(row.total), pagination, { activeAmount: row.active_amount });
    });
  }

  reverse(tenantId: string, userId: string, id: string, body: PayableReasonDto) {
    return this.transactions.withTenantTx({ tenantId, userId }, async (trx) => {
      const lookup = await sql<{ occurrence_id: string }>`select occurrence_id from payments where tenant_id = ${tenantId}::uuid and id = ${id}::uuid`.execute(trx);
      if (!lookup.rows[0]) throw new NotFoundException({ code: "PAYMENT_NOT_FOUND" });
      const occurrence = await this.lockOccurrence(trx, tenantId, lookup.rows[0].occurrence_id);
      const payment = await sql<{ expense_id: string; status: string; closed: boolean }>`
        select expense_id, status, v2_is_month_closed(tenant_id, paid_at) as closed
        from payments where tenant_id = ${tenantId}::uuid and id = ${id}::uuid for update
      `.execute(trx);
      const row = payment.rows[0];
      if (!row) throw new NotFoundException({ code: "PAYMENT_NOT_FOUND" });
      if (row.status !== "ACTIVE") throw new ConflictException({ code: "PAYMENT_REVERSED" });
      if (occurrence.status !== "PAID") throw new ConflictException({ code: "OCCURRENCE_NOT_PAID" });
      if (row.closed) throw new ConflictException({ code: "MONTH_CLOSED" });
      const before = await this.findPayment(trx, tenantId, id);
      const expense = await sql<{ id: string }>`
        update expenses set status = 'VOIDED', voided_at = now(), voided_by = ${userId}::uuid, void_reason = ${body.reason}
        where tenant_id = ${tenantId}::uuid and id = ${row.expense_id}::uuid and origin = 'PAYABLE' and status = 'ACTIVE' returning id
      `.execute(trx);
      if (!expense.rows[0]) throw new ConflictException({ code: "PAYMENT_EXPENSE_INVALID" });
      await sql`
        update payments set status = 'REVERSED', reversed_at = now(), reversed_by = ${userId}::uuid, reverse_reason = ${body.reason}
        where tenant_id = ${tenantId}::uuid and id = ${id}::uuid
      `.execute(trx);
      await sql`
        update payable_occurrences o set
          status = case when not p.active and o.due_date > (now() at time zone t.timezone)::date then 'CANCELED' else 'OPEN' end,
          cancel_reason = case when not p.active and o.due_date > (now() at time zone t.timezone)::date then 'Conta inativada' else null end
        from payables p join tenants t on t.id = p.tenant_id
        where o.tenant_id = ${tenantId}::uuid and o.id = ${occurrence.id}::uuid
          and p.tenant_id = o.tenant_id and p.id = o.payable_id
      `.execute(trx);
      const after = await this.findPayment(trx, tenantId, id);
      await this.audit.record(trx, { action: "PAYMENT_REVERSED", entity: "payment", entityId: id, before, after, reason: body.reason });
      await this.audit.record(trx, { action: "EXPENSE_VOIDED", entity: "expense", entityId: row.expense_id, reason: body.reason, after: { origin: "PAYABLE", paymentId: id } });
      return after;
    });
  }

  private async lockPayable(trx: Kysely<Database>, tenantId: string, id: string, version: number): Promise<PayableRow> {
    const result = await sql<PayableRow>`select id, type, active, version from payables where tenant_id = ${tenantId}::uuid and id = ${id}::uuid for update`.execute(trx);
    const row = result.rows[0];
    if (!row) throw new NotFoundException({ code: "PAYABLE_NOT_FOUND" });
    if (row.version !== version) throw new ConflictException({ code: "VERSION_MISMATCH" });
    return row;
  }

  private async lockOccurrence(trx: Kysely<Database>, tenantId: string, id: string): Promise<OccurrenceRow> {
    const result = await sql<OccurrenceRow>`select id, payable_id, status, description_snapshot from payable_occurrences where tenant_id = ${tenantId}::uuid and id = ${id}::uuid for update`.execute(trx);
    if (!result.rows[0]) throw new NotFoundException({ code: "OCCURRENCE_NOT_FOUND" });
    return result.rows[0];
  }

  private async findPayable(trx: Kysely<Database>, tenantId: string, id: string): Promise<JsonObject> {
    const result = await sql<{ item: JsonObject }>`
      select ${payableItem} as item from payables p left join expense_categories c on c.tenant_id = p.tenant_id and c.id = p.category_id
      where p.tenant_id = ${tenantId}::uuid and p.id = ${id}::uuid
    `.execute(trx);
    if (!result.rows[0]) throw new NotFoundException({ code: "PAYABLE_NOT_FOUND" });
    return result.rows[0].item;
  }

  private async findOccurrence(trx: Kysely<Database>, tenantId: string, id: string): Promise<JsonObject> {
    const result = await sql<{ item: JsonObject }>`
      select ${occurrenceItem} || jsonb_build_object('payments', (
        select coalesce(jsonb_agg(${paymentItem} order by pm.created_at desc, pm.id), '[]'::jsonb)
        from payments pm left join expenses e on e.tenant_id = pm.tenant_id and e.id = pm.expense_id
        where pm.tenant_id = o.tenant_id and pm.occurrence_id = o.id)) as item
      from payable_occurrences o join payables p on p.tenant_id = o.tenant_id and p.id = o.payable_id
      where o.tenant_id = ${tenantId}::uuid and o.id = ${id}::uuid
    `.execute(trx);
    if (!result.rows[0]) throw new NotFoundException({ code: "OCCURRENCE_NOT_FOUND" });
    return result.rows[0].item;
  }

  private async findPayment(trx: Kysely<Database>, tenantId: string, id: string): Promise<JsonObject> {
    const result = await sql<{ item: JsonObject }>`
      select ${paymentItem} as item from payments pm
      join payable_occurrences o on o.tenant_id = pm.tenant_id and o.id = pm.occurrence_id
      left join expenses e on e.tenant_id = pm.tenant_id and e.id = pm.expense_id
      where pm.tenant_id = ${tenantId}::uuid and pm.id = ${id}::uuid
    `.execute(trx);
    if (!result.rows[0]) throw new NotFoundException({ code: "PAYMENT_NOT_FOUND" });
    return result.rows[0].item;
  }

  private async validateCategory(trx: Kysely<Database>, tenantId: string, id: string): Promise<void> {
    const result = await sql<{ id: string }>`select id from expense_categories where tenant_id = ${tenantId}::uuid and id = ${id}::uuid and active for share`.execute(trx);
    if (!result.rows[0]) throw new UnprocessableEntityException({ code: "INVALID_REFERENCE", detail: "Categoria inválida ou inativa." });
  }

  private async idempotent(
    trx: Kysely<Database>, tenantId: string, userId: string, header: string | undefined,
    operation: string, body: unknown, run: () => Promise<JsonObject>,
  ): Promise<JsonObject> {
    const key = header?.trim();
    if (!key) throw new BadRequestException({ code: "IDEMPOTENCY_KEY_REQUIRED" });
    if (key.length > 200) throw new BadRequestException({ code: "VALIDATION_ERROR" });
    const hash = createHash("sha256").update(JSON.stringify([operation, userId, body])).digest("hex");
    const reserved = await sql<{ key: string }>`
      insert into idempotency_keys (tenant_id, key, request_hash) values (${tenantId}::uuid, ${key}, ${hash})
      on conflict (tenant_id, key) do nothing returning key
    `.execute(trx);
    if (!reserved.rows.length) {
      const result = await sql<{ request_hash: string; status_code: number | null; response: JsonObject | null }>`
        select request_hash, status_code, response from idempotency_keys where tenant_id = ${tenantId}::uuid and key = ${key}
      `.execute(trx);
      const saved = result.rows[0];
      if (!saved) throw new ConflictException({ code: "IDEMPOTENCY_IN_PROGRESS" });
      if (saved.request_hash !== hash) throw new UnprocessableEntityException({ code: "IDEMPOTENCY_KEY_REUSED" });
      if (saved.status_code === null) throw new ConflictException({ code: "IDEMPOTENCY_IN_PROGRESS" });
      if (saved.status_code !== 201 || !saved.response) throw new InternalServerErrorException({ code: "INTERNAL" });
      return saved.response;
    }
    const response = await run();
    await sql`update idempotency_keys set status_code = 201, response = ${JSON.stringify(response)}::jsonb where tenant_id = ${tenantId}::uuid and key = ${key}`.execute(trx);
    return response;
  }
}
