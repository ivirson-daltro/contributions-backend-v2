import { Injectable, InternalServerErrorException } from "@nestjs/common";
import { sql } from "kysely";
import type { Content, TableCell, TDocumentDefinitions } from "pdfmake/interfaces";
import { AuthenticatedUser } from "../../common/auth/authenticated-user";
import { TenantTransactions } from "../../common/database/database.module";
import { LETTERHEAD_SQL, LetterheadColumns, renderReport, reportHeader, reportLayout, reportSignatures, reportSummary } from "../../common/pdf/report-layout";
import { defaultSignaturesConfig } from "../../common/pdf/report-signatures-config";
import { LogoService } from "../settings/logo.service";
import { MonthlyExpenseReportQueryDto } from "./expenses.dto";

interface ExpenseReportRow {
  date: string;
  description: string | null;
  notes: string | null;
  category: string | null;
  amount: string;
}

interface ReportData extends LetterheadColumns {
  name: string;
  document: string | null;
  timezone: string;
  display_name: string | null;
  opening_source: string | null;
  opening: string | null;
  income: string;
  expense: string;
  balance: string;
  cash_on_hand: string | null;
  final_balance: string | null;
  accumulated: string | null;
  /** Acumulado − em mãos; null sem abertura ou em fechamento anterior ao cálculo do saldo em mãos */
  bank?: string | null;
  closed: boolean;
  previous_invalid: boolean;
  income_by_category: Record<string, string>;
  income_by_kind: Record<string, string>;
  expenses: ExpenseReportRow[];
}

const categoryLabels: Record<string, string> = {
  TITHE: "Dízimos", OFFERING: "Ofertas", CONSTRUCTION_OFFERING: "Oferta de construção",
  MISSIONS: "Missões", INCOME: "Rendimentos", OTHER: "Outros",
};
const kindLabels: Record<string, string> = {
  PIX: "Pix", CASH: "Dinheiro", CARD: "Cartão", TRANSFER: "Transferência", CHECK: "Cheque", OTHER: "Outros",
};

function cents(value: string): bigint {
  const match = /^(-?)(\d+)(?:\.(\d{1,2}))?$/.exec(value);
  if (!match) throw new InternalServerErrorException({ code: "REPORT_INVALID_AMOUNT" });
  const amount = BigInt(match[2]) * 100n + BigInt((match[3] ?? "").padEnd(2, "0"));
  return match[1] ? -amount : amount;
}

function moneyCents(value: bigint): string {
  const negative = value < 0n;
  const absolute = negative ? -value : value;
  const whole = (absolute / 100n).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ".");
  return `${negative ? "-" : ""}R$ ${whole},${(absolute % 100n).toString().padStart(2, "0")}`;
}

function money(value: string | null): string {
  return value === null ? "Não informado" : moneyCents(cents(value));
}

export function expenseReportDocument(
  data: ReportData, year: number, month: number, issuer: string, generatedAt: Date, logo: string | null,
): TDocumentDefinitions {
  const period = `${String(month).padStart(2, "0")}/${year}`;
  const content: Content[] = reportHeader({ ...data, logo }, "Relatório mensal de despesas", period, issuer, generatedAt);
  content.push({ text: "Despesas por categoria", style: "section" });
  if (!data.expenses.length) {
    content.push({ text: "Sem despesas no período.", margin: [0, 0, 0, 10] });
  } else {
    const groups = new Map<string, { rows: ExpenseReportRow[]; total: bigint }>();
    for (const row of data.expenses) {
      const name = row.category ?? "Sem categoria";
      const group = groups.get(name) ?? { rows: [], total: 0n };
      group.rows.push(row);
      group.total += cents(row.amount);
      groups.set(name, group);
    }
    const body: TableCell[][] = [[
      { text: "Data", bold: true }, { text: "Descrição", bold: true },
      { text: "Observação", bold: true }, { text: "Valor", bold: true, alignment: "right" },
    ]];
    for (const [name, group] of groups) {
      body.push([{ text: name, bold: true, fillColor: "#eeeeee", colSpan: 4 }, {}, {}, {}]);
      for (const row of group.rows) {
        const [yearText, monthText, dayText] = row.date.split("-");
        body.push([`${dayText}/${monthText}/${yearText}`, row.description ?? "Não informada", row.notes ?? "—",
          { text: money(row.amount), alignment: "right" }]);
      }
      body.push([{ text: "Subtotal", colSpan: 3, bold: true }, {}, {}, { text: moneyCents(group.total), alignment: "right", bold: true }]);
    }
    content.push({ table: { headerRows: 1, widths: [55, "*", "*", 75], body }, layout: "lightHorizontalLines", margin: [0, 0, 0, 10] });
  }
  const openingLabel = data.opening_source === "ADJUSTED" ? "Abertura (ajustada manualmente)" : "Saldo de abertura";
  content.push(reportSummary([
    { title: "RESUMO DO MÊS", entries: [
      { label: openingLabel, value: data.opening === null ? "Não definida" : money(data.opening) },
      { label: "Entradas", value: money(data.income) },
      { label: "Saídas", value: money(data.expense) },
      { label: "Saldo do mês", value: money(data.balance) },
      { label: "Saldo acumulado", value: money(data.accumulated) },
      // Composição do acumulado: dinheiro em mãos + banco (fechamentos antigos não têm o banco)
      { label: "Em mãos", value: money(data.cash_on_hand) },
      ...(data.bank === undefined || data.bank === null ? [] : [{ label: "No banco", value: money(data.bank) }]),
    ] },
  ]));
  content.push({ text: "Entradas", style: "section" });
  content.push(reportSummary([
    { title: "POR CATEGORIA", entries: Object.entries(data.income_by_category).map(([key, value]) => ({
      label: categoryLabels[key] ?? key, value: money(value),
    })) },
    { title: "POR MEIO", entries: Object.entries(data.income_by_kind).map(([key, value]) => ({
      label: kindLabels[key] ?? key, value: money(value),
    })) },
  ]));
  content.push(...reportSignatures(defaultSignaturesConfig.rows));
  return reportLayout(content);
}

@Injectable()
export class ExpensesReportService {
  constructor(private readonly transactions: TenantTransactions, private readonly logos: LogoService) {}

  async generate(tenantId: string, user: AuthenticatedUser, query: MonthlyExpenseReportQueryDto): Promise<Buffer> {
    const data = await this.transactions.withTenantTx({ tenantId, userId: user.userId }, async (trx) => {
      const result = await sql<ReportData>`
        with bounds as (
          select make_date(${query.year}::int, ${query.month}::int, 1) as first_day,
                 (make_date(${query.year}::int, ${query.month}::int, 1) + interval '1 month')::date as next_month
        ),
        current_period as (
          select mb.* from monthly_balances mb cross join bounds b
           where mb.tenant_id = ${tenantId}::uuid and mb.year = ${query.year} and mb.month = ${query.month}
        ),
        previous_period as (
          select mb.* from monthly_balances mb cross join bounds b
           where mb.tenant_id = ${tenantId}::uuid and make_date(mb.year, mb.month, 1) = b.first_day - interval '1 month'
             and mb.closed_at is not null
        ),
        income as (
          select coalesce(sum(c.amount), 0.00) as amount from contributions c cross join bounds b
           where c.tenant_id = ${tenantId}::uuid and c.status = 'ACTIVE'
             and c.occurred_on >= b.first_day and c.occurred_on < b.next_month
        ),
        expenditure as (
          select coalesce(sum(e.amount), 0.00) as amount from expenses e cross join bounds b
           where e.tenant_id = ${tenantId}::uuid and e.status = 'ACTIVE'
             and e.occurred_on >= b.first_day and e.occurred_on < b.next_month
        ),
        categories as (
          select coalesce(jsonb_object_agg(category, total::text), '{}'::jsonb) as amounts
            from (select c.category_snapshot as category, sum(c.amount) as total
                    from contributions c cross join bounds b
                   where c.tenant_id = ${tenantId}::uuid and c.status = 'ACTIVE'
                     and c.occurred_on >= b.first_day and c.occurred_on < b.next_month group by c.category_snapshot) s
        ),
        kinds as (
          select coalesce(jsonb_object_agg(kind, total::text), '{}'::jsonb) as amounts
            from (select c.kind_snapshot as kind, sum(c.amount) as total
                    from contributions c cross join bounds b
                   where c.tenant_id = ${tenantId}::uuid and c.status = 'ACTIVE'
                     and c.occurred_on >= b.first_day and c.occurred_on < b.next_month group by c.kind_snapshot) s
        ),
        values_for_month as (
          select mb.closed_at, mb.closing_snapshot, mb.opening_source,
                 (pb.closed_at is not null and pb.closing_snapshot->>'accumulated' is null) as previous_invalid,
                 case when mb.closed_at is not null then (mb.closing_snapshot->>'opening')::numeric
                      when mb.id is not null then mb.opening_balance
                      when pb.closed_at is not null then (pb.closing_snapshot->>'accumulated')::numeric
                      else null end as opening,
                 case when mb.closed_at is not null then (mb.closing_snapshot->>'income')::numeric else i.amount end as income,
                 case when mb.closed_at is not null then (mb.closing_snapshot->>'expense')::numeric else x.amount end as expense,
                 case when mb.closed_at is not null then (mb.closing_snapshot->>'cash_on_hand')::numeric
                      else (v2_month_cash(${tenantId}::uuid, ${query.year}::int, ${query.month}::int,
                              v2_month_opening_cash(${tenantId}::uuid, ${query.year}::int, ${query.month}::int))->>'cash_on_hand')::numeric
                 end as cash
            from income i cross join expenditure x
            left join current_period mb on true left join previous_period pb on true
        )
        select t.name, t.document, t.timezone, ${LETTERHEAD_SQL}, up.display_name, v.opening_source,
               (v.closed_at is not null) as closed, v.previous_invalid,
               v.opening::text as opening, v.income::text as income, v.expense::text as expense,
               case when v.closed_at is not null then v.closing_snapshot->>'balance'
                    else (v.income - v.expense)::text end as balance, v.cash::text as cash_on_hand,
               -- O dinheiro em mãos já está nas entradas: acumulado = abertura + entradas − saídas
               case when v.closed_at is not null then v.closing_snapshot->>'final_balance'
                    else (v.income - v.expense)::text end as final_balance,
               case when v.closed_at is not null then v.closing_snapshot->>'accumulated'
                    when v.opening is null then null else (v.opening + v.income - v.expense)::text end as accumulated,
               case when v.closed_at is not null then v.closing_snapshot->>'bank'
                    when v.opening is null then null else (v.opening + v.income - v.expense - v.cash)::text end as bank,
               case when v.closed_at is not null then
                      (select coalesce(jsonb_object_agg(key, value), '{}'::jsonb)
                         from jsonb_each_text(coalesce(v.closing_snapshot->'income_by_category', '{}'::jsonb)))
                    else categories.amounts end as income_by_category,
               case when v.closed_at is not null then
                      (select coalesce(jsonb_object_agg(key, value), '{}'::jsonb)
                         from jsonb_each_text(coalesce(v.closing_snapshot->'income_by_kind', '{}'::jsonb)))
                    else kinds.amounts end as income_by_kind,
               (select coalesce(jsonb_agg(jsonb_build_object(
                  'date', to_char(e.occurred_on, 'YYYY-MM-DD'), 'description', e.description,
                  'notes', e.notes, 'category', ec.description, 'amount', e.amount::text
                ) order by ec.description nulls last, e.occurred_on, e.id), '[]'::jsonb)
                  from expenses e cross join bounds b
                  left join expense_categories ec on ec.tenant_id = e.tenant_id and ec.id = e.category_id
                 where e.tenant_id = ${tenantId}::uuid and e.status = 'ACTIVE'
                   and e.occurred_on >= b.first_day and e.occurred_on < b.next_month) as expenses
          from tenants t
          left join user_profiles up on up.user_id = ${user.userId}::uuid
          cross join values_for_month v cross join categories cross join kinds
         where t.id = ${tenantId}::uuid
      `.execute(trx);
      const row = result.rows[0];
      if (!row || row.income === null || row.expense === null || row.balance === null ||
          (row.previous_invalid && !row.closed && row.opening === null) ||
          (row.closed && (row.opening === null || row.cash_on_hand === null || row.final_balance === null || row.accumulated === null))) {
        throw new InternalServerErrorException({ code: "EXPENSE_REPORT_UNAVAILABLE" });
      }
      return row;
    });
    const logo = await this.logos.getForReport(tenantId, user.userId);
    return renderReport(expenseReportDocument(data, query.year, query.month, data.display_name || user.email || user.userId, new Date(), logo));
  }
}
