import {
  ConflictException, ForbiddenException, NotFoundException, Injectable, InternalServerErrorException, UnprocessableEntityException,
} from "@nestjs/common";
import { Kysely, sql } from "kysely";
import { AuditService } from "../../common/audit/audit.service";
import { Database, TenantTransactions } from "../../common/database/database.module";
import { TenantContext } from "../../common/tenant/tenant-context";
import {
  CashTransferDto, PeriodParamsDto, ReopenMonthDto, SetCashOnHandDto, SetOpeningBalanceDto, TransferParamsDto, WeekParamsDto,
} from "./closings.dto";

export type OpeningSource = "MANUAL" | "CARRIED_OVER" | "ADJUSTED";
export type CloseBlocker = "MONTH_ALREADY_CLOSED" | "MONTH_IN_FUTURE" | "OPENING_UNDEFINED" | "PREVIOUS_MONTH_OPEN";

export interface Period { year: number; month: number }

export interface ClosingHistoryEntry {
  at: string;
  action: string;
  period: string;
  actor: string | null;
  source: "APP" | "V1" | "SYSTEM";
  reason: string | null;
  after: Record<string, unknown> | null;
}

/** Conferência semanal: dinheiro contado no fim da semana × saldo em mãos calculado até ali. */
export interface CashOnHandWeek {
  start: string;
  end: string;
  /** Valor contado (null = não conferida) */
  amount: string | null;
  /** Saldo em mãos calculado no último dia da semana (null em semanas futuras) */
  expected: string | null;
  /** Contado − calculado (null sem contagem ou sem calculado) */
  difference: string | null;
  notes: string | null;
  updatedAt: string | null;
  updatedBy: string | null;
  isFuture: boolean;
}

/** Depósito: dinheiro em mãos → banco. Saque: banco → dinheiro em mãos. Não é entrada nem saída. */
export interface CashTransfer {
  id: string;
  direction: "DEPOSIT" | "WITHDRAWAL";
  amount: string;
  occurredOn: string;
  notes: string | null;
  updatedAt: string;
  updatedBy: string | null;
}

export interface MonthlyClosingOverview {
  period: Period;
  status: "OPEN" | "CLOSED";
  today: string;
  isCurrentMonth: boolean;
  isFutureMonth: boolean;
  opening: {
    amount: string | null;
    /** Parte da abertura que estava em mãos (o restante estava no banco) */
    cash: string;
    source: OpeningSource | null;
    adjustmentReason: string | null;
    inheritedFrom: Period | null;
  };
  totals: {
    income: string;
    incomeCount: number;
    expense: string;
    expenseCount: number;
    balance: string;
    /** Saldo em mãos calculado no fim do mês (parte do acumulado) */
    cashOnHand: string;
    /** Abertura + entradas − saídas */
    accumulated: string | null;
    /** Acumulado − em mãos (null sem abertura ou em fechamento antigo) */
    bank: string | null;
  };
  incomeByCategory: { category: string; amount: string }[];
  cashOnHand: {
    /** Fechamento gravado antes do cálculo: só o total é conhecido, sem composição */
    legacy: boolean;
    opening: string;
    cashIn: string;
    cashOut: string;
    deposits: string;
    withdrawals: string;
    total: string;
    informedWeeks: number;
    weeks: CashOnHandWeek[];
  };
  cashTransfers: {
    deposits: string;
    withdrawals: string;
    items: CashTransfer[];
  };
  closed: { at: string; by: string | null } | null;
  reopened: { at: string; reason: string | null } | null;
  checks: {
    firstPeriod: boolean;
    previousMonth: Period & { closed: boolean; required: boolean };
    openingDefined: boolean;
    overduePayables: number;
  };
  laterClosedMonths: Period[];
  cascadeReopenEnabled: boolean;
  canClose: boolean;
  closeBlockers: CloseBlocker[];
  history: ClosingHistoryEntry[];
}

interface OverviewRow {
  today: string;
  is_current: boolean;
  is_future: boolean;
  closed_at: string | null;
  closed_by: string | null;
  reopened_at: string | null;
  reopen_reason: string | null;
  opening: string | null;
  opening_source: OpeningSource | null;
  adjustment_reason: string | null;
  inherited: boolean;
  income: string;
  income_count: string | number;
  expense: string;
  expense_count: string | number;
  /** Composição do saldo em mãos (v2_month_cash) ou, em fechamento antigo, só { cash_on_hand } */
  cash: Record<string, string | number>;
  /** Acumulado gravado na foto (meses fechados) */
  accumulated_snapshot: string | null;
  income_by_category: Record<string, string | number>;
  cash_weeks: CashOnHandWeek[];
  cash_transfers?: CashTransfer[];
  overdue: string | number;
  any_earlier: boolean;
  previous_closed: boolean;
  later_closed: Period[];
  cascade_reopen: boolean;
  history: ClosingHistoryEntry[];
}

const BLOCKER_DETAILS: Record<CloseBlocker, string> = {
  MONTH_ALREADY_CLOSED: "Este mês já está fechado.",
  MONTH_IN_FUTURE: "Não é possível fechar um mês que ainda não começou.",
  OPENING_UNDEFINED: "Defina o saldo de abertura antes de fechar o mês.",
  PREVIOUS_MONTH_OPEN: "Feche o mês anterior antes de fechar este.",
};

export function periodKey({ year, month }: Period): string {
  return `${year}-${String(month).padStart(2, "0")}`;
}

function shift({ year, month }: Period, delta: number): Period {
  const index = year * 12 + (month - 1) + delta;
  return { year: Math.floor(index / 12), month: (index % 12) + 1 };
}

function cents(value: string | number): bigint {
  const match = /^(-?)(\d+)(?:\.(\d{1,2}))?$/.exec(String(value));
  if (!match) throw new InternalServerErrorException({ code: "INVALID_AMOUNT" });
  const total = BigInt(match[2]) * 100n + BigInt((match[3] ?? "").padEnd(2, "0"));
  return match[1] ? -total : total;
}

function money(value: bigint): string {
  const negative = value < 0n;
  const absolute = negative ? -value : value;
  return `${negative ? "-" : ""}${absolute / 100n}.${String(absolute % 100n).padStart(2, "0")}`;
}

function transferAudit({ id, direction, amount, occurredOn, notes }: CashTransfer) {
  return { id, direction, amount, occurredOn, notes };
}

function transfersSummary(rows: CashTransfer[]): MonthlyClosingOverview["cashTransfers"] {
  const items = rows.map((item) => ({ ...item, amount: money(cents(item.amount)) }));
  const total = (direction: CashTransfer["direction"]) =>
    money(items.filter((item) => item.direction === direction).reduce((sum, item) => sum + cents(item.amount), 0n));
  return { deposits: total("DEPOSIT"), withdrawals: total("WITHDRAWAL"), items };
}

export function toOverview(period: Period, row: OverviewRow): MonthlyClosingOverview {
  const closed = row.closed_at !== null;
  const previous = shift(period, -1);
  const income = cents(row.income);
  const expense = cents(row.expense);
  const part = (key: string) => cents(String(row.cash?.[key] ?? 0));
  // Fechamentos gravados antes do cálculo só têm o total em mãos (e o acumulado o somava)
  const legacy = closed && row.cash?.["cash_in"] === undefined;
  const cash = part("cash_on_hand");
  const balance = income - expense;
  const opening = row.opening === null ? null : cents(row.opening);
  const accumulated = closed && row.accumulated_snapshot != null
    ? cents(row.accumulated_snapshot)
    : opening === null ? null : opening + balance;
  const firstPeriod = !row.any_earlier && !row.previous_closed;
  const blockers: CloseBlocker[] = [];
  if (closed) blockers.push("MONTH_ALREADY_CLOSED");
  if (row.is_future) blockers.push("MONTH_IN_FUTURE");
  if (opening === null) blockers.push("OPENING_UNDEFINED");
  if (row.any_earlier && !row.previous_closed) blockers.push("PREVIOUS_MONTH_OPEN");
  return {
    period,
    status: closed ? "CLOSED" : "OPEN",
    today: row.today,
    isCurrentMonth: row.is_current,
    isFutureMonth: row.is_future,
    opening: {
      amount: opening === null ? null : money(opening),
      cash: money(part("opening_cash")),
      source: row.opening_source,
      adjustmentReason: row.adjustment_reason,
      inheritedFrom: row.opening_source === "CARRIED_OVER" || row.inherited ? previous : null,
    },
    totals: {
      income: money(income),
      incomeCount: Number(row.income_count),
      expense: money(expense),
      expenseCount: Number(row.expense_count),
      balance: money(balance),
      cashOnHand: money(cash),
      accumulated: accumulated === null ? null : money(accumulated),
      bank: accumulated === null || legacy ? null : money(accumulated - cash),
    },
    incomeByCategory: Object.entries(row.income_by_category ?? {})
      .map(([category, amount]) => ({ category, amount: money(cents(amount)) }))
      .sort((a, b) => {
        const diff = cents(b.amount) - cents(a.amount);
        return diff === 0n ? a.category.localeCompare(b.category) : diff > 0n ? 1 : -1;
      }),
    cashOnHand: {
      legacy,
      opening: money(part("opening_cash")),
      cashIn: money(part("cash_in")),
      cashOut: money(part("cash_out")),
      deposits: money(part("deposits")),
      withdrawals: money(part("withdrawals")),
      total: money(cash),
      informedWeeks: (row.cash_weeks ?? []).filter((week) => week.amount !== null).length,
      weeks: (row.cash_weeks ?? []).map((week) => {
        const counted = week.amount === null ? null : cents(week.amount);
        const expected = week.expected === null || legacy ? null : cents(week.expected);
        return {
          ...week,
          amount: counted === null ? null : money(counted),
          expected: expected === null ? null : money(expected),
          difference: counted === null || expected === null ? null : money(counted - expected),
        };
      }),
    },
    cashTransfers: transfersSummary(row.cash_transfers ?? []),
    closed: closed ? { at: row.closed_at!, by: row.closed_by } : null,
    reopened: !closed && row.reopened_at ? { at: row.reopened_at, reason: row.reopen_reason } : null,
    checks: {
      firstPeriod,
      previousMonth: { ...previous, closed: row.previous_closed, required: row.any_earlier },
      openingDefined: opening !== null,
      overduePayables: Number(row.overdue),
    },
    laterClosedMonths: row.later_closed ?? [],
    cascadeReopenEnabled: row.cascade_reopen,
    canClose: blockers.length === 0,
    closeBlockers: blockers,
    history: row.history ?? [],
  };
}

@Injectable()
export class ClosingsService {
  constructor(
    private readonly transactions: TenantTransactions,
    private readonly audit: AuditService,
    private readonly tenantContext: TenantContext,
  ) {}

  overview(tenantId: string, userId: string, period?: PeriodParamsDto): Promise<MonthlyClosingOverview> {
    return this.transactions.withTenantTx({ tenantId, userId }, async (trx) => {
      const target = period ?? await this.currentPeriod(trx, tenantId);
      return this.load(trx, tenantId, target);
    });
  }

  setOpening(tenantId: string, userId: string, period: PeriodParamsDto, body: SetOpeningBalanceDto) {
    return this.transactions.withTenantTx({ tenantId, userId }, async (trx) => {
      await this.lock(trx, tenantId);
      const state = await this.load(trx, tenantId, period);
      if (state.status === "CLOSED") {
        throw new ConflictException({ code: "MONTH_CLOSED", detail: "Reabra o mês para ajustar o saldo de abertura." });
      }
      if (state.isFutureMonth) {
        throw new UnprocessableEntityException({ code: "MONTH_IN_FUTURE", detail: "Este mês ainda não começou." });
      }
      const reason = body.reason?.trim() || null;
      const hadOpening = state.opening.amount !== null;
      if (hadOpening && !reason) {
        throw new UnprocessableEntityException({ code: "REASON_REQUIRED", detail: "Informe o motivo do ajuste." });
      }
      const source: OpeningSource = hadOpening && state.opening.source !== "MANUAL" ? "ADJUSTED" : "MANUAL";
      const amount = money(cents(body.amount));
      // Sem informar a parte em mãos, mantém a atual (herdada do mês anterior ou já definida)
      const cash = money(cents(body.cash ?? state.opening.cash));
      await sql`
        insert into monthly_balances (tenant_id, year, month, opening_balance, opening_cash, opening_source, adjustment_reason)
        values (${tenantId}::uuid, ${period.year}, ${period.month}, ${amount}::numeric, ${cash}::numeric, ${source}, ${reason})
        on conflict (tenant_id, year, month) do update
           set opening_balance = excluded.opening_balance,
               opening_cash = excluded.opening_cash,
               opening_source = excluded.opening_source,
               adjustment_reason = excluded.adjustment_reason
      `.execute(trx);
      await this.audit.record(trx, {
        action: hadOpening ? "OPENING_ADJUSTED" : "OPENING_SET",
        entity: "monthly_balance",
        entityId: periodKey(period),
        before: hadOpening ? { amount: state.opening.amount, cash: state.opening.cash, source: state.opening.source } : undefined,
        after: { amount, cash, source },
        reason: reason ?? undefined,
      });
      return this.load(trx, tenantId, period);
    });
  }

  close(tenantId: string, userId: string, period: PeriodParamsDto) {
    return this.transactions.withTenantTx({ tenantId, userId }, async (trx) => {
      await this.lock(trx, tenantId);
      const state = await this.load(trx, tenantId, period);
      const blocker = state.closeBlockers[0];
      if (blocker) {
        const Exception = blocker === "MONTH_ALREADY_CLOSED" || blocker === "PREVIOUS_MONTH_OPEN"
          ? ConflictException : UnprocessableEntityException;
        throw new Exception({ code: blocker, detail: BLOCKER_DETAILS[blocker] });
      }
      if (state.opening.source === null) {
        // Abertura só existia como herança calculada (dados anteriores ao encadeamento automático)
        await sql`
          insert into monthly_balances (tenant_id, year, month, opening_balance, opening_cash, opening_source)
          values (${tenantId}::uuid, ${period.year}, ${period.month}, ${state.opening.amount}::numeric,
                  ${state.opening.cash}::numeric, 'CARRIED_OVER')
        `.execute(trx);
      }
      const membershipId = this.tenantContext.current()?.membershipId ?? null;
      const closed = await sql<{ snapshot: Record<string, unknown> }>`
        update monthly_balances
           set cash_on_hand = (v2_month_cash(tenant_id, year, month, opening_cash)->>'cash_on_hand')::numeric,
               closed_at = now(),
               closed_by_membership_id = ${membershipId}::uuid,
               closing_snapshot = v2_month_snapshot(
                 tenant_id, year, month, opening_balance, 'APP', opening_cash
               ) || jsonb_build_object('overdue_payables', ${state.checks.overduePayables}::int)
         where tenant_id = ${tenantId}::uuid and year = ${period.year} and month = ${period.month}
           and closed_at is null
        returning closing_snapshot as snapshot
      `.execute(trx);
      const snapshot = closed.rows[0]?.snapshot;
      if (!snapshot) throw new ConflictException({ code: "MONTH_ALREADY_CLOSED", detail: BLOCKER_DETAILS.MONTH_ALREADY_CLOSED });
      const accumulated = money(cents(String(snapshot["accumulated"])));
      const cashOnHand = money(cents(String(snapshot["cash_on_hand"] ?? 0)));
      await this.audit.record(trx, {
        action: "MONTH_CLOSED",
        entity: "monthly_balance",
        entityId: periodKey(period),
        after: {
          opening: snapshot["opening"], income: snapshot["income"], expense: snapshot["expense"],
          balance: snapshot["balance"], cashOnHand: snapshot["cash_on_hand"], bank: snapshot["bank"],
          accumulated: snapshot["accumulated"], overduePayables: state.checks.overduePayables,
        },
      });
      await this.carryOver(trx, tenantId, shift(period, 1), accumulated, cashOnHand);
      return this.load(trx, tenantId, period);
    });
  }

  reopen(tenantId: string, userId: string, period: PeriodParamsDto, body: ReopenMonthDto) {
    return this.transactions.withTenantTx({ tenantId, userId }, async (trx) => {
      await this.lock(trx, tenantId);
      const state = await this.load(trx, tenantId, period);
      if (state.status !== "CLOSED") {
        throw new ConflictException({ code: "MONTH_NOT_CLOSED", detail: "Este mês não está fechado." });
      }
      const later = state.laterClosedMonths;
      if (later.length) {
        if (!body.cascade) {
          throw new ConflictException({
            code: "LATER_MONTH_CLOSED",
            detail: "Reabra primeiro os meses posteriores fechados.",
          });
        }
        const roles = this.tenantContext.current()?.roles ?? [];
        if (!state.cascadeReopenEnabled || !roles.includes("TENANT_ADMIN")) {
          throw new ForbiddenException({
            code: "CASCADE_REOPEN_NOT_ALLOWED",
            detail: "A reabertura em cascata não está habilitada para este perfil.",
          });
        }
      }
      const reason = body.reason.trim();
      for (const target of [...later, period]) {
        const reopened = await sql<{ snapshot: Record<string, unknown> }>`
          update monthly_balances mb
             set closed_at = null, closing_snapshot = null, closed_by_membership_id = null, cash_on_hand = null,
                 reopened_at = now(), reopened_by = ${userId}::uuid, reopen_reason = ${reason}
            from monthly_balances prior
           where prior.id = mb.id
             and mb.tenant_id = ${tenantId}::uuid and mb.year = ${target.year} and mb.month = ${target.month}
             and mb.closed_at is not null
          returning prior.closing_snapshot as snapshot
        `.execute(trx);
        const before = reopened.rows[0]?.snapshot;
        if (!before) throw new ConflictException({ code: "MONTH_NOT_CLOSED", detail: "Este mês não está fechado." });
        await this.audit.record(trx, {
          action: "MONTH_REOPENED",
          entity: "monthly_balance",
          entityId: periodKey(target),
          before: {
            opening: before["opening"], income: before["income"], expense: before["expense"],
            balance: before["balance"], accumulated: before["accumulated"],
          },
          after: later.length ? { cascadeFrom: periodKey(period), months: [...later, period].map(periodKey) } : undefined,
          reason,
        });
      }
      return this.load(trx, tenantId, period);
    });
  }

  setCashOnHand(tenantId: string, userId: string, params: WeekParamsDto, body: SetCashOnHandDto) {
    return this.transactions.withTenantTx({ tenantId, userId }, async (trx) => {
      await this.lock(trx, tenantId);
      const period = { year: params.year, month: params.month };
      const state = await this.load(trx, tenantId, period);
      const week = this.editableWeek(state, params.weekStart);
      const amount = money(cents(body.amount));
      const notes = body.notes?.trim() || null;
      await sql`
        insert into cash_on_hand_entries as e
               (tenant_id, year, month, week_start, amount, notes, created_by, updated_by)
        values (${tenantId}::uuid, ${period.year}, ${period.month}, ${week.start}::date,
                ${amount}::numeric, ${notes}, ${userId}::uuid, ${userId}::uuid)
        on conflict (tenant_id, week_start) do update
           set amount = excluded.amount, notes = excluded.notes, updated_by = excluded.updated_by
      `.execute(trx);
      await this.audit.record(trx, {
        action: week.amount === null ? "CASH_ON_HAND_SET" : "CASH_ON_HAND_UPDATED",
        entity: "monthly_balance",
        entityId: periodKey(period),
        before: week.amount === null ? undefined : { week: week.start, amount: week.amount, notes: week.notes },
        after: { week: week.start, amount, notes, expected: week.expected },
      });
      return this.load(trx, tenantId, period);
    });
  }

  removeCashOnHand(tenantId: string, userId: string, params: WeekParamsDto) {
    return this.transactions.withTenantTx({ tenantId, userId }, async (trx) => {
      await this.lock(trx, tenantId);
      const period = { year: params.year, month: params.month };
      const state = await this.load(trx, tenantId, period);
      const week = this.editableWeek(state, params.weekStart);
      if (week.amount === null) {
        throw new NotFoundException({ code: "CASH_ENTRY_NOT_FOUND", detail: "Esta semana não tem saldo em mãos informado." });
      }
      await sql`
        delete from cash_on_hand_entries
         where tenant_id = ${tenantId}::uuid and week_start = ${week.start}::date
      `.execute(trx);
      await this.audit.record(trx, {
        action: "CASH_ON_HAND_REMOVED",
        entity: "monthly_balance",
        entityId: periodKey(period),
        before: { week: week.start, amount: week.amount, notes: week.notes },
        after: { week: week.start, expected: week.expected },
      });
      return this.load(trx, tenantId, period);
    });
  }

  createTransfer(tenantId: string, userId: string, period: PeriodParamsDto, body: CashTransferDto) {
    return this.transactions.withTenantTx({ tenantId, userId }, async (trx) => {
      await this.lock(trx, tenantId);
      const target = { year: period.year, month: period.month };
      const state = await this.load(trx, tenantId, target);
      const fields = this.transferFields(state, body);
      const inserted = await sql<{ id: string }>`
        insert into cash_transfers (tenant_id, direction, amount, occurred_on, notes, created_by, updated_by)
        values (${tenantId}::uuid, ${fields.direction}, ${fields.amount}::numeric, ${fields.occurredOn}::date,
                ${fields.notes}, ${userId}::uuid, ${userId}::uuid)
        returning id
      `.execute(trx);
      const id = inserted.rows[0]?.id;
      if (!id) throw new InternalServerErrorException({ code: "INTERNAL" });
      await this.audit.record(trx, {
        action: fields.direction === "DEPOSIT" ? "CASH_DEPOSIT_CREATED" : "CASH_WITHDRAWAL_CREATED",
        entity: "monthly_balance", entityId: periodKey(target), after: { id, ...fields },
      });
      return this.load(trx, tenantId, target);
    });
  }

  updateTransfer(tenantId: string, userId: string, params: TransferParamsDto, body: CashTransferDto) {
    return this.transactions.withTenantTx({ tenantId, userId }, async (trx) => {
      await this.lock(trx, tenantId);
      const target = { year: params.year, month: params.month };
      const state = await this.load(trx, tenantId, target);
      const before = this.findTransfer(state, params.id);
      const fields = this.transferFields(state, body);
      await sql`
        update cash_transfers
           set direction = ${fields.direction}, amount = ${fields.amount}::numeric,
               occurred_on = ${fields.occurredOn}::date, notes = ${fields.notes}, updated_by = ${userId}::uuid
         where tenant_id = ${tenantId}::uuid and id = ${params.id}::uuid
      `.execute(trx);
      await this.audit.record(trx, {
        action: "CASH_TRANSFER_UPDATED", entity: "monthly_balance", entityId: periodKey(target),
        before: transferAudit(before), after: { id: params.id, ...fields },
      });
      return this.load(trx, tenantId, target);
    });
  }

  removeTransfer(tenantId: string, userId: string, params: TransferParamsDto) {
    return this.transactions.withTenantTx({ tenantId, userId }, async (trx) => {
      await this.lock(trx, tenantId);
      const target = { year: params.year, month: params.month };
      const state = await this.load(trx, tenantId, target);
      const before = this.findTransfer(state, params.id);
      await sql`
        delete from cash_transfers where tenant_id = ${tenantId}::uuid and id = ${params.id}::uuid
      `.execute(trx);
      await this.audit.record(trx, {
        action: "CASH_TRANSFER_REMOVED", entity: "monthly_balance", entityId: periodKey(target),
        // O histórico do fechamento exibe "after": guarda o que foi removido para o detalhe da linha
        before: transferAudit(before), after: transferAudit(before),
      });
      return this.load(trx, tenantId, target);
    });
  }

  /** Valida mês aberto, data dentro do mês e não futura; devolve os campos normalizados. */
  private transferFields(state: MonthlyClosingOverview, body: CashTransferDto) {
    if (state.status === "CLOSED") {
      throw new ConflictException({ code: "MONTH_CLOSED", detail: "Reabra o mês para alterar depósitos e saques." });
    }
    if (periodKey(state.period) !== body.occurredOn.slice(0, 7)) {
      throw new UnprocessableEntityException({ code: "DATE_OUTSIDE_PERIOD", detail: "A data deve estar dentro do mês do fechamento." });
    }
    if (body.occurredOn > state.today) {
      throw new UnprocessableEntityException({ code: "FUTURE_DATE_NOT_ALLOWED", detail: "A data não pode ser futura." });
    }
    return {
      direction: body.direction,
      amount: money(cents(body.amount)),
      occurredOn: body.occurredOn,
      notes: body.notes?.trim() || null,
    };
  }

  private findTransfer(state: MonthlyClosingOverview, id: string): CashTransfer {
    const item = state.cashTransfers.items.find((transfer) => transfer.id === id);
    if (!item) throw new NotFoundException({ code: "CASH_TRANSFER_NOT_FOUND", detail: "Transferência não encontrada neste mês." });
    return item;
  }

  private editableWeek(state: MonthlyClosingOverview, weekStart: string): CashOnHandWeek {
    if (state.status === "CLOSED") {
      throw new ConflictException({ code: "MONTH_CLOSED", detail: "Reabra o mês para alterar o saldo em mãos." });
    }
    const week = state.cashOnHand.weeks.find((item) => item.start === weekStart);
    if (!week) {
      throw new UnprocessableEntityException({ code: "INVALID_WEEK", detail: "A semana informada não pertence a este mês." });
    }
    if (week.isFuture) {
      throw new UnprocessableEntityException({ code: "WEEK_IN_FUTURE", detail: "Esta semana ainda não começou." });
    }
    return week;
  }

  private async carryOver(trx: Kysely<Database>, tenantId: string, next: Period, amount: string, cash: string) {
    const carried = await sql<{ id: string; previous: string | null }>`
      with prior as (
        select opening_balance from monthly_balances
         where tenant_id = ${tenantId}::uuid and year = ${next.year} and month = ${next.month}
      )
      insert into monthly_balances as mb (tenant_id, year, month, opening_balance, opening_cash, opening_source)
      values (${tenantId}::uuid, ${next.year}, ${next.month}, ${amount}::numeric, ${cash}::numeric, 'CARRIED_OVER')
      on conflict (tenant_id, year, month) do update
         set opening_balance = excluded.opening_balance, opening_cash = excluded.opening_cash
       where mb.closed_at is null and mb.opening_source = 'CARRIED_OVER'
      returning mb.id, (select opening_balance::text from prior) as previous
    `.execute(trx);
    const row = carried.rows[0];
    if (!row) return;
    await this.audit.record(trx, {
      action: "OPENING_CARRIED_OVER",
      entity: "monthly_balance",
      entityId: periodKey(next),
      before: row.previous === null ? undefined : { amount: row.previous },
      after: { amount, cash, source: "CARRIED_OVER", from: periodKey(shift(next, -1)) },
      source: "SYSTEM",
    });
  }

  private async lock(trx: Kysely<Database>, tenantId: string) {
    // Serializa operações de fechamento da igreja (linhas futuras ainda não existem para FOR UPDATE)
    await sql`select 1 from tenant_settings where tenant_id = ${tenantId}::uuid for update`.execute(trx);
  }

  private async currentPeriod(trx: Kysely<Database>, tenantId: string): Promise<Period> {
    const result = await sql<{ year: number; month: number }>`
      select extract(year from now() at time zone timezone)::int as year,
             extract(month from now() at time zone timezone)::int as month
        from tenants where id = ${tenantId}::uuid
    `.execute(trx);
    const row = result.rows[0];
    if (!row) throw new InternalServerErrorException({ code: "TENANT_UNAVAILABLE" });
    return { year: Number(row.year), month: Number(row.month) };
  }

  private async load(trx: Kysely<Database>, tenantId: string, period: Period): Promise<MonthlyClosingOverview> {
    const result = await sql<OverviewRow>`
      with p as (
        select make_date(${period.year}::int, ${period.month}::int, 1) as d0,
               (make_date(${period.year}::int, ${period.month}::int, 1) + interval '1 month')::date as d1,
               (make_date(${period.year}::int, ${period.month}::int, 1) - interval '1 month')::date as prev_d0,
               (now() at time zone t.timezone)::date as today,
               coalesce(ts.cascade_reopen, false) as cascade_reopen,
               coalesce(ts.week_starts_on, 1) as week_starts_on
          from tenants t
          left join tenant_settings ts on ts.tenant_id = t.id
         where t.id = ${tenantId}::uuid
      ),
      cur as (
        select mb.* from monthly_balances mb
         where mb.tenant_id = ${tenantId}::uuid and mb.year = ${period.year} and mb.month = ${period.month}
      ),
      prev as (
        select mb.* from monthly_balances mb cross join p
         where mb.tenant_id = ${tenantId}::uuid and make_date(mb.year, mb.month, 1) = p.prev_d0
      ),
      inc as (
        select coalesce(sum(c.amount), 0) as total, count(*) as qty
          from contributions c cross join p
         where c.tenant_id = ${tenantId}::uuid and c.status = 'ACTIVE'
           and c.occurred_on >= p.d0 and c.occurred_on < p.d1
      ),
      inc_cat as (
        select coalesce(jsonb_object_agg(k, t::text), '{}'::jsonb) as j from (
          select c.category_snapshot as k, sum(c.amount) as t
            from contributions c cross join p
           where c.tenant_id = ${tenantId}::uuid and c.status = 'ACTIVE'
             and c.occurred_on >= p.d0 and c.occurred_on < p.d1
           group by 1) s
      ),
      exp as (
        select coalesce(sum(e.amount), 0) as total, count(*) as qty
          from expenses e cross join p
         where e.tenant_id = ${tenantId}::uuid and e.status = 'ACTIVE'
           and e.occurred_on >= p.d0 and e.occurred_on < p.d1
      ),
      oc as (
        select v2_month_opening_cash(${tenantId}::uuid, ${period.year}::int, ${period.month}::int) as amount
      ),
      cash as (
        select e.week_start, e.amount, e.notes, e.updated_at, coalesce(e.updated_by, e.created_by) as actor
          from cash_on_hand_entries e
         where e.tenant_id = ${tenantId}::uuid and e.year = ${period.year} and e.month = ${period.month}
      ),
      weeks as (
        select w.start, coalesce(lead(w.start) over (order by w.start) - 1, p.d1 - 1) as finish
          from (
            select gs::date as start
              from p cross join generate_series(p.d0, p.d1 - 1, interval '1 day') gs
             where gs::date = p.d0 or extract(dow from gs)::int = p.week_starts_on
            union
            select week_start from cash
          ) w
          cross join p
      ),
      overdue as (
        select count(*) as qty
          from payable_occurrences o cross join p
         where o.tenant_id = ${tenantId}::uuid and o.status = 'OPEN'
           and o.due_date < least(p.today, p.d1)
      ),
      hist as (
        select a.created_at, a.action, a.entity_id, a.actor_user_id, a.source, a.reason, a."after"
          from audit_log a
         where a.tenant_id = ${tenantId}::uuid and a.entity = 'monthly_balance'
           and a.entity_id = ${periodKey(period)}
         order by a.created_at desc
         limit 30
      )
      select
        p.today::text as today,
        (p.d0 <= p.today and p.today < p.d1) as is_current,
        (p.d0 > p.today) as is_future,
        to_jsonb(cur.closed_at) #>> '{}' as closed_at,
        (select up.display_name from tenant_memberships tm
           join user_profiles up on up.user_id = tm.user_id
          where tm.tenant_id = ${tenantId}::uuid and tm.id = cur.closed_by_membership_id) as closed_by,
        to_jsonb(cur.reopened_at) #>> '{}' as reopened_at,
        cur.reopen_reason,
        case when cur.closed_at is not null then (cur.closing_snapshot->>'opening')::numeric::text
             when cur.id is not null then cur.opening_balance::text
             when prev.closed_at is not null then (prev.closing_snapshot->>'accumulated')::numeric::text
             else null end as opening,
        cur.opening_source,
        cur.adjustment_reason,
        (cur.id is null and prev.closed_at is not null) as inherited,
        case when cur.closed_at is not null then (cur.closing_snapshot->>'income')::numeric::text
             else inc.total::text end as income,
        case when cur.closed_at is not null then coalesce((cur.closing_snapshot->>'income_count')::bigint, inc.qty)
             else inc.qty end as income_count,
        case when cur.closed_at is not null then (cur.closing_snapshot->>'expense')::numeric::text
             else exp.total::text end as expense,
        case when cur.closed_at is not null then coalesce((cur.closing_snapshot->>'expense_count')::bigint, exp.qty)
             else exp.qty end as expense_count,
        -- Composição do saldo em mãos: foto do fechamento (a antiga só tem o total) ou cálculo ao vivo
        case when cur.closed_at is not null
               then case when cur.closing_snapshot ? 'cash_in' then cur.closing_snapshot
                         else jsonb_build_object('cash_on_hand', coalesce((cur.closing_snapshot->>'cash_on_hand')::numeric, 0)) end
             else v2_month_cash(${tenantId}::uuid, ${period.year}::int, ${period.month}::int, oc.amount) end as cash,
        case when cur.closed_at is not null then cur.closing_snapshot->>'accumulated' end as accumulated_snapshot,
        (select coalesce(jsonb_agg(jsonb_build_object(
                  'start', w.start::text, 'end', w.finish::text, 'amount', c.amount::text, 'notes', c.notes,
                  'expected', case when w.start > p.today then null
                    else v2_month_cash(${tenantId}::uuid, ${period.year}::int, ${period.month}::int, oc.amount, w.finish)->>'cash_on_hand' end,
                  'updatedAt', to_jsonb(c.updated_at) #>> '{}', 'updatedBy', up.display_name,
                  'isFuture', w.start > p.today
                ) order by w.start), '[]'::jsonb)
           from weeks w
           left join cash c on c.week_start = w.start
           left join user_profiles up on up.user_id = c.actor) as cash_weeks,
        (select coalesce(jsonb_agg(jsonb_build_object(
                  'id', t.id, 'direction', t.direction, 'amount', t.amount::text,
                  'occurredOn', t.occurred_on::text, 'notes', t.notes,
                  'updatedAt', to_jsonb(t.updated_at) #>> '{}', 'updatedBy', up.display_name
                ) order by t.occurred_on, t.created_at, t.id), '[]'::jsonb)
           from cash_transfers t
           left join user_profiles up on up.user_id = coalesce(t.updated_by, t.created_by)
          where t.tenant_id = ${tenantId}::uuid and t.occurred_on >= p.d0 and t.occurred_on < p.d1) as cash_transfers,
        case when cur.closed_at is not null
               then (select coalesce(jsonb_object_agg(key, value), '{}'::jsonb)
                       from jsonb_each_text(coalesce(cur.closing_snapshot->'income_by_category', '{}'::jsonb)))
             else inc_cat.j end as income_by_category,
        case when cur.closed_at is not null and cur.closing_snapshot->'overdue_payables' is not null
               then (cur.closing_snapshot->>'overdue_payables')::int
             else overdue.qty end as overdue,
        exists (select 1 from monthly_balances mb
                 where mb.tenant_id = ${tenantId}::uuid and make_date(mb.year, mb.month, 1) < p.d0) as any_earlier,
        (prev.closed_at is not null) as previous_closed,
        (select coalesce(jsonb_agg(jsonb_build_object('year', mb.year, 'month', mb.month)
                                   order by mb.year desc, mb.month desc), '[]'::jsonb)
           from monthly_balances mb
          where mb.tenant_id = ${tenantId}::uuid and make_date(mb.year, mb.month, 1) >= p.d1
            and mb.closed_at is not null) as later_closed,
        p.cascade_reopen,
        (select coalesce(jsonb_agg(jsonb_build_object(
                  'at', h.created_at, 'action', h.action, 'period', h.entity_id,
                  'actor', up.display_name, 'source', h.source, 'reason', h.reason, 'after', h."after"
                ) order by h.created_at desc), '[]'::jsonb)
           from hist h left join user_profiles up on up.user_id = h.actor_user_id) as history
      from p
      cross join inc cross join inc_cat cross join exp cross join overdue cross join oc
      left join cur on true
      left join prev on true
    `.execute(trx);
    const row = result.rows[0];
    if (!row) throw new InternalServerErrorException({ code: "TENANT_UNAVAILABLE" });
    return toOverview({ year: period.year, month: period.month }, row);
  }
}
