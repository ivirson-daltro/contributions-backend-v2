import { Injectable, InternalServerErrorException } from "@nestjs/common";
import { sql } from "kysely";
import { TenantTransactions } from "../../common/database/database.module";

export type FeeRounding = "HALF_UP_2" | "LEGACY_CENTS_09";

export interface FeeBaseLine {
  typeId: string;
  description: string;
  category: string;
  total: string;
  count: number;
}

export interface FeeCalculation {
  period: { year: number; month: number };
  closed: boolean;
  base: { total: string; count: number; byType: FeeBaseLine[] };
  /** Tipos com lançamentos no mês que não entram na base (ex.: construção, missões) */
  excluded: FeeBaseLine[];
  rules: { ruleId: string; name: string; percent: string; rounding: FeeRounding; gross: string; final: string }[];
  total: string;
}

interface BaseRow {
  type_id: string;
  description: string;
  category: string;
  counts_for_fees: boolean;
  total: string;
  count: string | number;
}

/** Valor decimal em centavos, sem ponto flutuante */
export function toCents(value: string): bigint {
  const match = /^(\d+)(?:\.(\d{1,2}))?$/.exec(value.trim());
  if (!match) throw new InternalServerErrorException({ code: "INVALID_AMOUNT" });
  return BigInt(match[1]) * 100n + BigInt((match[2] ?? "").padEnd(2, "0"));
}

export function formatCents(cents: bigint): string {
  const negative = cents < 0n;
  const absolute = negative ? -cents : cents;
  return `${negative ? "-" : ""}${absolute / 100n}.${String(absolute % 100n).padStart(2, "0")}`;
}

/** Percentual com até 2 casas, em centésimos de ponto percentual ("2.5" → 250) */
function percentHundredths(percent: string): bigint {
  return toCents(percent);
}

/** base × percentual / 100, arredondado a 2 casas, meio para cima (valores não negativos) */
export function grossFee(baseCents: bigint, percent: string): bigint {
  // centavos × (percentual × 100) / 10000 = centavos da taxa
  return (baseCents * percentHundredths(percent) + 5000n) / 10000n;
}

/**
 * RN-18.3. HALF_UP_2: o próprio valor arredondado (base zero → 0,00).
 * LEGACY_CENTS_09 (compatibilidade v1): descarta os centavos e fixa ,09 (20,86 → 20,09; base zero → 0,09).
 */
export function applyRounding(gross: bigint, rounding: FeeRounding): bigint {
  return rounding === "LEGACY_CENTS_09" ? (gross / 100n) * 100n + 9n : gross;
}

@Injectable()
export class FeesService {
  constructor(private readonly transactions: TenantTransactions) {}

  calculate(tenantId: string, userId: string, period: { year: number; month: number }): Promise<FeeCalculation> {
    return this.transactions.withTenantTx({ tenantId, userId }, async (trx) => {
      const base = await sql<BaseRow>`
        select ct.id as type_id, ct.description, ct.category, ct.counts_for_fees,
               sum(c.amount)::text as total, count(*) as count
          from contributions c
          join contribution_types ct on ct.tenant_id = c.tenant_id and ct.id = c.contribution_type_id
         where c.tenant_id = ${tenantId}::uuid and c.status = 'ACTIVE'
           and c.occurred_on >= make_date(${period.year}::int, ${period.month}::int, 1)
           and c.occurred_on < make_date(${period.year}::int, ${period.month}::int, 1) + interval '1 month'
         group by ct.id, ct.description, ct.category, ct.counts_for_fees
         order by sum(c.amount) desc, ct.description
      `.execute(trx);
      const rules = await sql<{ id: string; name: string; percent: string; rounding: FeeRounding }>`
        select id, name, percent::text as percent, rounding
          from fee_rules
         where tenant_id = ${tenantId}::uuid and active
         order by sort_order, name
      `.execute(trx);
      const closed = await sql<{ closed: boolean }>`
        select exists (
          select 1 from monthly_balances
           where tenant_id = ${tenantId}::uuid and year = ${period.year} and month = ${period.month} and closed_at is not null
        ) as closed
      `.execute(trx);

      const lines = base.rows.map((row) => ({
        included: row.counts_for_fees,
        line: {
          typeId: row.type_id, description: row.description, category: row.category,
          total: formatCents(toCents(row.total)), count: Number(row.count),
        },
      }));
      const byType = lines.filter((item) => item.included).map((item) => item.line);
      const baseCents = byType.reduce((sum, line) => sum + toCents(line.total), 0n);
      const calculated = rules.rows.map((rule) => {
        const gross = grossFee(baseCents, rule.percent);
        return {
          ruleId: rule.id, name: rule.name, percent: rule.percent, rounding: rule.rounding,
          gross: formatCents(gross), final: formatCents(applyRounding(gross, rule.rounding)),
        };
      });
      return {
        period,
        closed: closed.rows[0]?.closed ?? false,
        base: { total: formatCents(baseCents), count: byType.reduce((sum, line) => sum + line.count, 0), byType },
        excluded: lines.filter((item) => !item.included).map((item) => item.line),
        rules: calculated,
        total: formatCents(calculated.reduce((sum, rule) => sum + toCents(rule.final), 0n)),
      };
    });
  }
}
