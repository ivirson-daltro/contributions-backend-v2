import { BadRequestException, ConflictException, Injectable, UnprocessableEntityException } from "@nestjs/common";
import { Kysely, sql } from "kysely";
import { AuditService } from "../../common/audit/audit.service";
import { Database, TenantTransactions } from "../../common/database/database.module";
import { RegularServicesDto, ScheduleMonthDto } from "./schedule.dto";

interface Context { tenantId: string; userId: string }

export interface RegularService {
  id: string; name: string; weekday: number; startsAt: string; active: boolean; hasMessage: boolean; inSchedule: boolean; sortOrder: number;
}

/** Culto regular numa data do mês, com o que já foi escalado */
export interface ScheduledService {
  date: string;
  regularServiceId: string | null;
  name: string;
  startsAt: string | null;
  /** O culto tem mensagem (preletor)? Gravado de culto removido conta como sim */
  hasMessage: boolean;
  tag: string | null;
  leader: string | null;
  speaker: string | null;
}

/** Atividade do mês: data, horário opcional, descrição e responsável opcional */
export interface ScheduleEvent {
  id: string;
  date: string;
  startsAt: string | null;
  title: string;
  ministryId: string | null;
  ministry: string | null;
}

/** Lembrete do mês: descrição e responsável opcional, sem data */
export interface ScheduleReminder {
  id: string;
  title: string;
  ministryId: string | null;
  ministry: string | null;
}

export interface ScheduleMonth {
  year: number;
  month: number;
  version: number;
  notes: string | null;
  updatedAt: string | null;
  services: ScheduledService[];
  events: ScheduleEvent[];
  reminders: ScheduleReminder[];
  /** Ministérios ativos (e os inativos já usados no mês), para o formulário */
  ministries: { id: string; description: string; active: boolean }[];
  /** Nomes já usados como dirigente/preletor, para sugerir na digitação */
  suggestions: string[];
}

const pad = (value: number) => String(value).padStart(2, "0");

/** Datas do mês (AAAA-MM-DD) com o dia da semana (0 = domingo) */
export function monthDates(year: number, month: number): { date: string; weekday: number }[] {
  const days = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return Array.from({ length: days }, (_, index) => {
    const day = new Date(Date.UTC(year, month - 1, index + 1));
    return { date: `${year}-${pad(month)}-${pad(index + 1)}`, weekday: day.getUTCDay() };
  });
}

@Injectable()
export class ScheduleService {
  constructor(private readonly transactions: TenantTransactions, private readonly audit: AuditService) {}

  // ------------------------------------------------------------------ cultos regulares (parâmetro)

  listRegularServices({ tenantId, userId }: Context) {
    return this.transactions.withTenantTx({ tenantId, userId }, (trx) => this.findRegularServices(trx, tenantId));
  }

  /** Substitui a lista de cultos regulares; os removidos continuam nas escalas já feitas (com nome e horário gravados) */
  replaceRegularServices({ tenantId, userId }: Context, body: RegularServicesDto) {
    const slots = body.services.map((service) => `${service.weekday}-${service.startsAt}`);
    if (new Set(slots).size !== slots.length) {
      throw new UnprocessableEntityException({ code: "DUPLICATE_SLOT", detail: "Há dois cultos no mesmo dia e horário." });
    }
    return this.transactions.withTenantTx({ tenantId, userId }, async (trx) => {
      await sql`select id from tenants where id = ${tenantId}::uuid for update`.execute(trx);
      const before = await this.findRegularServices(trx, tenantId);
      const existing = new Set(before.map((service) => service.id));
      if (body.services.some((service) => service.id && !existing.has(service.id))) {
        throw new BadRequestException({ code: "INVALID_REFERENCE", detail: "Culto regular inválido." });
      }
      const keep = body.services.flatMap((service) => (service.id ? [service.id] : []));
      await sql`delete from regular_services where tenant_id = ${tenantId}::uuid and not (id = any(${keep}::uuid[]))`.execute(trx);
      for (const [index, service] of body.services.entries()) {
        if (service.id) {
          await sql`
            update regular_services set name = ${service.name}, weekday = ${service.weekday}, starts_at = ${service.startsAt}::time,
                   active = ${service.active}, has_message = ${service.hasMessage},
                   in_schedule = ${service.inSchedule}, sort_order = ${index}
             where tenant_id = ${tenantId}::uuid and id = ${service.id}::uuid
          `.execute(trx);
        } else {
          await sql`
            insert into regular_services (tenant_id, name, weekday, starts_at, active, has_message, in_schedule, sort_order)
            values (${tenantId}::uuid, ${service.name}, ${service.weekday}, ${service.startsAt}::time, ${service.active},
                    ${service.hasMessage}, ${service.inSchedule}, ${index})
          `.execute(trx);
        }
      }
      await sql`set constraints regular_services_slot_uk immediate`.execute(trx);
      const after = await this.findRegularServices(trx, tenantId);
      await this.audit.record(trx, { action: "REGULAR_SERVICES_UPDATED", entity: "tenant", entityId: tenantId, before, after });
      return after;
    });
  }

  // ------------------------------------------------------------------ escala do mês

  getMonth({ tenantId, userId }: Context, year: number, month: number): Promise<ScheduleMonth> {
    checkMonth(year, month);
    return this.transactions.withTenantTx({ tenantId, userId }, (trx) => this.findMonth(trx, tenantId, year, month));
  }

  saveMonth({ tenantId, userId }: Context, year: number, month: number, body: ScheduleMonthDto): Promise<ScheduleMonth> {
    checkMonth(year, month);
    const prefix = `${year}-${pad(month)}-`;
    const dates = new Map(monthDates(year, month).map((day) => [day.date, day.weekday]));
    const reminders = body.reminders ?? [];
    if ([...body.services, ...body.events].some((item) => !item.date.startsWith(prefix) || !dates.has(item.date))) {
      throw new UnprocessableEntityException({ code: "OUT_OF_MONTH", detail: "Há datas fora do mês da escala." });
    }
    const keys = body.services.map((service) => `${service.date}|${service.regularServiceId}`);
    if (new Set(keys).size !== keys.length) {
      throw new UnprocessableEntityException({ code: "DUPLICATE_SERVICE", detail: "O mesmo culto aparece duas vezes na mesma data." });
    }
    return this.transactions.withTenantTx({ tenantId, userId }, async (trx) => {
      const current = (await sql<{ version: number }>`
        select version from schedule_months
         where tenant_id = ${tenantId}::uuid and year = ${year} and month = ${month} for update
      `.execute(trx)).rows[0];
      if ((current?.version ?? 0) !== body.version) {
        throw new ConflictException({ code: "STALE_VERSION", detail: "A escala deste mês foi alterada por outra pessoa. Recarregue para continuar." });
      }
      const before = await this.findMonth(trx, tenantId, year, month);

      // cultos regulares da própria igreja, no dia da semana certo
      const services = new Map((await this.findRegularServices(trx, tenantId)).map((service) => [service.id, service]));
      for (const item of body.services) {
        const service = services.get(item.regularServiceId);
        if (!service || service.weekday !== dates.get(item.date)) {
          throw new UnprocessableEntityException({ code: "INVALID_REFERENCE", detail: "Culto regular inválido para a data." });
        }
        if (!service.inSchedule) {
          throw new UnprocessableEntityException({
            code: "SERVICE_NOT_IN_SCHEDULE", detail: `O culto "${service.name}" não entra na escala.`,
          });
        }
        if (item.speaker && !service.hasMessage) {
          throw new UnprocessableEntityException({
            code: "SERVICE_WITHOUT_MESSAGE", detail: `O culto "${service.name}" não tem mensagem: deixe o preletor em branco.`,
          });
        }
      }
      // ministérios da própria igreja; inativo só se já estava no mês
      const ministries = new Map((await sql<{ id: string; active: boolean }>`
        select id, active from ministries where tenant_id = ${tenantId}::uuid
      `.execute(trx)).rows.map((row) => [row.id, row.active]));
      const usedBefore = new Set([...before.events, ...before.reminders].map((item) => item.ministryId));
      for (const item of [...body.events, ...reminders]) {
        if (!item.ministryId) continue;
        const active = ministries.get(item.ministryId);
        if (active === undefined || (!active && !usedBefore.has(item.ministryId))) {
          throw new UnprocessableEntityException({ code: "INVALID_REFERENCE", detail: "Ministério inválido ou inativo." });
        }
      }

      await sql`
        insert into schedule_months (tenant_id, year, month, notes, updated_by)
        values (${tenantId}::uuid, ${year}, ${month}, ${body.notes ?? null}, ${userId}::uuid)
        on conflict (tenant_id, year, month) do update
           set notes = excluded.notes, version = schedule_months.version + 1, updated_at = now(), updated_by = excluded.updated_by
      `.execute(trx);
      await sql`delete from schedule_entries where tenant_id = ${tenantId}::uuid and year = ${year} and month = ${month}`.execute(trx);
      // só grava o culto que tem algo escalado; os vazios continuam aparecendo a partir dos cultos regulares
      for (const item of body.services.filter((entry) => entry.tag || entry.leader || entry.speaker)) {
        const service = services.get(item.regularServiceId)!;
        await sql`
          insert into schedule_entries (tenant_id, year, month, kind, entry_date, starts_at, regular_service_id, title, tag, leader, speaker, sort_order)
          values (${tenantId}::uuid, ${year}, ${month}, 'SERVICE', ${item.date}::date, ${service.startsAt}::time, ${service.id}::uuid,
                  ${service.name}, ${item.tag ?? null}, ${item.leader ?? null}, ${item.speaker ?? null}, ${service.sortOrder})
        `.execute(trx);
      }
      for (const [index, event] of body.events.entries()) {
        await sql`
          insert into schedule_entries (tenant_id, year, month, kind, entry_date, starts_at, title, ministry_id, sort_order)
          values (${tenantId}::uuid, ${year}, ${month}, 'EVENT', ${event.date}::date, ${event.startsAt ?? null}::time, ${event.title},
                  ${event.ministryId ?? null}::uuid, ${index})
        `.execute(trx);
      }
      for (const [index, reminder] of reminders.entries()) {
        await sql`
          insert into schedule_entries (tenant_id, year, month, kind, title, ministry_id, sort_order)
          values (${tenantId}::uuid, ${year}, ${month}, 'REMINDER', ${reminder.title}, ${reminder.ministryId ?? null}::uuid, ${index})
        `.execute(trx);
      }
      const after = await this.findMonth(trx, tenantId, year, month);
      await this.audit.record(trx, {
        action: "SCHEDULE_SAVED", entity: "schedule_month", entityId: `${year}-${pad(month)}`,
        before: summary(before), after: summary(after),
      });
      return after;
    });
  }

  // ------------------------------------------------------------------ consultas

  async findMonth(trx: Kysely<Database>, tenantId: string, year: number, month: number): Promise<ScheduleMonth> {
    const header = (await sql<{ version: number; notes: string | null; updated_at: Date | string }>`
      select version, notes, updated_at from schedule_months where tenant_id = ${tenantId}::uuid and year = ${year} and month = ${month}
    `.execute(trx)).rows[0];
    const entries = (await sql<{
      id: string; kind: "SERVICE" | "EVENT" | "REMINDER"; date: string; starts_at: string | null; regular_service_id: string | null;
      title: string; tag: string | null; ministry_id: string | null; ministry: string | null;
      leader: string | null; speaker: string | null; notes: string | null; sort_order: number;
    }>`
      select e.id, e.kind, to_char(e.entry_date, 'YYYY-MM-DD') as date, to_char(e.starts_at, 'HH24:MI') as starts_at,
             e.regular_service_id, e.title, e.tag, e.ministry_id, m.description as ministry, e.leader, e.speaker, e.notes, e.sort_order
        from schedule_entries e
        left join ministries m on m.tenant_id = e.tenant_id and m.id = e.ministry_id
       where e.tenant_id = ${tenantId}::uuid and e.year = ${year} and e.month = ${month}
       order by e.entry_date nulls last, e.starts_at nulls first, e.sort_order, e.title
    `.execute(trx)).rows;
    const regular = await this.findRegularServices(trx, tenantId);

    // cada data do mês com os cultos regulares ativos e que entram na escala, mais o que já foi gravado
    const saved = new Map(entries.filter((entry) => entry.kind === "SERVICE")
      .map((entry) => [`${entry.date}|${entry.regular_service_id ?? entry.id}`, entry]));
    const services: (ScheduledService & { order: number })[] = [];
    for (const day of monthDates(year, month)) {
      for (const service of regular.filter((item) => item.active && item.inSchedule && item.weekday === day.weekday)) {
        const entry = saved.get(`${day.date}|${service.id}`);
        saved.delete(`${day.date}|${service.id}`);
        services.push({
          date: day.date, regularServiceId: service.id, name: service.name, startsAt: service.startsAt, hasMessage: service.hasMessage,
          tag: entry?.tag ?? null, leader: entry?.leader ?? null, speaker: entry?.speaker ?? null, order: service.sortOrder,
        });
      }
    }
    // gravados de cultos que saíram da lista, foram inativados ou deixaram a escala: continuam, com o nome e o horário da época
    for (const entry of saved.values()) {
      services.push({
        date: entry.date, regularServiceId: entry.regular_service_id, name: entry.title, startsAt: entry.starts_at, hasMessage: true,
        tag: entry.tag, leader: entry.leader, speaker: entry.speaker, order: entry.sort_order,
      });
    }
    services.sort((a, b) => a.date.localeCompare(b.date) || (a.startsAt ?? "").localeCompare(b.startsAt ?? "") || a.order - b.order);

    const events: ScheduleEvent[] = entries.filter((entry) => entry.kind === "EVENT").map((entry) => ({
      id: entry.id, date: entry.date, startsAt: entry.starts_at, title: entry.title,
      ministryId: entry.ministry_id, ministry: entry.ministry,
    }));
    const reminders: ScheduleReminder[] = entries.filter((entry) => entry.kind === "REMINDER")
      .sort((a, b) => a.sort_order - b.sort_order)
      .map((entry) => ({ id: entry.id, title: entry.title, ministryId: entry.ministry_id, ministry: entry.ministry }));
    const usedMinistries = [...new Set([...events, ...reminders].flatMap((item) => (item.ministryId ? [item.ministryId] : [])))];
    const ministries = (await sql<{ id: string; description: string; active: boolean }>`
      select id, description, active from ministries
       where tenant_id = ${tenantId}::uuid and (active or id = any(${usedMinistries}::uuid[]))
       order by description, id
    `.execute(trx)).rows;
    const suggestions = (await sql<{ name: string }>`
      select name from (
        select leader as name from schedule_entries where tenant_id = ${tenantId}::uuid and leader is not null
        union select speaker from schedule_entries where tenant_id = ${tenantId}::uuid and speaker is not null
      ) names order by name limit 300
    `.execute(trx)).rows.map((row) => row.name);

    return {
      year, month, version: header?.version ?? 0, notes: header?.notes ?? null,
      updatedAt: header ? new Date(header.updated_at).toISOString() : null,
      services: services.map(({ order: _order, ...service }) => service),
      events, reminders, ministries, suggestions,
    };
  }

  private async findRegularServices(trx: Kysely<Database>, tenantId: string): Promise<RegularService[]> {
    const result = await sql<RegularService>`
      select id, name, weekday, to_char(starts_at, 'HH24:MI') as "startsAt", active, has_message as "hasMessage",
             in_schedule as "inSchedule",
             sort_order as "sortOrder"
        from regular_services where tenant_id = ${tenantId}::uuid
       order by sort_order, weekday, starts_at, id
    `.execute(trx);
    return result.rows.map((row) => ({ ...row, weekday: Number(row.weekday) }));
  }
}

function checkMonth(year: number, month: number) {
  if (!Number.isInteger(year) || year < 2000 || year > 2100 || !Number.isInteger(month) || month < 1 || month > 12) {
    throw new BadRequestException({ code: "VALIDATION_ERROR", detail: "Mês inválido." });
  }
}

/** Resumo para a auditoria: o que foi escalado, sem as listas de apoio */
function summary(month: ScheduleMonth) {
  return {
    notes: month.notes,
    services: month.services.filter((item) => item.tag || item.leader || item.speaker),
    events: month.events.map(({ id: _id, ...event }) => event),
    reminders: month.reminders.map(({ id: _id, ...reminder }) => reminder),
  };
}
