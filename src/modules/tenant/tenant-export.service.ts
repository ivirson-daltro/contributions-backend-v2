import { Injectable, NotFoundException } from "@nestjs/common";
import { AddressParts, formatAddressLine, formatCnpj, formatPhone } from "../../common/format/brazil";
import * as ExcelJS from "exceljs";
import { Kysely, RawBuilder, sql } from "kysely";
import { AuditService } from "../../common/audit/audit.service";
import { AuthenticatedUser } from "../../common/auth/authenticated-user";
import { Database, TenantTransactions } from "../../common/database/database.module";

type CellKind = "text" | "date" | "datetime" | "money" | "int" | "bool";

interface Column {
  header: string;
  key: string;
  kind?: CellKind;
  width?: number;
  labels?: Record<string, string>;
}

interface SheetSpec {
  name: string;
  columns: Column[];
  rows: Record<string, unknown>[];
}

export interface TenantExportOptions {
  includeMembers: boolean;
}

export interface TenantExportFile {
  buffer: Buffer;
  filename: string;
}

const STATUS_LABELS: Record<string, string> = {
  ACTIVE: "Ativo", VOIDED: "Cancelado", REVERSED: "Estornado",
  OPEN: "Em aberto", PAID: "Pago", CANCELED: "Cancelado",
  INACTIVE: "Inativo", TRANSFERRED: "Transferido", DECEASED: "Falecido",
};
const CATEGORY_LABELS: Record<string, string> = {
  TITHE: "Dízimos", OFFERING: "Ofertas", CONSTRUCTION_OFFERING: "Oferta de construção",
  MISSIONS: "Missões", INCOME: "Rendimentos", OTHER: "Outros",
};
const KIND_LABELS: Record<string, string> = {
  PIX: "Pix", CASH: "Dinheiro", CARD: "Cartão", TRANSFER: "Transferência", CHECK: "Cheque", OTHER: "Outros",
};
const PAYABLE_TYPE_LABELS: Record<string, string> = { MONTHLY: "Mensal", ONCE: "Única" };
const ORIGIN_LABELS: Record<string, string> = { MANUAL: "Manual", PAYABLE: "Conta a pagar" };
const OPENING_SOURCE_LABELS: Record<string, string> = {
  MANUAL: "Manual", CARRIED_OVER: "Transportado", ADJUSTED: "Ajustado",
};
const DIRECTION_LABELS: Record<string, string> = { DEPOSIT: "Depósito", WITHDRAWAL: "Saque" };
const WEEKDAY_LABELS: Record<string, string> = {
  0: "Domingo", 1: "Segunda-feira", 2: "Terça-feira", 3: "Quarta-feira", 4: "Quinta-feira", 5: "Sexta-feira", 6: "Sábado",
};

const MONEY_FORMAT = '"R$" #,##0.00;[Red]-"R$" #,##0.00';
const HEADER_FILL: ExcelJS.Fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF1F2937" } };

/** Datas de negócio chegam como texto `AAAA-MM-DD`; viram Date UTC para o Excel não deslocar o dia. */
function toExcelDate(value: unknown): Date | null {
  if (typeof value !== "string" || !value) return null;
  const [year, month, day] = value.slice(0, 10).split("-").map(Number);
  return new Date(Date.UTC(year, month - 1, day));
}

/** Timestamps chegam como texto `AAAA-MM-DD HH:MI` já no fuso da igreja. */
function toExcelDateTime(value: unknown): Date | null {
  if (typeof value !== "string" || !value) return null;
  const [date, time = "00:00"] = value.split(" ");
  const [year, month, day] = date.split("-").map(Number);
  const [hour, minute] = time.split(":").map(Number);
  return new Date(Date.UTC(year, month - 1, day, hour, minute));
}

function cellValue(column: Column, raw: unknown): ExcelJS.CellValue {
  if (raw === null || raw === undefined) return null;
  switch (column.kind) {
    case "date": return toExcelDate(raw);
    case "datetime": return toExcelDateTime(raw);
    case "money": return Number(raw);
    case "int": return Number(raw);
    case "bool": return raw ? "Sim" : "Não";
    default: {
      const text = String(raw);
      return column.labels?.[text] ?? text;
    }
  }
}

function addSheet(workbook: ExcelJS.Workbook, spec: SheetSpec): void {
  const sheet = workbook.addWorksheet(spec.name, { views: [{ state: "frozen", ySplit: 1 }] });
  sheet.columns = spec.columns.map((column) => ({
    header: column.header,
    key: column.key,
    width: column.width ?? (column.kind === "money" ? 16 : column.kind === "date" ? 13 : column.kind === "datetime" ? 18 : 22),
    style:
      column.kind === "money" ? { numFmt: MONEY_FORMAT }
      : column.kind === "date" ? { numFmt: "dd/mm/yyyy" }
      : column.kind === "datetime" ? { numFmt: "dd/mm/yyyy hh:mm" }
      : {},
  }));

  for (const row of spec.rows) {
    sheet.addRow(Object.fromEntries(spec.columns.map((column) => [column.key, cellValue(column, row[column.key])])));
  }

  const header = sheet.getRow(1);
  header.font = { bold: true, color: { argb: "FFFFFFFF" } };
  header.fill = HEADER_FILL;
  header.alignment = { vertical: "middle" };
  if (spec.columns.length > 0) {
    sheet.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: spec.columns.length } };
  }
}

@Injectable()
export class TenantExportService {
  constructor(
    private readonly transactions: TenantTransactions,
    private readonly audit: AuditService,
  ) {}

  async generate(tenantId: string, user: AuthenticatedUser, options: TenantExportOptions): Promise<TenantExportFile> {
    return this.transactions.withTenantTx({ tenantId, userId: user.userId }, async (trx) => {
      const tenant = (
        await sql<{
          name: string; slug: string; document: string | null; timezone: string; now_local: string; today: string;
          pastor_name: string | null; phone: string | null; email: string | null;
        } & AddressParts>`
          select name, slug, document, timezone, address_zip_code, address_street, address_number, address_complement,
                 address_neighborhood, address_city, address_state, pastor_name, phone, email,
                 to_char(now() at time zone timezone, 'YYYY-MM-DD HH24:MI') as now_local,
                 to_char(now() at time zone timezone, 'YYYY-MM-DD') as today
            from tenants where id = ${tenantId}::uuid
        `.execute(trx)
      ).rows[0];
      if (!tenant) throw new NotFoundException({ code: "NOT_FOUND" });

      const issuer = (
        await sql<{ display_name: string | null }>`
          select display_name from user_profiles where user_id = ${user.userId}::uuid
        `.execute(trx)
      ).rows[0]?.display_name || user.email || user.userId;

      const sheets = await this.loadSheets(trx, tenantId, tenant.timezone, options);

      const workbook = new ExcelJS.Workbook();
      workbook.creator = "IBG";
      workbook.created = new Date();

      addSheet(workbook, {
        name: "Resumo",
        columns: [
          { header: "Informação", key: "label", width: 32 },
          { header: "Valor", key: "value", width: 48 },
        ],
        rows: [
          { label: "Igreja", value: tenant.name },
          { label: "CNPJ", value: formatCnpj(tenant.document) },
          { label: "Endereço", value: formatAddressLine(tenant) },
          { label: "Pastor", value: tenant.pastor_name ?? "" },
          { label: "Telefone", value: formatPhone(tenant.phone) },
          { label: "E-mail", value: tenant.email ?? "" },
          { label: "Gerado em", value: tenant.now_local.split(" ").map((part, index) => index === 0 ? part.split("-").reverse().join("/") : part).join(" ") },
          { label: "Gerado por", value: issuer },
          { label: "Fuso horário", value: tenant.timezone },
          { label: "Dados de membros", value: options.includeMembers ? "Incluídos" : "Não incluídos" },
          ...sheets.map((sheet) => ({ label: `Registros — ${sheet.name}`, value: String(sheet.rows.length) })),
        ],
      });
      for (const sheet of sheets) addSheet(workbook, sheet);

      const buffer = Buffer.from(await workbook.xlsx.writeBuffer());

      await this.audit.record(trx, {
        action: "TENANT_EXPORT_REQUESTED",
        entity: "tenant",
        entityId: tenantId,
        after: {
          format: "XLSX",
          includeMembers: options.includeMembers,
          rows: Object.fromEntries(sheets.map((sheet) => [sheet.name, sheet.rows.length])),
        },
      });

      return { buffer, filename: `exportacao-${tenant.slug}-${tenant.today}.xlsx` };
    });
  }

  private async loadSheets(
    trx: Kysely<Database>,
    tenantId: string,
    timezone: string,
    { includeMembers }: TenantExportOptions,
  ): Promise<SheetSpec[]> {
    const ts = (column: string) => sql`to_char(${sql.ref(column)} at time zone ${timezone}, 'YYYY-MM-DD HH24:MI')`;
    const rows = async (query: RawBuilder<unknown>) =>
      (await query.execute(trx)).rows as Record<string, unknown>[];

    const sheets: SheetSpec[] = [];

    if (includeMembers) {
      sheets.push({
        name: "Membros",
        columns: [
          { header: "Nome", key: "name", width: 32 },
          { header: "Tipo", key: "member_type" },
          { header: "Situação", key: "status", labels: STATUS_LABELS, width: 14 },
          { header: "Telefone", key: "phone", width: 16 },
          { header: "E-mail", key: "email", width: 28 },
          { header: "Gênero", key: "gender", width: 12 },
          { header: "Nascimento", key: "birth_date", kind: "date" },
          { header: "Entrada", key: "entry_date", kind: "date" },
          { header: "Batismo", key: "baptism_date", kind: "date" },
          { header: "CEP", key: "zip_code", width: 11 },
          { header: "Logradouro", key: "street", width: 30 },
          { header: "Número", key: "number", width: 9 },
          { header: "Complemento", key: "complement" },
          { header: "Bairro", key: "neighborhood" },
          { header: "Cidade", key: "city" },
          { header: "UF", key: "state", width: 6 },
          { header: "Consentimento LGPD", key: "consent_at", kind: "datetime", width: 20 },
          { header: "Cadastrado em", key: "created_at", kind: "datetime" },
          { header: "Excluído em", key: "deleted_at", kind: "datetime" },
        ],
        rows: await rows(sql`
          select m.name, mt.description as member_type, m.status, m.phone, m.email, m.gender,
                 m.birth_date::text, m.entry_date::text, m.baptism_date::text,
                 m.zip_code, m.street, m.number, m.complement, m.neighborhood, m.city, m.state,
                 ${ts("m.consent_at")} as consent_at, ${ts("m.created_at")} as created_at,
                 ${ts("m.deleted_at")} as deleted_at
            from members m
            join member_types mt on mt.tenant_id = m.tenant_id and mt.id = m.member_type_id
           where m.tenant_id = ${tenantId}::uuid
           order by m.deleted_at nulls first, lower(m.name)
        `),
      });
    }

    sheets.push({
      name: "Contribuições",
      columns: [
        { header: "Data", key: "occurred_on", kind: "date" },
        ...(includeMembers ? [{ header: "Membro", key: "member_name", width: 32 } as Column] : []),
        { header: "Tipo", key: "type_description" },
        { header: "Categoria", key: "category_snapshot", labels: CATEGORY_LABELS, width: 20 },
        { header: "Meio de recebimento", key: "method_description" },
        { header: "Forma", key: "kind_snapshot", labels: KIND_LABELS, width: 14 },
        { header: "Valor", key: "amount", kind: "money" },
        { header: "Observação", key: "observation", width: 36 },
        { header: "Situação", key: "status", labels: STATUS_LABELS, width: 12 },
        { header: "Cancelado em", key: "voided_at", kind: "datetime" },
        { header: "Motivo do cancelamento", key: "void_reason", width: 30 },
        { header: "Lançado em", key: "created_at", kind: "datetime" },
      ],
      rows: await rows(sql`
        select c.occurred_on::text, m.name as member_name, ct.description as type_description,
               c.category_snapshot, pm.description as method_description, c.kind_snapshot,
               c.amount::text, c.observation, c.status, ${ts("c.voided_at")} as voided_at, c.void_reason,
               ${ts("c.created_at")} as created_at
          from contributions c
          join contribution_types ct on ct.tenant_id = c.tenant_id and ct.id = c.contribution_type_id
          join payment_methods pm on pm.tenant_id = c.tenant_id and pm.id = c.payment_method_id
          left join members m on m.tenant_id = c.tenant_id and m.id = c.member_id
         where c.tenant_id = ${tenantId}::uuid
         order by c.occurred_on, c.created_at
      `),
    });

    sheets.push({
      name: "Despesas",
      columns: [
        { header: "Data", key: "occurred_on", kind: "date" },
        { header: "Descrição", key: "description", width: 32 },
        { header: "Categoria", key: "category" },
        { header: "Meio de pagamento", key: "method_description" },
        { header: "Forma", key: "kind_snapshot", labels: KIND_LABELS, width: 14 },
        { header: "Valor", key: "amount", kind: "money" },
        { header: "Observações", key: "notes", width: 36 },
        { header: "Origem", key: "origin", labels: ORIGIN_LABELS, width: 16 },
        { header: "Situação", key: "status", labels: STATUS_LABELS, width: 12 },
        { header: "Cancelado em", key: "voided_at", kind: "datetime" },
        { header: "Motivo do cancelamento", key: "void_reason", width: 30 },
        { header: "Lançado em", key: "created_at", kind: "datetime" },
      ],
      rows: await rows(sql`
        select e.occurred_on::text, e.description, ec.description as category,
               pm.description as method_description, e.kind_snapshot, e.amount::text, e.notes,
               e.origin, e.status, ${ts("e.voided_at")} as voided_at, e.void_reason,
               ${ts("e.created_at")} as created_at
          from expenses e
          left join expense_categories ec on ec.tenant_id = e.tenant_id and ec.id = e.category_id
          left join payment_methods pm on pm.tenant_id = e.tenant_id and pm.id = e.payment_method_id
         where e.tenant_id = ${tenantId}::uuid
         order by e.occurred_on, e.created_at
      `),
    });

    sheets.push({
      name: "Contas a pagar",
      columns: [
        { header: "Descrição", key: "description", width: 32 },
        { header: "Recorrência", key: "type", labels: PAYABLE_TYPE_LABELS, width: 13 },
        { header: "Categoria", key: "category" },
        { header: "Valor previsto", key: "amount", kind: "money" },
        { header: "Dia de vencimento", key: "due_day", kind: "int", width: 12 },
        { header: "Vencimento", key: "due_date", kind: "date" },
        { header: "Início", key: "start_date", kind: "date" },
        { header: "Fim", key: "end_date", kind: "date" },
        { header: "Ativa", key: "active", kind: "bool", width: 9 },
        { header: "Observações", key: "notes", width: 36 },
        { header: "Cadastrada em", key: "created_at", kind: "datetime" },
      ],
      rows: await rows(sql`
        select p.description, p.type, ec.description as category, p.amount::text, p.due_day,
               p.due_date::text, p.start_date::text, p.end_date::text, p.active, p.notes,
               ${ts("p.created_at")} as created_at
          from payables p
          left join expense_categories ec on ec.tenant_id = p.tenant_id and ec.id = p.category_id
         where p.tenant_id = ${tenantId}::uuid
         order by lower(coalesce(p.description, '')), p.created_at
      `),
    });

    sheets.push({
      name: "Parcelas e pagamentos",
      columns: [
        { header: "Conta", key: "description", width: 32 },
        { header: "Competência", key: "competence", width: 12 },
        { header: "Vencimento", key: "due_date", kind: "date" },
        { header: "Valor previsto", key: "amount", kind: "money" },
        { header: "Situação da parcela", key: "status", labels: STATUS_LABELS, width: 14 },
        { header: "Motivo do cancelamento", key: "cancel_reason", width: 30 },
        { header: "Pago em", key: "paid_at", kind: "date" },
        { header: "Valor pago", key: "paid_amount", kind: "money" },
        { header: "Situação do pagamento", key: "payment_status", labels: STATUS_LABELS, width: 14 },
        { header: "Motivo do estorno", key: "reverse_reason", width: 30 },
        { header: "Observações do pagamento", key: "payment_notes", width: 30 },
      ],
      rows: await rows(sql`
        select coalesce(o.description_snapshot, p.description) as description,
               lpad(o.competence_month::text, 2, '0') || '/' || o.competence_year as competence,
               o.due_date::text, o.amount::text, o.status, o.cancel_reason,
               pay.paid_at::text, pay.paid_amount::text, pay.status as payment_status,
               pay.reverse_reason, pay.notes as payment_notes
          from payable_occurrences o
          join payables p on p.tenant_id = o.tenant_id and p.id = o.payable_id
          left join payments pay on pay.tenant_id = o.tenant_id and pay.occurrence_id = o.id
         where o.tenant_id = ${tenantId}::uuid
         order by o.competence_year, o.competence_month, lower(coalesce(o.description_snapshot, p.description, '')),
                  pay.created_at nulls first
      `),
    });

    sheets.push({
      name: "Fechamentos mensais",
      columns: [
        { header: "Ano", key: "year", kind: "int", width: 8 },
        { header: "Mês", key: "month", kind: "int", width: 6 },
        { header: "Saldo inicial", key: "opening_balance", kind: "money" },
        { header: "Origem do saldo", key: "opening_source", labels: OPENING_SOURCE_LABELS, width: 15 },
        { header: "Dinheiro em mãos inicial", key: "opening_cash", kind: "money", width: 20 },
        { header: "Saldo em mãos", key: "cash_on_hand", kind: "money" },
        { header: "Motivo do ajuste", key: "adjustment_reason", width: 30 },
        { header: "Observações", key: "notes", width: 30 },
        { header: "Fechado em", key: "closed_at", kind: "datetime" },
        { header: "Reaberto em", key: "reopened_at", kind: "datetime" },
        { header: "Motivo da reabertura", key: "reopen_reason", width: 30 },
      ],
      rows: await rows(sql`
        select year, month, opening_balance::text, opening_source, opening_cash::text, cash_on_hand::text,
               adjustment_reason, notes, ${ts("closed_at")} as closed_at, ${ts("reopened_at")} as reopened_at,
               reopen_reason
          from monthly_balances
         where tenant_id = ${tenantId}::uuid
         order by year, month
      `),
    });

    sheets.push({
      name: "Saldo em mãos semanal",
      columns: [
        { header: "Semana iniciada em", key: "week_start", kind: "date", width: 18 },
        { header: "Valor", key: "amount", kind: "money" },
        { header: "Observações", key: "notes", width: 36 },
      ],
      rows: await rows(sql`
        select week_start::text, amount::text, notes
          from cash_on_hand_entries
         where tenant_id = ${tenantId}::uuid
         order by week_start
      `),
    });

    sheets.push({
      name: "Depósitos e saques",
      columns: [
        { header: "Data", key: "occurred_on", kind: "date" },
        { header: "Operação", key: "direction", labels: DIRECTION_LABELS, width: 12 },
        { header: "Valor", key: "amount", kind: "money" },
        { header: "Observações", key: "notes", width: 36 },
      ],
      rows: await rows(sql`
        select occurred_on::text, direction, amount::text, notes
          from cash_transfers
         where tenant_id = ${tenantId}::uuid
         order by occurred_on, created_at
      `),
    });

    sheets.push({
      name: "Escala do mês",
      columns: [
        { header: "Mês", key: "period", width: 9 },
        { header: "Data", key: "entry_date", kind: "date" },
        { header: "Tipo", key: "kind", labels: { SERVICE: "Culto regular", EVENT: "Atividade", REMINDER: "Lembrete" }, width: 16 },
        { header: "Horário", key: "starts_at", width: 9 },
        { header: "Culto / atividade / lembrete", key: "title", width: 30 },
        { header: "Destaque", key: "tag", width: 12 },
        { header: "Responsável", key: "ministry", width: 24 },
        { header: "Dirigente", key: "leader", width: 26 },
        { header: "Mensagem / preletor", key: "speaker", width: 26 },
        { header: "Observações", key: "notes", width: 30 },
      ],
      rows: await rows(sql`
        select e.year || '-' || lpad(e.month::text, 2, '0') as period, e.entry_date::text, e.kind, to_char(e.starts_at, 'HH24:MI') as starts_at, e.title, e.tag,
               m.description as ministry, e.leader, e.speaker, e.notes
          from schedule_entries e
          left join ministries m on m.tenant_id = e.tenant_id and m.id = e.ministry_id
         where e.tenant_id = ${tenantId}::uuid
         order by e.year, e.month, e.entry_date nulls last, e.starts_at nulls first, e.sort_order
      `),
    });

    sheets.push({
      name: "Cultos regulares",
      columns: [
        { header: "Culto", key: "name", width: 28 },
        { header: "Dia da semana", key: "weekday", labels: WEEKDAY_LABELS, width: 16 },
        { header: "Horário", key: "starts_at", width: 9 },
        { header: "Entra na escala", key: "in_schedule", kind: "bool", width: 15 },
        { header: "Tem mensagem", key: "has_message", kind: "bool", width: 14 },
        { header: "Ativo", key: "active", kind: "bool", width: 9 },
      ],
      rows: await rows(sql`
        select name, weekday::text, to_char(starts_at, 'HH24:MI') as starts_at, in_schedule, has_message, active
          from regular_services
         where tenant_id = ${tenantId}::uuid
         order by sort_order, weekday, starts_at
      `),
    });

    sheets.push({
      name: "Cadastros auxiliares",
      columns: [
        { header: "Cadastro", key: "catalog", width: 22 },
        { header: "Descrição", key: "description", width: 32 },
        { header: "Classificação", key: "classification", width: 22 },
        { header: "Ativo", key: "active", kind: "bool", width: 9 },
      ],
      rows: (
        await rows(sql`
          select 'Tipo de membro' as catalog, description, null as classification, active from member_types where tenant_id = ${tenantId}::uuid
          union all
          select 'Tipo de contribuição', description, category, active from contribution_types where tenant_id = ${tenantId}::uuid
          union all
          select case flow when 'INCOME' then 'Meio de recebimento' else 'Meio de pagamento' end, description, kind, active
            from payment_methods where tenant_id = ${tenantId}::uuid
          union all
          select 'Categoria de despesa', description, null, active from expense_categories where tenant_id = ${tenantId}::uuid
          union all
          select 'Ministério', description, null, active from ministries where tenant_id = ${tenantId}::uuid
          order by 1, 2
        `)
      ).map((row) => ({
        ...row,
        classification: row.classification
          ? CATEGORY_LABELS[String(row.classification)] ?? KIND_LABELS[String(row.classification)] ?? row.classification
          : null,
      })),
    });

    return sheets;
  }
}
