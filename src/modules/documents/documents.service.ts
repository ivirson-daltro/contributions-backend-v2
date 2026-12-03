import {
  ConflictException, Inject, Injectable, InternalServerErrorException, Logger, NotFoundException,
  UnprocessableEntityException,
} from "@nestjs/common";
import { createHash, randomUUID } from "node:crypto";
import { Kysely, sql } from "kysely";
import { AuditService } from "../../common/audit/audit.service";
import { Database, TenantTransactions } from "../../common/database/database.module";
import { pageResponse, parsePagination } from "../../common/http/pagination";
import { validAttachmentSignature } from "../attachments/attachments.service";
import {
  CreateMinuteDto, DOCUMENT_MAX_PAGES, DocumentFilesQueryDto, DocumentUploadDto, MinutesQueryDto, MinutesSearchDto,
  UpdateMinuteDto,
} from "./documents.dto";
import { pdfPagesText } from "./pdf-text";

export const DOCUMENT_STORAGE = Symbol("DOCUMENT_STORAGE");
const SIGNED_URL_SECONDS = 900;
const SEARCH_LIMIT = 100;

/** O banco destaca com <mark>; a API entrega [[ ]] para a tela não precisar interpretar HTML */
export function markers(snippet: string): string {
  return snippet.replace(/<mark>/g, "[[").replace(/<\/mark>/g, "]]");
}

type StorageError = { message: string } | null;
/** Subconjunto do bucket "documents" do Supabase Storage (permite dublê nos testes) */
export interface DocumentStorage {
  createSignedUploadUrl(path: string, options?: { upsert: boolean }): Promise<{ data: { signedUrl: string; token: string; path: string } | null; error: StorageError }>;
  createSignedUrl(path: string, expiresIn: number): Promise<{ data: { signedUrl: string } | null; error: StorageError }>;
  download(path: string): Promise<{ data: Blob | null; error: StorageError }>;
  remove(paths: string[]): Promise<{ data?: unknown; error: StorageError }>;
}

interface Context {
  tenantId: string;
  userId: string;
}

const extensions: Record<string, readonly string[]> = {
  "application/pdf": ["pdf"],
  "image/png": ["png"],
  "image/jpeg": ["jpg", "jpeg"],
  "image/heic": ["heic"],
  "image/webp": ["webp"],
};

/**
 * Número de páginas de um PDF sem bibliotecas de terceiros: maior valor entre os objetos /Type /Page
 * e o /Count da árvore de páginas. Devolve null quando o PDF esconde a estrutura (fluxos de objetos).
 */
export function pdfPageCount(bytes: Buffer): number | null {
  const text = bytes.toString("latin1");
  const pages = (text.match(/\/Type\s*\/Page(?![a-zA-Z])/g) ?? []).length;
  let declared = 0;
  for (const match of text.matchAll(/\/Type\s*\/Pages\b[^>]{0,400}?\/Count\s+(\d+)|\/Count\s+(\d+)[^>]{0,400}?\/Type\s*\/Pages\b/g)) {
    declared = Math.max(declared, Number(match[1] ?? match[2]));
  }
  const count = Math.max(pages, declared);
  return count > 0 ? count : null;
}

interface FileRow {
  id: string;
  name: string;
  mime_type: string;
  size_bytes: string;
  page_count: number | null;
  status: string;
  created_at: string;
  confirmed_minutes: string;
  draft_minutes: string;
}

interface MinuteRow {
  id: string;
  file_id: string;
  file_name: string;
  file_mime_type: string;
  file_page_count: number | null;
  seq: number;
  title: string;
  meeting_date: string | null;
  meeting_type: string | null;
  minute_number: string | null;
  page_from: number | null;
  page_to: number | null;
  summary: string | null;
  topics: string[];
  status: string;
  source: string;
  needs_review: boolean;
  confirmed_at: string | null;
  version: number;
}

interface ChunkRow {
  page: number | null;
  content: string;
}

const MINUTE_COLUMNS = sql`
  m.id, m.file_id, f.name as file_name, f.mime_type as file_mime_type, f.page_count as file_page_count,
  m.seq, coalesce(m.title, '') as title, m.meeting_date::text as meeting_date, m.meeting_type, m.minute_number,
  m.page_from, m.page_to, m.summary, m.topics, m.status,
  case m.text_source when 'MANUAL' then 'MANUAL' when 'PDF_TEXT' then 'PDF' else 'AI' end as source,
  m.needs_review, m.confirmed_at::text as confirmed_at, m.version
`;

function toFile(row: FileRow) {
  return {
    id: row.id,
    name: row.name,
    mimeType: row.mime_type,
    sizeBytes: Number(row.size_bytes),
    pageCount: row.page_count,
    status: row.status,
    createdAt: row.created_at,
    minutes: { confirmed: Number(row.confirmed_minutes), draft: Number(row.draft_minutes) },
  };
}

function toMinute(row: MinuteRow) {
  return {
    id: row.id,
    file: { id: row.file_id, name: row.file_name, mimeType: row.file_mime_type, pageCount: row.file_page_count },
    seq: row.seq,
    title: row.title,
    meetingDate: row.meeting_date,
    meetingType: row.meeting_type,
    minuteNumber: row.minute_number,
    pageFrom: row.page_from,
    pageTo: row.page_to,
    summary: row.summary,
    topics: row.topics ?? [],
    status: row.status,
    source: row.source,
    needsReview: row.needs_review,
    confirmedAt: row.confirmed_at,
    version: row.version,
  };
}

/** Campos auditados de uma ata (o texto entra só pelo tamanho) */
function auditMinute(minute: ReturnType<typeof toMinute>, textChars?: number) {
  return {
    title: minute.title, meetingDate: minute.meetingDate, meetingType: minute.meetingType, minuteNumber: minute.minuteNumber,
    pageFrom: minute.pageFrom, pageTo: minute.pageTo, summary: minute.summary, topics: minute.topics, status: minute.status,
    fileName: minute.file.name, ...(textChars === undefined ? {} : { textChars }),
  };
}

@Injectable()
export class DocumentsService {
  private readonly logger = new Logger(DocumentsService.name);

  constructor(
    private readonly transactions: TenantTransactions,
    private readonly audit: AuditService,
    @Inject(DOCUMENT_STORAGE) private readonly storage: DocumentStorage,
  ) {}

  // ------------------------------------------------------------------ arquivos

  async createUpload({ tenantId, userId }: Context, body: DocumentUploadDto) {
    const extension = body.fileName.split(".").pop()?.toLowerCase() ?? "";
    if (!extensions[body.mimeType]?.includes(extension)) {
      throw new UnprocessableEntityException({ code: "DOCUMENT_INVALID", detail: "O tipo e a extensão do arquivo não correspondem." });
    }
    return this.transactions.withTenantTx({ tenantId, userId }, async (trx) => {
      await this.assertSize(trx, tenantId, body.sizeBytes);
      const id = randomUUID();
      const safeName = body.fileName.normalize("NFKD").replace(/[^a-zA-Z0-9._-]/g, "_").slice(-180);
      const path = `tenants/${tenantId}/documents/${id}-${safeName}`;
      await sql`
        insert into document_files (id, tenant_id, path, name, mime_type, size_bytes, uploaded_by)
        values (${id}::uuid, ${tenantId}::uuid, ${path}, ${body.fileName}, ${body.mimeType}, ${body.sizeBytes}, ${userId}::uuid)
      `.execute(trx);
      const { data, error } = await this.storage.createSignedUploadUrl(path, { upsert: false });
      if (error || !data) {
        this.logger.error(`Falha ao criar URL de envio de documento: ${error?.message ?? "resposta ausente"}`);
        throw new InternalServerErrorException({ code: "DOCUMENT_STORAGE_ERROR" });
      }
      return { fileId: id, uploadUrl: data.signedUrl, uploadToken: data.token, expiresIn: 7200 };
    });
  }

  /** Confere o arquivo enviado (assinatura, tamanho, páginas, duplicidade) e o libera para cadastro de atas */
  async confirmUpload({ tenantId, userId }: Context, fileId: string) {
    const pending = await this.transactions.withTenantTx({ tenantId, userId }, async (trx) => {
      const result = await sql<{ path: string; mime_type: string; size_bytes: string }>`
        select path, mime_type, size_bytes::text from document_files
         where tenant_id = ${tenantId}::uuid and id = ${fileId}::uuid and status = 'PENDING'
           and uploaded_by = ${userId}::uuid and created_at >= now() - interval '24 hours'
      `.execute(trx);
      return result.rows[0];
    });
    if (!pending) throw new NotFoundException({ code: "DOCUMENT_NOT_FOUND" });

    const file = await this.storage.download(pending.path);
    if (file.error || !file.data) {
      throw new UnprocessableEntityException({ code: "DOCUMENT_INVALID", detail: "O arquivo não chegou ao armazenamento. Envie de novo." });
    }
    const bytes = Buffer.from(await file.data.arrayBuffer());
    const reject = async (code: string, detail: string, extra: Record<string, unknown> = {}) => {
      await this.removeObject(pending.path);
      throw code === "DOCUMENT_DUPLICATE"
        ? new ConflictException({ code, detail, ...extra })
        : new UnprocessableEntityException({ code, detail });
    };
    if (bytes.length !== Number(pending.size_bytes) || !validAttachmentSignature(pending.mime_type, bytes)) {
      return reject("DOCUMENT_INVALID", "O conteúdo do arquivo não corresponde ao tipo informado.");
    }
    const pageCount = pending.mime_type === "application/pdf" ? pdfPageCount(bytes) : 1;
    if (pageCount !== null && pageCount > DOCUMENT_MAX_PAGES) {
      return reject("DOCUMENT_TOO_LARGE", `O arquivo tem ${pageCount} páginas; o limite é ${DOCUMENT_MAX_PAGES}. Divida o arquivo em partes.`);
    }
    const sha256 = createHash("sha256").update(bytes).digest("hex");

    const outcome = await this.transactions.withTenantTx({ tenantId, userId }, async (trx) => {
      await sql`select pg_advisory_xact_lock(hashtext('document-sha'), hashtext(${tenantId}))`.execute(trx);
      const duplicate = await sql<{ id: string; name: string }>`
        select id, name from document_files
         where tenant_id = ${tenantId}::uuid and sha256 = ${sha256} and status <> 'REMOVED' and id <> ${fileId}::uuid
      `.execute(trx);
      if (duplicate.rows[0]) return { duplicate: duplicate.rows[0] };
      const updated = await sql<FileRow>`
        update document_files
           set status = 'UPLOADED', sha256 = ${sha256}, page_count = ${pageCount}, uploaded_at = now()
         where tenant_id = ${tenantId}::uuid and id = ${fileId}::uuid and status = 'PENDING'
        returning id, name, mime_type, size_bytes::text, page_count, status, created_at::text,
                  '0' as confirmed_minutes, '0' as draft_minutes
      `.execute(trx);
      const row = updated.rows[0];
      if (!row) throw new NotFoundException({ code: "DOCUMENT_NOT_FOUND" });
      await this.audit.record(trx, {
        action: "DOCUMENT_UPLOADED", entity: "document_file", entityId: fileId,
        after: { name: row.name, mimeType: row.mime_type, sizeBytes: Number(row.size_bytes), pageCount },
      });
      return { file: toFile(row) };
    });
    if ("duplicate" in outcome && outcome.duplicate) {
      return reject("DOCUMENT_DUPLICATE", `Este arquivo já foi enviado como "${outcome.duplicate.name}".`, {
        existingFileId: outcome.duplicate.id,
      });
    }
    return outcome.file;
  }

  listFiles({ tenantId, userId }: Context, query: DocumentFilesQueryDto) {
    const pagination = parsePagination({ page: query.page, pageSize: query.pageSize });
    return this.transactions.withTenantTx({ tenantId, userId }, async (trx) => {
      const result = await sql<FileRow & { total: string }>`
        select f.id, f.name, f.mime_type, f.size_bytes::text, f.page_count, f.status, f.created_at::text,
               count(m.id) filter (where m.status = 'CONFIRMED')::text as confirmed_minutes,
               count(m.id) filter (where m.status = 'DRAFT')::text as draft_minutes,
               count(*) over ()::text as total
          from document_files f
          left join minutes m on m.tenant_id = f.tenant_id and m.file_id = f.id
         where f.tenant_id = ${tenantId}::uuid and f.status not in ('PENDING', 'REMOVED')
         group by f.id
         order by f.created_at desc, f.id
         limit ${pagination.pageSize} offset ${pagination.offset}
      `.execute(trx);
      return pageResponse(result.rows.map(toFile), Number(result.rows[0]?.total ?? 0), pagination);
    });
  }

  getFile({ tenantId, userId }: Context, fileId: string) {
    return this.transactions.withTenantTx({ tenantId, userId }, async (trx) => {
      const file = await this.findFile(trx, tenantId, fileId);
      const minutes = await sql<MinuteRow>`
        select ${MINUTE_COLUMNS} from minutes m
          join document_files f on f.tenant_id = m.tenant_id and f.id = m.file_id
         where m.tenant_id = ${tenantId}::uuid and m.file_id = ${fileId}::uuid and m.status <> 'REMOVED'
         order by coalesce(m.page_from, 2147483647), m.seq
      `.execute(trx);
      return { ...file, minuteList: minutes.rows.map(toMinute) };
    });
  }

  async fileUrl({ tenantId, userId }: Context, fileId: string) {
    const path = await this.transactions.withTenantTx({ tenantId, userId }, async (trx) => {
      const result = await sql<{ path: string }>`
        select path from document_files
         where tenant_id = ${tenantId}::uuid and id = ${fileId}::uuid and status not in ('PENDING', 'REMOVED')
      `.execute(trx);
      if (!result.rows[0]) throw new NotFoundException({ code: "DOCUMENT_NOT_FOUND" });
      return result.rows[0].path;
    });
    if (!path.startsWith(`tenants/${tenantId}/documents/`)) throw new NotFoundException({ code: "DOCUMENT_NOT_FOUND" });
    const { data, error } = await this.storage.createSignedUrl(path, SIGNED_URL_SECONDS);
    if (error || !data) {
      this.logger.error(`Falha ao gerar URL de documento: ${error?.message ?? "resposta ausente"}`);
      throw new InternalServerErrorException({ code: "DOCUMENT_STORAGE_ERROR" });
    }
    return { url: data.signedUrl, expiresIn: SIGNED_URL_SECONDS };
  }

  /** Texto das páginas from..to lido da camada de texto do PDF, para pré-preencher o editor de ata */
  async fileText({ tenantId, userId }: Context, fileId: string, from: number, to: number) {
    const file = await this.transactions.withTenantTx({ tenantId, userId }, async (trx) => {
      const result = await sql<{ path: string; mime_type: string }>`
        select path, mime_type from document_files
         where tenant_id = ${tenantId}::uuid and id = ${fileId}::uuid and status not in ('PENDING', 'REMOVED')
      `.execute(trx);
      return result.rows[0];
    });
    if (!file || !file.path.startsWith(`tenants/${tenantId}/documents/`)) throw new NotFoundException({ code: "DOCUMENT_NOT_FOUND" });
    if (file.mime_type !== "application/pdf") return { pages: [] };
    const download = await this.storage.download(file.path);
    if (download.error || !download.data) {
      this.logger.error(`Falha ao baixar documento: ${download.error?.message ?? "resposta ausente"}`);
      throw new InternalServerErrorException({ code: "DOCUMENT_STORAGE_ERROR" });
    }
    try {
      const { pages } = await pdfPagesText(Buffer.from(await download.data.arrayBuffer()), from, to);
      return { pages };
    } catch (error) {
      this.logger.warn(`PDF sem leitura de texto: ${error instanceof Error ? error.message : String(error)}`);
      throw new UnprocessableEntityException({ code: "DOCUMENT_TEXT_UNAVAILABLE", detail: "Não foi possível ler o texto deste PDF. Digite o texto." });
    }
  }

  /** Remoção lógica: o objeto continua no Storage (retenção) e as atas saem da lista e da busca */
  removeFile({ tenantId, userId }: Context, fileId: string) {
    return this.transactions.withTenantTx({ tenantId, userId }, async (trx) => {
      const current = await sql<{ name: string; status: string }>`
        select name, status from document_files
         where tenant_id = ${tenantId}::uuid and id = ${fileId}::uuid and status not in ('PENDING', 'REMOVED')
         for update
      `.execute(trx);
      const row = current.rows[0];
      if (!row) throw new NotFoundException({ code: "DOCUMENT_NOT_FOUND" });
      if (row.status === "PROCESSING") throw new ConflictException({ code: "DOCUMENT_PROCESSING" });
      const minutes = await sql<{ count: string }>`
        select count(*)::text as count from minutes
         where tenant_id = ${tenantId}::uuid and file_id = ${fileId}::uuid and status <> 'REMOVED'
      `.execute(trx);
      await sql`
        update document_files set status = 'REMOVED', removed_at = now()
         where tenant_id = ${tenantId}::uuid and id = ${fileId}::uuid
      `.execute(trx);
      await this.audit.record(trx, {
        action: "DOCUMENT_REMOVED", entity: "document_file", entityId: fileId,
        before: { name: row.name, status: row.status, minutes: Number(minutes.rows[0]?.count ?? 0) },
      });
    });
  }

  // --------------------------------------------------------------------- atas

  listMinutes({ tenantId, userId }: Context, query: MinutesQueryDto) {
    const pagination = parsePagination({ page: query.page, pageSize: query.pageSize });
    const year = query.year ? Number(query.year) : null;
    const q = query.q?.trim() || null;
    return this.transactions.withTenantTx({ tenantId, userId }, async (trx) => {
      const result = await sql<MinuteRow & { total: string }>`
        select ${MINUTE_COLUMNS}, count(*) over ()::text as total
          from minutes m
          join document_files f on f.tenant_id = m.tenant_id and f.id = m.file_id and f.status <> 'REMOVED'
         where m.tenant_id = ${tenantId}::uuid and m.status = 'CONFIRMED'
           and (${year}::int is null or extract(year from m.meeting_date) = ${year}::int)
           and (${query.type ?? null}::text is null or m.meeting_type = ${query.type ?? null}::text)
           and (${q}::text is null or app_norm(coalesce(m.title, '') || ' ' || coalesce(m.minute_number, '')) like '%' || app_norm(${q}::text) || '%')
         order by m.meeting_date desc nulls last, f.created_at desc, m.seq
         limit ${pagination.pageSize} offset ${pagination.offset}
      `.execute(trx);
      const years = await sql<{ year: number }>`
        select distinct extract(year from meeting_date)::int as year from minutes
         where tenant_id = ${tenantId}::uuid and status = 'CONFIRMED' and meeting_date is not null
         order by 1 desc
      `.execute(trx);
      return {
        ...pageResponse(result.rows.map(toMinute), Number(result.rows[0]?.total ?? 0), pagination),
        years: years.rows.map((row) => row.year),
      };
    });
  }

  getMinute({ tenantId, userId }: Context, minuteId: string) {
    return this.transactions.withTenantTx({ tenantId, userId }, async (trx) => {
      const minute = await this.findMinute(trx, tenantId, minuteId);
      const chunks = await sql<ChunkRow>`
        select page, content from minute_chunks
         where tenant_id = ${tenantId}::uuid and minute_id = ${minuteId}::uuid order by seq
      `.execute(trx);
      return { ...minute, text: chunks.rows.map((chunk) => ({ page: chunk.page, content: chunk.content })) };
    });
  }

  async createMinute(context: Context, fileId: string, body: CreateMinuteDto) {
    const { tenantId, userId } = context;
    const id = await this.transactions.withTenantTx({ tenantId, userId }, async (trx) => {
      const file = await sql<{ page_count: number | null; status: string }>`
        select page_count, status from document_files
         where tenant_id = ${tenantId}::uuid and id = ${fileId}::uuid and status not in ('PENDING', 'REMOVED')
         for update
      `.execute(trx);
      const fileRow = file.rows[0];
      if (!fileRow) throw new NotFoundException({ code: "DOCUMENT_NOT_FOUND" });
      if (["QUEUED", "PROCESSING"].includes(fileRow.status)) throw new ConflictException({ code: "DOCUMENT_PROCESSING" });
      this.assertPages(body, fileRow.page_count);
      const confirm = body.confirm === true;
      if (confirm) this.assertConfirmable(body.title);
      const id = randomUUID();
      await sql`
        insert into minutes (id, tenant_id, file_id, seq, title, meeting_date, meeting_type, minute_number,
                             page_from, page_to, summary, topics, text_source, status, confirmed_at, confirmed_by, created_by)
        values (${id}::uuid, ${tenantId}::uuid, ${fileId}::uuid,
                (select coalesce(max(seq), 0) + 1 from minutes where tenant_id = ${tenantId}::uuid and file_id = ${fileId}::uuid),
                ${body.title}, ${body.meetingDate ?? null}::date, ${body.meetingType ?? null}, ${body.minuteNumber ?? null},
                ${body.pageFrom ?? null}::int, ${body.pageTo ?? null}::int, ${body.summary ?? null},
                array(select jsonb_array_elements_text(${JSON.stringify(body.topics ?? [])}::jsonb)),
                ${body.textSource ?? "MANUAL"}, ${confirm ? "CONFIRMED" : "DRAFT"}, ${confirm ? sql`now()` : null}, ${confirm ? userId : null}::uuid, ${userId}::uuid)
      `.execute(trx);
      const textChars = await this.replaceText(trx, tenantId, id, body.text ?? [], body.pageFrom ?? 1);
      const minute = await this.findMinute(trx, tenantId, id);
      await this.audit.record(trx, { action: "MINUTE_CREATED", entity: "minute", entityId: id, after: auditMinute(minute, textChars) });
      if (confirm) await this.audit.record(trx, { action: "MINUTE_CONFIRMED", entity: "minute", entityId: id, after: { title: minute.title } });
      await this.refreshFileStatus(trx, tenantId, fileId);
      return id;
    });
    return this.getMinute(context, id);
  }

  async updateMinute(context: Context, minuteId: string, body: UpdateMinuteDto) {
    const { tenantId, userId } = context;
    await this.transactions.withTenantTx({ tenantId, userId }, async (trx) => {
      const before = await this.lockMinute(trx, tenantId, minuteId, body.version);
      this.assertPages(body, before.file.pageCount);
      const confirm = body.confirm === true && before.status === "DRAFT";
      if (before.status === "CONFIRMED" || confirm) this.assertConfirmable(body.title);
      const beforeChars = await this.textChars(trx, tenantId, minuteId);
      await sql`
        update minutes set
          version = version + 1, -- o trigger só incrementa quando os metadados mudam; o texto também conta
          title = ${body.title}, meeting_date = ${body.meetingDate ?? null}::date, meeting_type = ${body.meetingType ?? null},
          minute_number = ${body.minuteNumber ?? null}, page_from = ${body.pageFrom ?? null}::int, page_to = ${body.pageTo ?? null}::int,
          summary = ${body.summary ?? null}, topics = array(select jsonb_array_elements_text(${JSON.stringify(body.topics ?? [])}::jsonb)),
          needs_review = false
          ${body.textSource ? sql`, text_source = ${body.textSource}` : sql``}
          ${confirm ? sql`, status = 'CONFIRMED', confirmed_at = now(), confirmed_by = ${userId}::uuid` : sql``}
         where tenant_id = ${tenantId}::uuid and id = ${minuteId}::uuid
      `.execute(trx);
      const textChars = body.text ? await this.replaceText(trx, tenantId, minuteId, body.text, body.pageFrom ?? 1) : beforeChars;
      const after = await this.findMinute(trx, tenantId, minuteId);
      await this.audit.record(trx, {
        action: "MINUTE_UPDATED", entity: "minute", entityId: minuteId,
        before: auditMinute(before, beforeChars), after: auditMinute(after, textChars),
      });
      if (confirm) await this.audit.record(trx, { action: "MINUTE_CONFIRMED", entity: "minute", entityId: minuteId, after: { title: after.title } });
      await this.refreshFileStatus(trx, tenantId, after.file.id);
    });
    return this.getMinute(context, minuteId);
  }

  async confirmMinute(context: Context, minuteId: string, version: number) {
    const { tenantId, userId } = context;
    await this.transactions.withTenantTx({ tenantId, userId }, async (trx) => {
      const minute = await this.lockMinute(trx, tenantId, minuteId, version);
      if (minute.status !== "DRAFT") throw new ConflictException({ code: "MINUTE_ALREADY_CONFIRMED" });
      this.assertConfirmable(minute.title);
      this.assertPages(minute, minute.file.pageCount);
      await sql`
        update minutes set status = 'CONFIRMED', confirmed_at = now(), confirmed_by = ${userId}::uuid, needs_review = false
         where tenant_id = ${tenantId}::uuid and id = ${minuteId}::uuid
      `.execute(trx);
      await this.audit.record(trx, { action: "MINUTE_CONFIRMED", entity: "minute", entityId: minuteId, after: { title: minute.title } });
      await this.refreshFileStatus(trx, tenantId, minute.file.id);
    });
    return this.getMinute(context, minuteId);
  }

  removeMinute({ tenantId, userId }: Context, minuteId: string, version: number) {
    return this.transactions.withTenantTx({ tenantId, userId }, async (trx) => {
      const minute = await this.lockMinute(trx, tenantId, minuteId, version);
      await sql`
        update minutes set status = 'REMOVED' where tenant_id = ${tenantId}::uuid and id = ${minuteId}::uuid
      `.execute(trx);
      await this.audit.record(trx, { action: "MINUTE_REMOVED", entity: "minute", entityId: minuteId, before: auditMinute(minute) });
      await this.refreshFileStatus(trx, tenantId, minute.file.id);
    });
  }

  /**
   * Busca nas atas confirmadas. Sem IA não há termos relacionados (p_expansions vazio).
   * A função do banco devolve no máximo 100 atas, já ordenadas; a paginação é feita aqui.
   */
  search({ tenantId, userId }: Context, query: MinutesSearchDto) {
    const pagination = parsePagination({ page: query.page, pageSize: query.pageSize });
    const pageSize = Math.min(pagination.pageSize, 50);
    const q = query.q.trim();
    const terms = [q];
    return this.transactions.withTenantTx({ tenantId, userId }, async (trx) => {
      const all = await sql<{ minute_id: string; score: number; hits: { page: number | null; snippet: string }[] | string }>`
        select minute_id, score, hits
          from v2_search_minutes(${q}, '{}'::text[], ${query.from ?? null}::date, ${query.to ?? null}::date, ${SEARCH_LIMIT}::int, 0)
      `.execute(trx);
      const found = { rows: all.rows.slice(pagination.offset, pagination.offset + pageSize) };
      const ids = found.rows.map((row) => row.minute_id);
      const minutes = ids.length ? await sql<MinuteRow>`
        select ${MINUTE_COLUMNS} from minutes m
          join document_files f on f.tenant_id = m.tenant_id and f.id = m.file_id
         where m.tenant_id = ${tenantId}::uuid
           and m.id in (select value::uuid from jsonb_array_elements_text(${JSON.stringify(ids)}::jsonb))
      `.execute(trx) : { rows: [] as MinuteRow[] };
      const byId = new Map(minutes.rows.map((row) => [row.id, toMinute(row)]));
      const data = found.rows.flatMap((row) => {
        const minute = byId.get(row.minute_id);
        const hits = (typeof row.hits === "string" ? JSON.parse(row.hits) : row.hits) as { page: number | null; snippet: string }[];
        return minute ? [{ minute, score: Number(row.score), hits: hits.map((hit) => ({ page: hit.page, snippet: markers(hit.snippet) })) }] : [];
      });
      return { ...pageResponse(data, all.rows.length, { ...pagination, pageSize }), terms };
    });
  }

  // ----------------------------------------------------------------- internos

  private async assertSize(trx: Kysely<Database>, tenantId: string, sizeBytes: number) {
    const settings = await sql<{ document_max_mb: number }>`
      select document_max_mb from tenant_settings where tenant_id = ${tenantId}::uuid
    `.execute(trx);
    const maxMb = settings.rows[0]?.document_max_mb ?? 50;
    if (sizeBytes > maxMb * 1024 * 1024) {
      throw new UnprocessableEntityException({ code: "DOCUMENT_TOO_LARGE", detail: `O limite por arquivo é ${maxMb} MB.` });
    }
  }

  private async findFile(trx: Kysely<Database>, tenantId: string, fileId: string) {
    const result = await sql<FileRow>`
      select f.id, f.name, f.mime_type, f.size_bytes::text, f.page_count, f.status, f.created_at::text,
             count(m.id) filter (where m.status = 'CONFIRMED')::text as confirmed_minutes,
             count(m.id) filter (where m.status = 'DRAFT')::text as draft_minutes
        from document_files f
        left join minutes m on m.tenant_id = f.tenant_id and m.file_id = f.id
       where f.tenant_id = ${tenantId}::uuid and f.id = ${fileId}::uuid and f.status not in ('PENDING', 'REMOVED')
       group by f.id
    `.execute(trx);
    if (!result.rows[0]) throw new NotFoundException({ code: "DOCUMENT_NOT_FOUND" });
    return toFile(result.rows[0]);
  }

  private async findMinute(trx: Kysely<Database>, tenantId: string, minuteId: string, lock = false) {
    const result = await sql<MinuteRow>`
      select ${MINUTE_COLUMNS} from minutes m
        join document_files f on f.tenant_id = m.tenant_id and f.id = m.file_id and f.status <> 'REMOVED'
       where m.tenant_id = ${tenantId}::uuid and m.id = ${minuteId}::uuid and m.status <> 'REMOVED'
       ${lock ? sql`for update of m` : sql``}
    `.execute(trx);
    if (!result.rows[0]) throw new NotFoundException({ code: "MINUTE_NOT_FOUND" });
    return toMinute(result.rows[0]);
  }

  private async lockMinute(trx: Kysely<Database>, tenantId: string, minuteId: string, version: number) {
    const minute = await this.findMinute(trx, tenantId, minuteId, true);
    if (minute.version !== version) throw new ConflictException({ code: "STALE_VERSION" });
    return minute;
  }

  private assertConfirmable(title: string) {
    if (!title.trim()) {
      throw new UnprocessableEntityException({ code: "MINUTE_NOT_CONFIRMABLE", detail: "Informe o título da ata para confirmá-la." });
    }
  }

  private assertPages(value: { pageFrom?: number | null; pageTo?: number | null }, pageCount: number | null) {
    const { pageFrom, pageTo } = value;
    if (pageFrom && pageTo && pageFrom > pageTo) {
      throw new UnprocessableEntityException({ code: "MINUTE_NOT_CONFIRMABLE", detail: "A página inicial deve ser anterior ou igual à final." });
    }
    if (pageCount && ((pageFrom ?? 0) > pageCount || (pageTo ?? 0) > pageCount)) {
      throw new UnprocessableEntityException({
        code: "MINUTE_NOT_CONFIRMABLE", detail: `O arquivo tem ${pageCount} ${pageCount === 1 ? "página" : "páginas"}.`,
      });
    }
  }

  /**
   * Substitui o texto por página da ata; devolve o total de caracteres gravados.
   * Trecho sem página informada fica na página inicial da ata (o banco exige a página).
   */
  private async replaceText(
    trx: Kysely<Database>, tenantId: string, minuteId: string, text: { page: number | null; content: string }[], defaultPage: number,
  ) {
    const chunks = text.map((chunk) => ({ page: chunk.page ?? defaultPage, content: chunk.content.trim() })).filter((chunk) => chunk.content);
    await sql`delete from minute_chunks where tenant_id = ${tenantId}::uuid and minute_id = ${minuteId}::uuid`.execute(trx);
    if (chunks.length) {
      await sql`
        insert into minute_chunks (tenant_id, minute_id, page, seq, content)
        select ${tenantId}::uuid, ${minuteId}::uuid, c.page, c.ordinality, c.content
          from rows from (jsonb_to_recordset(${JSON.stringify(chunks)}::jsonb) as (page int, content text))
               with ordinality as c(page, content, ordinality)
      `.execute(trx);
    }
    return chunks.reduce((sum, chunk) => sum + chunk.content.length, 0);
  }

  private async textChars(trx: Kysely<Database>, tenantId: string, minuteId: string) {
    const result = await sql<{ chars: string }>`
      select coalesce(sum(length(content)), 0)::text as chars from minute_chunks
       where tenant_id = ${tenantId}::uuid and minute_id = ${minuteId}::uuid
    `.execute(trx);
    return Number(result.rows[0]?.chars ?? 0);
  }

  /** Arquivo fica "Pronto" quando tem atas e todas estão confirmadas; volta a "Enviado" caso contrário */
  private async refreshFileStatus(trx: Kysely<Database>, tenantId: string, fileId: string) {
    await sql`
      update document_files f set status = case
          when exists (select 1 from minutes m where m.tenant_id = f.tenant_id and m.file_id = f.id and m.status <> 'REMOVED')
           and not exists (select 1 from minutes m where m.tenant_id = f.tenant_id and m.file_id = f.id and m.status = 'DRAFT')
          then 'READY' else 'UPLOADED' end
       where f.tenant_id = ${tenantId}::uuid and f.id = ${fileId}::uuid and f.status in ('UPLOADED', 'READY')
    `.execute(trx);
  }

  private async removeObject(path: string) {
    const { error } = await this.storage.remove([path]);
    if (error) this.logger.warn(`Não foi possível remover documento rejeitado: ${error.message}`);
  }
}
