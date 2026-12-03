import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from "@nestjs/common";
import { createClient } from "@supabase/supabase-js";
import { Kysely, PostgresDialect, sql } from "kysely";
import { Pool } from "pg";
import { Database } from "../../common/database/database.module";
import { environment } from "../../config/env";

type CleanupStorage = {
  remove(paths: string[]): Promise<{ error: { message: string } | null }>;
};

/** Job documents.cleanup-pending: envios nunca conferidos há mais de 24 h (objeto + linha) */
@Injectable()
export class DocumentsCleanupService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(DocumentsCleanupService.name);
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

  async run(storage?: CleanupStorage): Promise<void> {
    if (this.running || !this.database) return;
    this.running = true;
    try {
      const bucket = storage ?? createClient(environment.SUPABASE_URL, environment.SUPABASE_SERVICE_KEY, {
        auth: { autoRefreshToken: false, persistSession: false },
      }).storage.from("documents");
      while (await this.cleanNext(bucket)) { /* um por transação */ }
    } catch (error) {
      this.logger.error("Falha na limpeza de documentos pendentes.", error instanceof Error ? error.stack : undefined);
    } finally {
      this.running = false;
    }
  }

  private cleanNext(storage: CleanupStorage): Promise<boolean> {
    if (!this.database) throw new Error("Banco de manutenção indisponível.");
    return this.database.transaction().execute(async (trx) => {
      const result = await sql<{ id: string; tenant_id: string; path: string }>`
        select id, tenant_id, path from document_files
         where status = 'PENDING' and created_at < now() - interval '24 hours'
         order by created_at, id limit 1 for update skip locked
      `.execute(trx);
      const row = result.rows[0];
      if (!row) return false;
      if (!row.path.startsWith(`tenants/${row.tenant_id}/documents/`)) throw new Error("Caminho de documento pendente inválido.");
      const { error } = await storage.remove([row.path]);
      if (error) throw new Error(`Falha ao remover documento pendente: ${error.message}`);
      // document_files não aceita exclusão (v2_forbid_delete): o envio abandonado vira REMOVED
      await sql`
        update document_files set status = 'REMOVED', removed_at = now(), error = 'Envio não concluído em 24 h'
         where id = ${row.id}::uuid and status = 'PENDING'
      `.execute(trx);
      return true;
    });
  }
}
