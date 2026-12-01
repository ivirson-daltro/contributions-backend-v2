import { Injectable, InternalServerErrorException, Logger, UnprocessableEntityException } from "@nestjs/common";
import { Kysely, sql } from "kysely";
import { AuditService } from "../../common/audit/audit.service";
import { Database } from "../../common/database/database.module";

@Injectable()
export class OccurrencesService {
  private readonly logger = new Logger(OccurrencesService.name);
  constructor(private readonly audit: AuditService) {}

  async generate(trx: Kysely<Database>, tenantId: string, through?: string): Promise<void> {
    if (through) {
      const bounds = await sql<{ too_far: boolean }>`
        select ${through}::date > (now() at time zone timezone)::date + interval '2 years' as too_far
        from tenants where id = ${tenantId}::uuid
      `.execute(trx);
      if (!bounds.rows[0]) throw new InternalServerErrorException({ code: "INTERNAL" });
      if (bounds.rows[0].too_far) throw new UnprocessableEntityException({ code: "OCCURRENCE_HORIZON_EXCEEDED" });
    }
    await sql`
      select id from payables where tenant_id = ${tenantId}::uuid and active order by id for update
    `.execute(trx);
    const invalid = await sql<{ id: string }>`
      select id from payables where tenant_id = ${tenantId}::uuid and active and type = 'MONTHLY'
        and generation_start_date is null and start_date is null limit 1
    `.execute(trx);
    if (invalid.rows[0]) {
      this.logger.warn(`Conta mensal ${invalid.rows[0].id} sem data de início; ocorrências não geradas.`);
    }
    const generated = await sql<{ count: string }>`
      with calendar as (
        select (now() at time zone t.timezone)::date as today,
               greatest((now() at time zone t.timezone)::date + greatest(93, s.payable_window_days),
                 coalesce(${through ?? null}::date, (now() at time zone t.timezone)::date)) as horizon
          from tenants t join tenant_settings s on s.tenant_id = t.id
         where t.id = ${tenantId}::uuid
      ),
      candidates as (
        select p.tenant_id, p.id, p.description, p.category_id, p.notes, p.amount,
               p.start_date, p.end_date, p.generation_start_date,
               case when p.type = 'ONCE' then p.due_date
                    else least((m.month_start + interval '1 month - 1 day')::date,
                               m.month_start::date + (p.due_day - 1)) end as due_date
          from payables p cross join calendar c
          cross join lateral generate_series(
            date_trunc('month', case when p.type = 'ONCE' then p.due_date
              else coalesce(p.generation_start_date, p.start_date, p.due_date) end)::date,
            date_trunc('month', case when p.type = 'ONCE' then p.due_date
              else c.horizon end)::date, interval '1 month'
          ) as m(month_start)
         where p.tenant_id = ${tenantId}::uuid and p.active
           and (p.type = 'MONTHLY' or not exists (
             select 1 from payable_occurrences existing where existing.tenant_id = p.tenant_id and existing.payable_id = p.id))
      ), inserted as (
        insert into payable_occurrences
          (tenant_id, payable_id, competence_year, competence_month, due_date, amount,
           description_snapshot, category_id_snapshot, notes_snapshot)
        select tenant_id, id, extract(year from due_date)::int, extract(month from due_date)::int,
               due_date, amount, description, category_id, notes
          from candidates
         where due_date >= coalesce(start_date, due_date)
           and due_date >= coalesce(generation_start_date, start_date, due_date)
           and (end_date is null or due_date <= end_date)
        on conflict (payable_id, competence_year, competence_month) do nothing returning id
      ) select count(*)::text as count from inserted
    `.execute(trx);
    const count = generated.rows[0]?.count;
    if (count === undefined) throw new InternalServerErrorException({ code: "INTERNAL" });
    if (Number(count) > 0) {
      await this.audit.record(trx, { action: "PAYABLE_OCCURRENCES_GENERATED", entity: "payable_occurrence", source: "SYSTEM", after: { count: Number(count) } });
    }
  }
}
