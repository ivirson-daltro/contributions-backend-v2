import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from "@nestjs/common";
import { createClient } from "@supabase/supabase-js";
import { Kysely, PostgresDialect, sql } from "kysely";
import { Pool } from "pg";
import { Database } from "../../common/database/database.module";
import { environment } from "../../config/env";

type CleanupStorage = {
  remove(paths: string[]): Promise<{ error: { message: string } | null }>;
};

@Injectable()
export class AttachmentsCleanupService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(AttachmentsCleanupService.name);
  private database?: Kysely<Database>;
  private timer?: ReturnType<typeof setInterval>;
  private running = false;

  onModuleInit(): void {
    if (environment.WORKER !== "true") return;
    this.database = new Kysely<Database>({
      dialect: new PostgresDialect({ pool: new Pool({ connectionString: environment.SUPABASE_DB_OWNER_URL, max: 1 }) }),
    });
    void this.run();
    this.timer = setInterval(() => void this.run(), 60 * 60 * 1000);
    this.timer.unref();
  }

  async onModuleDestroy(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    await this.database?.destroy();
  }

  private async run(): Promise<void> {
    if (this.running || !this.database) return;
    this.running = true;
    try {
      const client = createClient(environment.SUPABASE_URL, environment.SUPABASE_SERVICE_KEY, {
        auth: { autoRefreshToken: false, persistSession: false },
      });
      const bucket = await client.storage.getBucket(environment.SUPABASE_BUCKET);
      if (bucket.error || !bucket.data || bucket.data.public) {
        throw new Error(`Bucket de comprovantes indisponível ou público: ${bucket.error?.message ?? environment.SUPABASE_BUCKET}`);
      }
      const storage = client.storage.from(environment.SUPABASE_BUCKET);
      let more = true;
      while (more) {
        more = await this.cleanNext(storage);
      }
    } catch (error) {
      this.logger.error("Falha na limpeza de anexos pendentes.", error instanceof Error ? error.stack : undefined);
    } finally {
      this.running = false;
    }
  }

  private async cleanNext(storage: CleanupStorage): Promise<boolean> {
    if (!this.database) throw new Error("Banco de manutenção indisponível.");
    return this.database.transaction().execute(async (trx) => {
      const result = await sql<{ id: string; tenant_id: string; path: string }>`
        select id, tenant_id, path from attachments
         where status in ('PENDING', 'REMOVED') and purpose in ('EXPENSE', 'PAYABLE', 'PAYMENT') and expense_id is null
           and contribution_id is null and payable_id is null
           and created_at < now() - interval '24 hours'
         order by created_at, id limit 1 for update skip locked
      `.execute(trx);
      const row = result.rows[0];
      if (!row) return false;
      if (!row.path.startsWith(`tenants/${row.tenant_id}/`)) throw new Error("Caminho de anexo pendente inválido.");
      const { error } = await storage.remove([row.path]);
      if (error) throw new Error(`Falha ao remover anexo pendente: ${error.message}`);
      const deleted = await sql<{ id: string }>`
        delete from attachments where id = ${row.id}::uuid and tenant_id = ${row.tenant_id}::uuid
          and status in ('PENDING', 'REMOVED') and purpose in ('EXPENSE', 'PAYABLE', 'PAYMENT')
        returning id
      `.execute(trx);
      if (!deleted.rows[0]) throw new Error("Falha ao excluir registro de anexo pendente.");
      return true;
    });
  }
}
