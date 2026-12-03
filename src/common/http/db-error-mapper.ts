export interface MappedDatabaseError {
  status: number;
  code: string;
  detail: string;
}

interface DatabaseErrorLike {
  code?: unknown;
  message?: unknown;
  constraint?: unknown;
  cause?: unknown;
}

function errorChain(error: unknown): DatabaseErrorLike[] {
  const chain: DatabaseErrorLike[] = [];
  let current: unknown = error;
  while (
    current &&
    typeof current === "object" &&
    !chain.includes(current as DatabaseErrorLike)
  ) {
    chain.push(current as DatabaseErrorLike);
    current = (current as DatabaseErrorLike).cause;
  }
  return chain;
}

export function mapDatabaseError(
  error: unknown,
): MappedDatabaseError | undefined {
  for (const candidate of errorChain(error)) {
    const code = typeof candidate.code === "string" ? candidate.code : "";
    const message =
      typeof candidate.message === "string" ? candidate.message : "";
    const constraint =
      typeof candidate.constraint === "string" ? candidate.constraint : "";

    if (code === "P0001") {
      const mappings: Array<[string, number, string]> = [
        ["MONTH_CLOSED:", 409, "MONTH_CLOSED"],
        ["MEMBER_REQUIRED:", 422, "MEMBER_REQUIRED"],
        ["CASH_ON_HAND_REQUIRED:", 422, "CASH_ON_HAND_REQUIRED"],
        ["LAST_TENANT_ADMIN:", 409, "LAST_TENANT_ADMIN"],
        ["LAST_PLATFORM_ADMIN:", 409, "LAST_PLATFORM_ADMIN"],
        ["PLATFORM_FORBIDDEN:", 403, "FORBIDDEN"],
        ["TENANT_HAS_ADMIN:", 409, "TENANT_HAS_ADMIN"],
        ["PLATFORM_SELF_CHANGE:", 409, "PLATFORM_SELF_CHANGE"],
        ["ALREADY_PLATFORM_ADMIN:", 409, "ALREADY_PLATFORM_ADMIN"],
        ["TENANT_NOT_FOUND", 404, "NOT_FOUND"],
        ["USER_NOT_FOUND", 404, "NOT_FOUND"],
        ["INVALID_STATUS", 422, "INVALID_STATUS"],
        ["REASON_REQUIRED:", 422, "REASON_REQUIRED"],
        ["TENANT_CANCELLED:", 409, "TENANT_CANCELLED_IRREVERSIBLE"],
        ["INVITATION_NOT_FOUND", 404, "NOT_FOUND"],
        ["INVITATION_ALREADY_USED", 410, "INVITATION_EXPIRED"],
        ["INVITATION_REVOKED", 410, "INVITATION_EXPIRED"],
        ["INVITATION_EXPIRED", 410, "INVITATION_EXPIRED"],
        ["INVITATION_EMAIL_MISMATCH:", 403, "INVITATION_EMAIL_MISMATCH"],
        ["TENANT_UNAVAILABLE:", 423, "TENANT_SUSPENDED"],
        ["DELETE_FORBIDDEN:", 500, "INTERNAL"],
        ["AUDIT_IMMUTABLE:", 500, "INTERNAL"],
      ];
      const match = mappings.find(([prefix]) => message.startsWith(prefix));
      if (match) {
        return { status: match[1], code: match[2], detail: message };
      }
      // travas da EBD: "EBD_CODIGO: mensagem para a pessoa"
      const ebd = /^(EBD_[A-Z_]+):\s*([\s\S]*)$/.exec(message);
      if (ebd) {
        return { status: ebd[1] === "EBD_PERIOD_CLOSED" ? 409 : 422, code: ebd[1], detail: ebd[2] };
      }
    }

    if (code === "23505") {
      if (constraint.endsWith("_desc_uk")) {
        return {
          status: 409,
          code: "DUPLICATE_DESCRIPTION",
          detail: "Descrição já cadastrada.",
        };
      }
      if (constraint === "fee_rules_name_uk") {
        return {
          status: 409,
          code: "DUPLICATE_NAME",
          detail: "Já existe uma regra com este nome.",
        };
      }
      if (constraint === "monthly_balances_period_uk") {
        return {
          status: 409,
          code: "DUPLICATE_PERIOD",
          detail: "Já existe um saldo para este período.",
        };
      }
      if (constraint === "payments_one_active") {
        return {
          status: 409,
          code: "ALREADY_PAID",
          detail: "Esta ocorrência já foi paga.",
        };
      }
      const ebdUnique: Record<string, [string, string]> = {
        ebd_enrollments_active_uk: ["EBD_ALREADY_ENROLLED", "O aluno já está matriculado em uma classe neste período."],
        ebd_lessons_day_uk: ["EBD_LESSON_DUPLICATE", "Esta classe já tem aula nesta data."],
        ebd_periods_name_uk: ["DUPLICATE_NAME", "Já existe um período com este nome."],
        ebd_classes_name_uk: ["DUPLICATE_NAME", "Já existe uma classe com este nome."],
        ebd_students_member_uk: ["EBD_STUDENT_EXISTS", "Este membro já está cadastrado como aluno."],
      };
      if (ebdUnique[constraint]) {
        const [ebdCode, detail] = ebdUnique[constraint];
        return { status: 409, code: ebdCode, detail };
      }
      if (constraint === "invitations_one_pending") {
        return {
          status: 409,
          code: "INVITATION_PENDING",
          detail: "Já existe um convite pendente para este e-mail.",
        };
      }
      if (constraint === "tenant_memberships_member_uk") {
        return {
          status: 409,
          code: "MEMBER_ALREADY_LINKED",
          detail: "Este membro já está vinculado a outro acesso ativo.",
        };
      }
      if (constraint.includes("slug")) {
        return {
          status: 409,
          code: "SLUG_TAKEN",
          detail: "Este identificador já está em uso.",
        };
      }
    }

    if (code === "23503") {
      return {
        status: 422,
        code: "INVALID_REFERENCE",
        detail: "Uma das referências informadas não existe.",
      };
    }
  }
  return undefined;
}
