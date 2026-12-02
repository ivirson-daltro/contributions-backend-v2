import { BadRequestException, Inject, Injectable, InternalServerErrorException, Logger, NotFoundException } from "@nestjs/common";
import { randomUUID } from "node:crypto";
import { sql } from "kysely";
// sharp uses export = and this project does not enable esModuleInterop.
// eslint-disable-next-line @typescript-eslint/no-require-imports
import sharp = require("sharp");
import { AuditService } from "../../common/audit/audit.service";
import { TenantTransactions } from "../../common/database/database.module";

export const AVATAR_STORAGE = Symbol("AVATAR_STORAGE");
export const AVATAR_MAX_BYTES = 5_242_880;
const AVATAR_SIZE = 256;

/** Subconjunto do bucket do Supabase Storage usado aqui (permite dublê nos testes) */
export interface AvatarStorage {
  upload(key: string, body: Buffer, options: { contentType: string; upsert: boolean }): Promise<{ error: { message: string } | null }>;
  download(key: string): Promise<{ data: Blob | null; error: { message: string } | null }>;
  remove(keys: string[]): Promise<{ error: { message: string } | null }>;
}

export interface AvatarFile {
  buffer: Buffer;
  size: number;
  mimetype: string;
}

interface Context {
  tenantId: string;
  userId: string;
}

/** Foto de perfil do próprio usuário: guardada uma vez por usuário, vale em todas as igrejas */
@Injectable()
export class AvatarService {
  private readonly logger = new Logger(AvatarService.name);

  constructor(
    private readonly transactions: TenantTransactions,
    private readonly audit: AuditService,
    @Inject(AVATAR_STORAGE) private readonly storage: AvatarStorage,
  ) {}

  async get({ tenantId, userId }: Context) {
    const key = await this.transactions.withTenantTx({ tenantId, userId }, async (trx) => {
      const result = await sql<{ avatar_key: string | null }>`
        select avatar_key from user_profiles where user_id = ${userId}::uuid
      `.execute(trx);
      return result.rows[0]?.avatar_key ?? null;
    });
    if (!key) throw new NotFoundException({ code: "AVATAR_NOT_FOUND" });
    const { data, error } = await this.storage.download(key);
    if (error || !data) {
      this.logger.error(`Falha ao carregar foto do usuário ${userId}: ${error?.message ?? "objeto ausente"}`);
      throw new InternalServerErrorException({ code: "AVATAR_STORAGE_ERROR" });
    }
    return { contentType: "image/webp", data: Buffer.from(await data.arrayBuffer()) };
  }

  async upload({ tenantId, userId }: Context, file?: AvatarFile) {
    if (!file || file.size < 1 || file.size > AVATAR_MAX_BYTES || !this.validImage(file)) {
      throw new BadRequestException({ code: "VALIDATION_ERROR", detail: "Envie uma imagem PNG, JPEG ou WebP de até 5 MB." });
    }
    const image = await this.normalize(file.buffer);
    const key = `${userId}/${randomUUID()}.webp`;
    let uploaded = false;
    let previous: string | null = null;
    let updatedAt: string;
    try {
      updatedAt = await this.transactions.withTenantTx({ tenantId, userId }, async (trx) => {
        await sql`select pg_advisory_xact_lock(hashtext('user-avatar'), hashtext(${userId}))`.execute(trx);
        const existing = await sql<{ avatar_key: string | null }>`
          select avatar_key from user_profiles where user_id = ${userId}::uuid
        `.execute(trx);
        previous = existing.rows[0]?.avatar_key ?? null;
        const { error } = await this.storage.upload(key, image, { contentType: "image/webp", upsert: false });
        if (error) {
          this.logger.error(`Falha ao salvar foto do usuário ${userId}: ${error.message}`);
          throw new InternalServerErrorException({ code: "AVATAR_STORAGE_ERROR" });
        }
        uploaded = true;
        const saved = await sql<{ avatar_updated_at: string }>`
          insert into user_profiles (user_id, avatar_key, avatar_updated_at)
          values (${userId}::uuid, ${key}, now())
          on conflict (user_id) do update set avatar_key = excluded.avatar_key, avatar_updated_at = excluded.avatar_updated_at
          returning avatar_updated_at::text as avatar_updated_at
        `.execute(trx);
        await this.audit.record(trx, {
          action: "PROFILE_AVATAR_UPDATED", entity: "user_profile", entityId: userId, after: { replaced: previous !== null },
        });
        return saved.rows[0].avatar_updated_at;
      });
    } catch (error) {
      if (uploaded) await this.removeObject(key);
      throw error;
    }
    if (previous) await this.removeObject(previous);
    return { avatarUpdatedAt: updatedAt };
  }

  async remove({ tenantId, userId }: Context) {
    const previous = await this.transactions.withTenantTx({ tenantId, userId }, async (trx) => {
      await sql`select pg_advisory_xact_lock(hashtext('user-avatar'), hashtext(${userId}))`.execute(trx);
      const result = await sql<{ avatar_key: string | null }>`
        select avatar_key from user_profiles where user_id = ${userId}::uuid
      `.execute(trx);
      const key = result.rows[0]?.avatar_key ?? null;
      if (!key) return null;
      await sql`update user_profiles set avatar_key = null, avatar_updated_at = null where user_id = ${userId}::uuid`.execute(trx);
      await this.audit.record(trx, { action: "PROFILE_AVATAR_REMOVED", entity: "user_profile", entityId: userId });
      return key;
    });
    if (previous) await this.removeObject(previous);
    return { removed: previous !== null };
  }

  /** Corta em quadrado, corrige a orientação e descarta metadados (EXIF/GPS) */
  private async normalize(buffer: Buffer): Promise<Buffer> {
    try {
      return await sharp(buffer, { limitInputPixels: 40_000_000 })
        .rotate()
        .resize(AVATAR_SIZE, AVATAR_SIZE, { fit: "cover", position: "attention" })
        .webp({ quality: 85 })
        .toBuffer();
    } catch {
      throw new BadRequestException({ code: "VALIDATION_ERROR", detail: "Não foi possível ler a imagem enviada." });
    }
  }

  private validImage(file: AvatarFile): boolean {
    const bytes = file.buffer;
    return (file.mimetype === "image/png" && bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])))
      || (file.mimetype === "image/jpeg" && bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff)
      || (file.mimetype === "image/webp" && bytes.length >= 12 && bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "WEBP");
  }

  private async removeObject(key: string) {
    const { error } = await this.storage.remove([key]);
    if (error) this.logger.warn(`Não foi possível limpar foto substituída: ${error.message}`);
  }
}
