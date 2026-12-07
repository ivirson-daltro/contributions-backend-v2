import { Injectable, InternalServerErrorException } from "@nestjs/common";
import { sql } from "kysely";
import type { Content, TableCell, TDocumentDefinitions } from "pdfmake/interfaces";
import { AuthenticatedUser } from "../../common/auth/authenticated-user";
import { TenantTransactions } from "../../common/database/database.module";
import { LETTERHEAD_SQL, LetterheadColumns, renderReport, reportHeader, reportLayout } from "../../common/pdf/report-layout";
import { LogoService } from "../settings/logo.service";
import { RegularService, ScheduleMonth, ScheduledService } from "./schedule.service";

interface Header extends LetterheadColumns {
  name: string;
  document: string | null;
  timezone: string;
  display_name: string | null;
  logo?: string | null;
}

export const MONTH_NAMES = [
  "JANEIRO", "FEVEREIRO", "MARÇO", "ABRIL", "MAIO", "JUNHO",
  "JULHO", "AGOSTO", "SETEMBRO", "OUTUBRO", "NOVEMBRO", "DEZEMBRO",
];
const WEEKDAY_NAMES = ["Domingo", "Segunda-feira", "Terça-feira", "Quarta-feira", "Quinta-feira", "Sexta-feira", "Sábado"];
const WEEKDAYS = ["DOMINGO", "SEGUNDA-FEIRA", "TERÇA-FEIRA", "QUARTA-FEIRA", "QUINTA-FEIRA", "SEXTA-FEIRA", "SÁBADO"];
/** Ordem dos blocos: segunda a sábado e, por último, domingo (como no calendário da igreja) */
const WEEKDAY_ORDER = [1, 2, 3, 4, 5, 6, 0];

const dayMonth = (date: string) => `${date.slice(8, 10)}/${date.slice(5, 7)}`;
const weekdayOf = (date: string) => new Date(`${date}T12:00:00Z`).getUTCDay();
const cell = (text: string, extra: Record<string, unknown> = {}): TableCell => ({ text, margin: [0, 2, 0, 2], ...extra }) as TableCell;
const head = (text: string, extra: Record<string, unknown> = {}): TableCell =>
  cell(text, { bold: true, alignment: "center", fillColor: "#eeeeee", ...extra });

/** Dirigente com o destaque na frente (ex.: "EBD – Dc. Fulano"; sem dirigente, só "EBD") */
function leaderCell(service: ScheduledService, extra: Record<string, unknown> = {}): TableCell {
  const leader: Content[] = [];
  // o travessão só separa o destaque do nome: sem dirigente, sai só o destaque
  if (service.tag) leader.push({ text: service.leader ? `${service.tag} – ` : service.tag, bold: true });
  if (service.leader) leader.push({ text: service.leader });
  return cell("", { text: leader.length ? leader : "—", ...extra });
}

/** Cultos regulares do mês, um grupo por culto, na ordem dos dias e, no dia, do horário */
interface ServiceBlock { weekday: number; name: string; startsAt: string | null; hasMessage: boolean; rows: ScheduledService[] }

function serviceBlocks(services: ScheduledService[]): ServiceBlock[] {
  const blocks = new Map<string, ServiceBlock>();
  for (const service of services) {
    const weekday = weekdayOf(service.date);
    const key = `${weekday}|${service.regularServiceId ?? `${service.name}|${service.startsAt}`}`;
    const block = blocks.get(key) ?? { weekday, name: service.name, startsAt: service.startsAt, hasMessage: false, rows: [] };
    block.hasMessage ||= service.hasMessage || !!service.speaker;
    block.rows.push(service);
    blocks.set(key, block);
  }
  return [...blocks.values()].sort((a, b) =>
    WEEKDAY_ORDER.indexOf(a.weekday) - WEEKDAY_ORDER.indexOf(b.weekday) || (a.startsAt ?? "").localeCompare(b.startsAt ?? ""));
}

/** Sigla da igreja pelas iniciais do nome (ex.: "Igreja Batista Getsêmani" → "IBG"), sem preposições */
export function churchInitials(name: string): string {
  const skip = new Set(["de", "da", "do", "das", "dos", "e", "em", "na", "no"]);
  return name.split(/[\s-]+/).filter((word) => word && !skip.has(word.toLowerCase()))
    .map((word) => word[0].toLocaleUpperCase("pt-BR")).join("");
}

/** "Calendário de Atividades IBG – DEZEMBRO/2026" */
export function calendarTitle(churchName: string, year: number, month: number): string {
  const initials = churchInitials(churchName);
  return `Calendário de Atividades${initials ? ` ${initials}` : ""} – ${MONTH_NAMES[month - 1]}/${year}`;
}

/** Nome do arquivo: o título, com "-" no lugar da barra (que não pode em nome de arquivo) */
export function calendarFileName(churchName: string, year: number, month: number): string {
  return `${calendarTitle(churchName, year, month).replace("/", "-")}.pdf`;
}

/** Quadro com borda: avisos do mês, atividades e lembretes, cultos regulares */
function box(stack: Content[], margin: [number, number, number, number] = [0, 0, 0, 0]): Content {
  return {
    table: { widths: ["*"], body: [[{ stack, margin: [4, 3, 4, 3] }]] },
    layout: { hLineWidth: () => 0.8, vLineWidth: () => 0.8 },
    margin,
  };
}

/** Uma linha por dia da semana (segunda a domingo): "Domingo: Culto da manhã às 09:00; Culto da noite às 18:00." */
function regularServiceLines(services: Pick<RegularService, "name" | "weekday" | "startsAt">[]): Content[] {
  return WEEKDAY_ORDER.flatMap((weekday) => {
    const day = services.filter((service) => service.weekday === weekday)
      .sort((a, b) => a.startsAt.localeCompare(b.startsAt));
    if (!day.length) return [];
    return [{
      text: [{ text: `${WEEKDAY_NAMES[weekday]}: `, bold: true }, { text: `${day.map((service) => `${service.name} às ${service.startsAt}`).join("; ")}.` }],
      margin: [0, 1, 0, 1],
    } as Content];
  });
}

export function scheduleDocument(
  header: Header, issuer: string, data: ScheduleMonth, generatedAt: Date,
  regularServices: Pick<RegularService, "name" | "weekday" | "startsAt">[] = [],
): TDocumentDefinitions {
  const content: Content[] = reportHeader(header, calendarTitle(header.name, data.year, data.month), null, issuer, generatedAt);
  // avisos do mês em destaque, num quadro com borda
  if (data.notes) content.push(box([{ text: data.notes }], [0, 0, 0, 10]));

  // uma tabela por dia da semana (como o calendário em papel): uma linha por data e, para cada culto do dia,
  // um grupo de colunas com o nome do culto no cabeçalho — DIRIGENTE e, se o culto tem mensagem, MENSAGEM
  const blocks = serviceBlocks(data.services);
  for (const weekday of WEEKDAY_ORDER) {
    const day = blocks.filter((block) => block.weekday === weekday);
    if (!day.length) continue;
    const groupRow: TableCell[] = [head("DATA", { rowSpan: 2 })];
    const columnRow: TableCell[] = [{} as TableCell];
    const widths: (number | string)[] = [44];
    for (const block of day) {
      const span = block.hasMessage ? 2 : 1;
      groupRow.push(head(block.name.toUpperCase(), { colSpan: span }), ...(span === 2 ? [{} as TableCell] : []));
      columnRow.push(head("DIRIGENTE"), ...(block.hasMessage ? [head("MENSAGEM")] : []));
      widths.push(...Array(span).fill("*"));
    }
    const dates = [...new Set(day.flatMap((block) => block.rows.map((row) => row.date)))].sort();
    const body: TableCell[][] = [groupRow, columnRow, ...dates.map((date) => {
      const row: TableCell[] = [cell(dayMonth(date), { bold: true, alignment: "center" })];
      for (const block of day) {
        const service = block.rows.find((item) => item.date === date);
        row.push(service ? leaderCell(service, { alignment: "center" }) : cell(""));
        if (block.hasMessage) row.push(cell(service?.speaker ?? (service ? "—" : ""), { alignment: "center" }));
      }
      return row;
    })];
    content.push(
      { text: WEEKDAYS[weekday], style: "section" },
      {
        table: { headerRows: 2, widths, body, dontBreakRows: true },
        layout: { hLineWidth: () => 0.6, vLineWidth: () => 0.6 },
        fontSize: widths.length > 4 ? 8.5 : undefined,
      },
    );
  }

  // atividades (com data) e depois lembretes, numa lista só, como no calendário em papel
  const items: Content[][] = [
    ...data.events.map((event) => [
      { text: `${dayMonth(event.date)}${event.startsAt ? ` às ${event.startsAt}` : ""} – `, bold: true },
      { text: event.title },
      ...(event.ministry ? [{ text: ` (${event.ministry})` }] : []),
    ] as Content[]),
    ...data.reminders.map((reminder) => [
      { text: reminder.title },
      ...(reminder.ministry ? [{ text: ` (${reminder.ministry})` }] : []),
    ] as Content[]),
  ];
  if (items.length) {
    content.push({ text: "ATIVIDADES / LEMBRETES", style: "section" }, box(items.map((parts, index) => ({
      text: [...parts, { text: index === items.length - 1 ? "." : ";" }],
      margin: [0, 1, 0, 1],
    }) as Content)));
  }

  // por último, os cultos regulares ativos da igreja com os horários
  const lines = regularServiceLines(regularServices);
  if (lines.length) content.push({ text: "CULTOS REGULARES", style: "section" }, box(lines));
  return reportLayout(content);
}

@Injectable()
export class ScheduleReportService {
  constructor(private readonly transactions: TenantTransactions, private readonly logos: LogoService) {}

  async generate(tenantId: string, user: AuthenticatedUser, data: ScheduleMonth): Promise<{ pdf: Buffer; fileName: string }> {
    const { header, regularServices } = await this.transactions.withTenantTx({ tenantId, userId: user.userId }, async (trx) => {
      const services = await sql<Pick<RegularService, "name" | "weekday" | "startsAt">>`
        select name, weekday, to_char(starts_at, 'HH24:MI') as "startsAt"
          from regular_services where tenant_id = ${tenantId}::uuid and active
         order by weekday, starts_at, sort_order
      `.execute(trx);
      const rows = await sql<Header>`
        select t.name, t.document, t.timezone, ${LETTERHEAD_SQL}, up.display_name
          from tenants t left join user_profiles up on up.user_id = ${user.userId}::uuid
         where t.id = ${tenantId}::uuid
      `.execute(trx);
      if (!rows.rows[0]) throw new InternalServerErrorException({ code: "INTERNAL" });
      return { header: rows.rows[0], regularServices: services.rows.map((row) => ({ ...row, weekday: Number(row.weekday) })) };
    });
    const logo = await this.logos.getForReport(tenantId, user.userId);
    const pdf = await renderReport(scheduleDocument({ ...header, logo }, header.display_name || user.email || user.userId, data, new Date(), regularServices));
    return { pdf, fileName: calendarFileName(header.name, data.year, data.month) };
  }
}
