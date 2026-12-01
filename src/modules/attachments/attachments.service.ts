import {
  ConflictException, Injectable, InternalServerErrorException, Logger, NotFoundException,
  UnprocessableEntityException,
} from "@nestjs/common";
import { createClient } from "@supabase/supabase-js";
import { randomUUID } from "node:crypto";
import { Kysely, sql } from "kysely";
import { AuditService } from "../../common/audit/audit.service";
import { Database, TenantTransactions } from "../../common/database/database.module";
import { environment } from "../../config/env";
import { AttachmentUploadDto, PayableAttachmentUploadDto } from "./attachments.dto";

interface PendingAttachment {
  id: string;
  path: string;
  name: string;
  mime_type: string;
  size_bytes: string | number;
}

const extensions: Record<string, readonly string[]> = {
  "application/pdf": ["pdf"],
  "image/png": ["png"],
  "image/jpeg": ["jpg", "jpeg"],
  "image/heic": ["heic"],
  "image/webp": ["webp"],
};

export function validAttachmentSignature(mime: string, bytes: Buffer): boolean {
  if (mime === "application/pdf") return bytes.subarray(0, 5).equals(Buffer.from("%PDF-"));
  if (mime === "image/png") return bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  if (mime === "image/jpeg") return bytes.length >= 3 && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255;
  if (mime === "image/webp") return bytes.length >= 12 && bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "WEBP";
  if (mime === "image/heic") return bytes.length >= 12 && bytes.toString("ascii", 4, 8) === "ftyp"
    && ["heic", "heix", "hevc", "hevx", "mif1", "msf1"].includes(bytes.toString("ascii", 8, 12));
  return false;
}

@Injectable()
export class AttachmentsService {
  private readonly logger = new Logger(AttachmentsService.name);
  private readonly client = createClient(environment.SUPABASE_URL, environment.SUPABASE_SERVICE_KEY, {
    auth: { autoRefreshToken: false, persistSession: false },
  });
  private readonly storage = this.client.storage.from(environment.SUPABASE_BUCKET);

  constructor(private readonly transactions: TenantTransactions, private readonly audit: AuditService) {}

  async createUpload(tenantId: string, userId: string, body: AttachmentUploadDto | PayableAttachmentUploadDto) {
    const extension = body.fileName.split(".").pop()?.toLowerCase() ?? "";
    if (!extensions[body.mimeType]?.includes(extension)) {
      throw new UnprocessableEntityException({ code: "ATTACHMENT_INVALID", detail: "O tipo e a extensão do arquivo não correspondem." });
    }
    return this.transactions.withTenantTx({ tenantId, userId }, async (trx) => {
      const settings = await sql<{ attachment_max_mb: number }>`
        select attachment_max_mb from tenant_settings where tenant_id = ${tenantId}::uuid
      `.execute(trx);
      if (!settings.rows[0]) throw new InternalServerErrorException({ code: "INTERNAL" });
      if (body.sizeBytes > settings.rows[0].attachment_max_mb * 1024 * 1024) {
        throw new UnprocessableEntityException({ code: "ATTACHMENT_TOO_LARGE" });
      }
      await this.assertPrivateBucket(true);
      const id = randomUUID();
      const safeName = body.fileName.normalize("NFKD").replace(/[^a-zA-Z0-9._-]/g, "_").slice(-180);
      const path = `tenants/${tenantId}/${new Date().getUTCFullYear()}/${id}-${safeName}`;
      await sql`
        insert into attachments (id, tenant_id, path, name, mime_type, size_bytes, purpose, created_by)
        values (${id}::uuid, ${tenantId}::uuid, ${path}, ${body.fileName}, ${body.mimeType},
                ${body.sizeBytes}, ${body.purpose}, ${userId}::uuid)
      `.execute(trx);
      const { data, error } = await this.storage.createSignedUploadUrl(path, { upsert: false });
      if (error || !data) {
        this.logger.error(`Falha ao criar URL de upload: ${error?.message ?? "resposta ausente"}`);
        throw new InternalServerErrorException({ code: "ATTACHMENT_STORAGE_ERROR" });
      }
      return { attachmentId: id, uploadUrl: data.signedUrl, uploadToken: data.token, path: data.path, expiresIn: 7200 };
    });
  }

  async confirmExpenseAttachments(
    trx: Kysely<Database>, tenantId: string, userId: string, expenseId: string, ids: string[], purpose: "EXPENSE" | "PAYMENT" = "EXPENSE",
  ): Promise<void> {
    if (!ids.length) return;
    const limits = await sql<{ max_files: number; max_mb: number; current_count: string }>`
      select ts.attachment_max_files as max_files, ts.attachment_max_mb as max_mb,
             (select count(*) from attachments a where a.tenant_id = ts.tenant_id
               and a.expense_id = ${expenseId}::uuid and a.status = 'CONFIRMED')::text as current_count
        from tenant_settings ts where ts.tenant_id = ${tenantId}::uuid
    `.execute(trx);
    const limit = limits.rows[0];
    if (!limit) throw new InternalServerErrorException({ code: "INTERNAL" });
    if (Number(limit.current_count) + ids.length > limit.max_files) {
      throw new UnprocessableEntityException({ code: "ATTACHMENT_LIMIT_EXCEEDED" });
    }
    await this.validateUploads(trx, tenantId, userId, ids, purpose, limit.max_mb);
    await sql`
      update attachments set expense_id = ${expenseId}::uuid, status = 'CONFIRMED', confirmed_at = now()
       where tenant_id = ${tenantId}::uuid and id = any(${ids}::uuid[])
    `.execute(trx);
  }

  async confirmPayableAttachments(trx: Kysely<Database>, tenantId: string, userId: string, payableId: string, ids: string[]): Promise<void> {
    if (!ids.length) return;
    const limits = await sql<{ max_files: number; max_mb: number; current_count: string }>`
      select ts.attachment_max_files as max_files, ts.attachment_max_mb as max_mb,
        (select count(*) from attachments a where a.tenant_id = ts.tenant_id
          and a.payable_id = ${payableId}::uuid and a.status = 'CONFIRMED')::text as current_count
      from tenant_settings ts where ts.tenant_id = ${tenantId}::uuid
    `.execute(trx);
    const limit = limits.rows[0];
    if (!limit) throw new InternalServerErrorException({ code: "INTERNAL" });
    if (Number(limit.current_count) + ids.length > limit.max_files) throw new UnprocessableEntityException({ code: "ATTACHMENT_LIMIT_EXCEEDED" });
    await this.validateUploads(trx, tenantId, userId, ids, "PAYABLE", limit.max_mb);
    await sql`
      update attachments set payable_id = ${payableId}::uuid, status = 'CONFIRMED', confirmed_at = now()
       where tenant_id = ${tenantId}::uuid and id = any(${ids}::uuid[])
    `.execute(trx);
  }

  private async validateUploads(trx: Kysely<Database>, tenantId: string, userId: string, ids: string[], purpose: string, maxMb: number): Promise<void> {
    const result = await sql<PendingAttachment>`
      select id, path, name, mime_type, size_bytes from attachments
       where tenant_id = ${tenantId}::uuid and id = any(${ids}::uuid[])
         and status = 'PENDING' and purpose = ${purpose} and created_by = ${userId}::uuid
         and created_at >= now() - interval '24 hours'
       order by id for update
    `.execute(trx);
    if (result.rows.length !== ids.length) {
      throw new UnprocessableEntityException({ code: "ATTACHMENT_INVALID", detail: "Anexo pendente inválido, expirado ou de outro usuário." });
    }
    await this.assertPrivateBucket();
    for (const attachment of result.rows) {
      const expectedSize = Number(attachment.size_bytes);
      const info = await this.storage.info(attachment.path);
      if (info.error && info.error.status !== 404) {
        this.logger.error(`Falha ao consultar comprovante: ${info.error.message}`);
        throw new InternalServerErrorException({ code: "ATTACHMENT_STORAGE_ERROR" });
      }
      if (!info.data || info.data.size !== expectedSize || info.data.contentType !== attachment.mime_type ||
          expectedSize > maxMb * 1024 * 1024) {
        throw new UnprocessableEntityException({ code: "ATTACHMENT_INVALID", detail: "Arquivo ausente, tipo ou tamanho inválido." });
      }
      const file = await this.storage.download(attachment.path);
      if (file.error || !file.data) {
        this.logger.error(`Falha ao conferir comprovante: ${file.error?.message ?? "objeto ausente"}`);
        throw new InternalServerErrorException({ code: "ATTACHMENT_STORAGE_ERROR" });
      }
      if (file.data.size !== expectedSize || !validAttachmentSignature(attachment.mime_type, Buffer.from(await file.data.arrayBuffer()))) {
        throw new UnprocessableEntityException({ code: "ATTACHMENT_INVALID", detail: "O conteúdo do arquivo não corresponde ao tipo informado." });
      }
    }
  }

  async getUrl(tenantId: string, userId: string, id: string) {
    const row = await this.transactions.withTenantTx({ tenantId, userId }, async (trx) => {
      const result = await sql<{ path: string }>`
        select a.path from attachments a
        join expenses e on e.tenant_id = a.tenant_id and e.id = a.expense_id
        where a.tenant_id = ${tenantId}::uuid and a.id = ${id}::uuid and a.status = 'CONFIRMED'
      `.execute(trx);
      if (!result.rows[0]) throw new NotFoundException({ code: "ATTACHMENT_NOT_FOUND" });
      return result.rows[0];
    });
    return this.signedUrl(row.path);
  }

  async getPayableUrl(tenantId: string, userId: string, id: string) {
    const row = await this.transactions.withTenantTx({ tenantId, userId }, async (trx) => {
      const result = await sql<{ path: string }>`
        select a.path from attachments a
         where a.tenant_id = ${tenantId}::uuid and a.id = ${id}::uuid and a.status = 'CONFIRMED'
           and ((a.purpose = 'PAYABLE' and a.payable_id is not null)
             or (a.purpose = 'PAYMENT' and exists (
               select 1 from payments p where p.tenant_id = a.tenant_id and p.expense_id = a.expense_id)))
      `.execute(trx);
      if (!result.rows[0]) throw new NotFoundException({ code: "ATTACHMENT_NOT_FOUND" });
      return result.rows[0];
    });
    return this.signedUrl(row.path);
  }

  private async signedUrl(path: string) {
    await this.assertPrivateBucket();
    const { data, error } = await this.storage.createSignedUrl(path, 900, { download: true });
    if (error || !data) {
      this.logger.error(`Falha ao gerar URL de comprovante: ${error?.message ?? "resposta ausente"}`);
      throw new InternalServerErrorException({ code: "ATTACHMENT_STORAGE_ERROR" });
    }
    return { url: data.signedUrl, expiresIn: 900 };
  }

  async removePayableAttachment(tenantId: string, userId: string, id: string): Promise<void> {
    await this.transactions.withTenantTx({ tenantId, userId }, async (trx) => {
      const lookup = await sql<{ payable_id: string | null; purpose: string }>`
        select payable_id, purpose from attachments where tenant_id = ${tenantId}::uuid and id = ${id}::uuid
          and ((status = 'PENDING' and purpose in ('PAYABLE', 'PAYMENT') and created_by = ${userId}::uuid)
            or (status = 'CONFIRMED' and purpose = 'PAYABLE' and payable_id is not null))
      `.execute(trx);
      const row = lookup.rows[0];
      if (!row) throw new NotFoundException({ code: "ATTACHMENT_NOT_FOUND" });
      if (row.payable_id) await sql`select id from payables where tenant_id = ${tenantId}::uuid and id = ${row.payable_id}::uuid for update`.execute(trx);
      const changed = await sql<{ id: string }>`
        update attachments set status = 'REMOVED', removed_at = now()
        where tenant_id = ${tenantId}::uuid and id = ${id}::uuid
          and ((status = 'PENDING' and purpose in ('PAYABLE', 'PAYMENT') and created_by = ${userId}::uuid)
            or (status = 'CONFIRMED' and purpose = 'PAYABLE' and payable_id = ${row.payable_id}::uuid))
        returning id
      `.execute(trx);
      if (!changed.rows[0]) throw new NotFoundException({ code: "ATTACHMENT_NOT_FOUND" });
      await this.audit.record(trx, { action: "ATTACHMENT_REMOVED", entity: "attachment", entityId: id, before: { payableId: row.payable_id, purpose: row.purpose } });
    });
  }

  async remove(tenantId: string, userId: string, id: string): Promise<void> {
    await this.transactions.withTenantTx({ tenantId, userId }, async (trx) => {
      const lookup = await sql<{ expense_id: string | null }>`
        select expense_id from attachments where tenant_id = ${tenantId}::uuid and id = ${id}::uuid
          and status in ('PENDING', 'CONFIRMED')
          and (expense_id is not null or (status = 'PENDING' and purpose = 'EXPENSE' and created_by = ${userId}::uuid))
      `.execute(trx);
      if (!lookup.rows[0]) throw new NotFoundException({ code: "ATTACHMENT_NOT_FOUND" });
      const expenseId = lookup.rows[0].expense_id;
      if (expenseId) {
        const expense = await sql<{ origin: string; status: string }>`
          select origin, status
            from expenses where tenant_id = ${tenantId}::uuid and id = ${expenseId}::uuid for update
        `.execute(trx);
        const row = expense.rows[0];
        if (!row) throw new NotFoundException({ code: "EXPENSE_NOT_FOUND" });
        if (row.origin === "PAYABLE") throw new ConflictException({ code: "EXPENSE_FROM_PAYABLE" });
        if (row.status !== "ACTIVE") throw new ConflictException({ code: "EXPENSE_VOIDED" });
      }
      const changed = await sql<{ id: string }>`
        update attachments set status = 'REMOVED', removed_at = now()
         where tenant_id = ${tenantId}::uuid and id = ${id}::uuid
           and (expense_id = ${expenseId}::uuid or
                (expense_id is null and status = 'PENDING' and purpose = 'EXPENSE' and created_by = ${userId}::uuid))
           and status in ('PENDING', 'CONFIRMED')
        returning id
      `.execute(trx);
      if (!changed.rows[0]) throw new NotFoundException({ code: "ATTACHMENT_NOT_FOUND" });
      await this.audit.record(trx, {
        action: "ATTACHMENT_REMOVED", entity: "attachment", entityId: id, before: { expenseId },
      });
    });
  }

  private async assertPrivateBucket(forUpload = false): Promise<void> {
    const { data, error } = await this.client.storage.getBucket(environment.SUPABASE_BUCKET);
    if (error || !data || data.public || (forUpload &&
        (typeof data.file_size_limit !== "number" || data.file_size_limit > 25 * 1024 * 1024))) {
      this.logger.error(`Bucket de comprovantes indisponível, público ou sem limite seguro: ${error?.message ?? environment.SUPABASE_BUCKET}`);
      throw new InternalServerErrorException({ code: "ATTACHMENT_STORAGE_ERROR" });
    }
  }
}
