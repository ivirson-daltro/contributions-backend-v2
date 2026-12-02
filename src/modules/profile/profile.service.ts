import { Injectable, UnprocessableEntityException } from "@nestjs/common";
import { Kysely, sql } from "kysely";
import { AuditService } from "../../common/audit/audit.service";
import { Database, TenantTransactions } from "../../common/database/database.module";
import { UpdateProfileDto } from "./profile.dto";

interface ProfileRow {
  display_name: string | null;
  avatar_updated_at: string | null;
  member_id: string | null;
  member_name: string | null;
  email: string | null;
  phone: string | null;
  gender: string | null;
  birth_date: string | null;
  member_type: string | null;
  status: string | null;
  entry_date: string | null;
  baptism_date: string | null;
  zip_code: string | null;
  street: string | null;
  number: string | null;
  complement: string | null;
  neighborhood: string | null;
  city: string | null;
  state: string | null;
}

export interface ProfileUser {
  userId: string;
  email?: string | null;
}

const CONTACT_COLUMNS = {
  email: "email",
  phone: "phone",
  gender: "gender",
  birthDate: "birth_date",
  zipCode: "zip_code",
  street: "street",
  number: "number",
  complement: "complement",
  neighborhood: "neighborhood",
  city: "city",
  state: "state",
} as const;

type ContactField = keyof typeof CONTACT_COLUMNS;

/** Perfil do usuário logado dentro da igreja: nome de exibição (global) + contato do membro vinculado */
@Injectable()
export class ProfileService {
  constructor(
    private readonly transactions: TenantTransactions,
    private readonly audit: AuditService,
  ) {}

  get(tenantId: string, membershipId: string, user: ProfileUser) {
    return this.transactions.withTenantTx({ tenantId, userId: user.userId }, async (trx) =>
      this.toProfile(await this.load(trx, tenantId, membershipId, user.userId), user));
  }

  update(tenantId: string, membershipId: string, user: ProfileUser, body: UpdateProfileDto) {
    return this.transactions.withTenantTx({ tenantId, userId: user.userId }, async (trx) => {
      const before = await this.load(trx, tenantId, membershipId, user.userId);
      if (body.contact && !before.member_id) {
        throw new UnprocessableEntityException({
          code: "MEMBER_NOT_LINKED",
          detail: "Seu acesso não está vinculado a um cadastro de membro.",
        });
      }

      await sql`
        insert into user_profiles (user_id, display_name)
        values (${user.userId}::uuid, ${body.displayName})
        on conflict (user_id) do update set display_name = excluded.display_name
      `.execute(trx);

      const changed: string[] = [];
      if (before.display_name !== body.displayName) changed.push("displayName");
      if (body.contact && before.member_id) {
        const contact = body.contact;
        const fields = (Object.keys(CONTACT_COLUMNS) as ContactField[])
          .filter((field) => (contact[field] ?? null) !== before[CONTACT_COLUMNS[field]]);
        if (fields.length) {
          await sql`
            update members set ${sql.join(fields.map((field) =>
              field === "birthDate"
                ? sql`birth_date = ${contact[field] ?? null}::date`
                : sql`${sql.ref(CONTACT_COLUMNS[field])} = ${contact[field] ?? null}`))}
             where tenant_id = ${tenantId}::uuid and id = ${before.member_id}::uuid
          `.execute(trx);
          changed.push(...fields);
        }
      }

      const after = await this.load(trx, tenantId, membershipId, user.userId);
      if (changed.length) {
        await this.audit.record(trx, {
          action: "PROFILE_UPDATED",
          entity: before.member_id ? "member" : "user_profile",
          entityId: before.member_id ?? user.userId,
          before: this.snapshot(before),
          after: { ...this.snapshot(after), changedFields: changed },
        });
      }
      return this.toProfile(after, user);
    });
  }

  private async load(trx: Kysely<Database>, tenantId: string, membershipId: string, userId: string) {
    const result = await sql<ProfileRow>`
      select up.display_name, up.avatar_updated_at::text as avatar_updated_at, m.id as member_id, m.name as member_name,
             m.email, m.phone, m.gender, m.birth_date::text as birth_date, mt.description as member_type, m.status,
             m.entry_date::text as entry_date, m.baptism_date::text as baptism_date, m.zip_code, m.street, m.number, m.complement,
             m.neighborhood, m.city, m.state
        from tenant_memberships tm
        left join user_profiles up on up.user_id = tm.user_id
        left join members m on m.tenant_id = tm.tenant_id and m.id = tm.member_id and m.deleted_at is null
        left join member_types mt on mt.tenant_id = m.tenant_id and mt.id = m.member_type_id
       where tm.tenant_id = ${tenantId}::uuid and tm.id = ${membershipId}::uuid and tm.user_id = ${userId}::uuid
    `.execute(trx);
    const row = result.rows[0];
    if (!row) throw new UnprocessableEntityException({ code: "MEMBERSHIP_NOT_FOUND" });
    return row;
  }

  private snapshot(row: ProfileRow) {
    return {
      displayName: row.display_name,
      ...Object.fromEntries((Object.keys(CONTACT_COLUMNS) as ContactField[])
        .map((field) => [field, row[CONTACT_COLUMNS[field]]])),
    };
  }

  private toProfile(row: ProfileRow, user: ProfileUser) {
    return {
      displayName: row.display_name,
      loginEmail: user.email ?? null,
      avatarUpdatedAt: row.avatar_updated_at,
      member: row.member_id
        ? {
            id: row.member_id,
            name: row.member_name,
            email: row.email,
            phone: row.phone,
            gender: row.gender,
            birthDate: row.birth_date,
            zipCode: row.zip_code,
            street: row.street,
            number: row.number,
            complement: row.complement,
            neighborhood: row.neighborhood,
            city: row.city,
            state: row.state,
            /** Só leitura: gerenciados pela igreja */
            memberType: row.member_type,
            status: row.status,
            entryDate: row.entry_date,
            baptismDate: row.baptism_date,
          }
        : null,
    };
  }
}
