// Massa de uma igreja criada pela própria API (como um usuário faria), para as suítes de isolamento e E2E.
// Cada passo confere o status; uma falha aqui mostra a rota e a resposta.
const crypto = require("node:crypto");

/** PDF mínimo válido, de uma página, com camada de texto */
function minimalPdf(text = "Ata da assembleia ordinaria") {
  const stream = `BT /F1 12 Tf 72 720 Td (${text}) Tj ET`;
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  let body = "%PDF-1.4\n";
  const offsets = [];
  objects.forEach((object, index) => {
    offsets.push(body.length);
    body += `${index + 1} 0 obj\n${object}\nendobj\n`;
  });
  const xref = body.length;
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets) body += `${String(offset).padStart(10, "0")} 00000 n \n`;
  body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(body, "latin1");
}

/** PNG 1×1 válido */
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

function today(timezone = "America/Sao_Paulo") {
  return new Intl.DateTimeFormat("en-CA", { timeZone: timezone }).format(new Date());
}

async function seedTenant(h, tenant) {
  const admin = tenant.users.TENANT_ADMIN;
  const date = today();
  const [year, month] = date.split("-").map(Number);
  const ids = {};

  async function call(method, path, body, { idempotent = false, as = admin } = {}) {
    const headers = idempotent ? { "idempotency-key": crypto.randomUUID() } : {};
    const response = await h.request(method, path, { as, tenant, body, headers });
    if (response.status >= 300) {
      throw new Error(`massa ${tenant.key}: ${method} ${path} → ${response.status} ${JSON.stringify(response.data)}`);
    }
    return response.data;
  }
  const list = (data) => data?.data ?? data?.items ?? data;

  // Catálogos semeados
  const types = list(await call("GET", "/catalogs/contribution-types"));
  const methods = list(await call("GET", "/catalogs/payment-methods"));
  const receiptMethods = list(await call("GET", "/catalogs/receipt-methods"));
  const memberTypes = list(await call("GET", "/catalogs/member-types"));
  const categories = list(await call("GET", "/settings/catalogs/expense-categories"));
  ids.contributionTypeId = types[0].id;
  // meio de pagamento (despesas e baixas) e meio de recebimento (contribuições) são cadastros separados
  ids.paymentMethodId = (methods.find((item) => item.kind === "CASH") ?? methods[0]).id;
  ids.receiptMethodId = (receiptMethods.find((item) => item.kind === "CASH") ?? receiptMethods[0]).id;
  ids.memberTypeId = memberTypes[0].id;
  ids.categoryId = categories[0].id;
  ids.catalogItemId = (await call("POST", "/settings/catalogs/expense-categories", { description: `Categoria ${tenant.key}` })).id;

  // Membros
  ids.memberId = (await call("POST", "/members", { name: `Maria ${tenant.key}`, memberTypeId: ids.memberTypeId, birthDate: "1990-05-10" })).id;
  ids.guardianMemberId = (await call("POST", "/members", { name: `Jose ${tenant.key}`, memberTypeId: ids.memberTypeId })).id;
  // professor da EBD é membro; o acesso com perfil de professor fica vinculado a esse cadastro
  ids.teacherMemberId = (await call("POST", "/members", { name: `Professora ${tenant.key}`, memberTypeId: ids.memberTypeId, birthDate: "1980-03-15" })).id;
  await call("PUT", `/team/users/${tenant.users.EBD_TEACHER.membershipId}/member`, { memberId: ids.teacherMemberId });

  // Fechamento: abertura, depósito e conferência semanal do mês corrente
  await call("PUT", `/monthly-closings/${year}/${month}/opening-balance`, { amount: "100.00", cash: "50.00" });
  ids.cashTransferId = (await call("POST", `/monthly-closings/${year}/${month}/cash-transfers`, { direction: "DEPOSIT", occurredOn: date, amount: "10.00" })).id
    ?? null;
  const closing = await call("GET", `/monthly-closings/${year}/${month}`);
  if (!ids.cashTransferId) ids.cashTransferId = closing.cashTransfers.items[0].id;
  ids.weekStart = closing.cashOnHand.weeks.find((week) => !week.isFuture).start;
  await call("PUT", `/monthly-closings/${year}/${month}/cash-on-hand/${ids.weekStart}`, { amount: "40.00" });
  ids.year = year;
  ids.month = month;

  // Contribuição e despesa (com anexo enviado pelo Storage falso)
  const contribution = await call("POST", "/contributions", {
    contributionTypeId: ids.contributionTypeId, paymentMethodId: ids.receiptMethodId, memberId: ids.memberId,
    amount: "100.00", occurredOn: date,
  }, { idempotent: true });
  ids.contributionId = contribution.id;
  ids.contributionVersion = contribution.version;

  const upload = await call("POST", "/attachments/uploads", { purpose: "EXPENSE", fileName: "recibo.png", mimeType: "image/png", sizeBytes: PNG.length });
  ids.attachmentId = upload.attachmentId ?? upload.id;
  await putUploadedObject(h, "attachments", "attachments", ids.attachmentId, PNG);
  const expense = await call("POST", "/expenses", {
    description: `Despesa ${tenant.key}`, amount: "30.00", occurredOn: date, categoryId: ids.categoryId,
    paymentMethodId: ids.paymentMethodId, attachmentIds: [ids.attachmentId],
  }, { idempotent: true });
  ids.expenseId = expense.id;
  ids.expenseVersion = expense.version;

  // Contas a pagar: conta, ocorrência paga e anexo da conta
  const payable = await call("POST", "/payables", {
    description: `Aluguel ${tenant.key}`, categoryId: ids.categoryId, amount: "50.00", type: "ONCE", dueDate: date, startDate: date,
  }, { idempotent: true });
  ids.payableId = payable.id;
  const occurrences = list(await call("GET", `/payable-occurrences?payableId=${ids.payableId}`));
  ids.occurrenceId = occurrences[0].id;
  const receipt = await call("POST", "/payable-attachments/uploads", { purpose: "PAYMENT", fileName: "comprovante.png", mimeType: "image/png", sizeBytes: PNG.length });
  ids.payableAttachmentId = receipt.attachmentId ?? receipt.id;
  await putUploadedObject(h, "attachments", "attachments", ids.payableAttachmentId, PNG);
  const payment = await call("POST", `/payable-occurrences/${ids.occurrenceId}/payments`, {
    paidAt: date, amount: "50.00", categoryId: ids.categoryId, paymentMethodId: ids.paymentMethodId,
    attachmentIds: [ids.payableAttachmentId],
  }, { idempotent: true });
  ids.paymentId = payment.id ?? payment.payment?.id;

  // Equipe e acesso dos perfis
  const invitation = await call("POST", "/team/invitations", { email: `convidado.${tenant.key.toLowerCase()}@example.test`, roles: ["FISCAL"] });
  ids.invitationId = invitation.invitation?.id ?? invitation.id;
  ids.invitationToken = invitation.token;
  await call("PUT", "/tenant/role-access", { access: { SECRETARY: { contributions: "READ" } } });

  // Atas e documentos
  const pdf = minimalPdf();
  const documentUpload = await call("POST", "/documents/uploads", { fileName: "ata.pdf", mimeType: "application/pdf", sizeBytes: pdf.length });
  ids.fileId = documentUpload.fileId;
  await putUploadedObject(h, "document_files", "documents", ids.fileId, pdf);
  await call("POST", `/documents/${ids.fileId}/confirm`);
  const minute = await call("POST", `/documents/${ids.fileId}/minutes`, {
    title: `Assembleia ${tenant.key}`, meetingDate: date, meetingType: "ORDINARY", pageFrom: 1, pageTo: 1,
    text: [{ page: 1, content: `Texto da ata da igreja ${tenant.key}` }], confirm: true,
  });
  ids.minuteId = minute.id;
  ids.minuteVersion = minute.version;

  // EBD
  const period = await call("POST", "/ebd/periods", { name: `Ano ${year} ${tenant.key}`, startsOn: `${year}-01-01`, endsOn: `${year}-12-31` });
  ids.periodId = period.id;
  await call("POST", `/ebd/periods/${ids.periodId}/activate`);
  ids.classId = (await call("POST", "/ebd/classes", { name: `Adultos ${tenant.key}`, kind: "AGE", minAge: 18 })).id;
  await call("PUT", `/ebd/classes/${ids.classId}/teachers`, { teachers: [{ memberId: ids.teacherMemberId, role: "TEACHER" }] });
  // todo membro já é aluno
  ids.studentId = list(await call("GET", "/ebd/students?kind=MEMBER&pageSize=100")).find((item) => item.memberId === ids.memberId).id;
  ids.enrollmentId = (await call("POST", "/ebd/enrollments", { studentId: ids.studentId, classId: ids.classId, periodId: ids.periodId, enrolledOn: `${year}-01-02` })).id;
  const lesson = await call("POST", "/ebd/lessons", { classId: ids.classId, periodId: ids.periodId, lessonDate: date, title: "Aula 1" });
  ids.lessonId = lesson.id;
  await call("POST", `/ebd/lessons/${ids.lessonId}/hold`);
  await call("PUT", `/ebd/lessons/${ids.lessonId}/attendance`, { items: [{ studentId: ids.studentId, status: "PRESENT" }], finalize: true });
  ids.noteId = (await call("POST", `/ebd/students/${ids.studentId}/notes`, { kind: "GENERAL", note: "Acompanhar" })).id;
  await call("PUT", "/ebd/settings", { absenceAlertMin: 4 });

  // Escala do mês (F25): ministério, culto regular e um mês com culto escalado e programação
  ids.ministryId = (await call("POST", "/settings/catalogs/ministries", { description: `Ministério de oração ${tenant.key}` })).id;
  const weekday = new Date(`${date}T12:00:00Z`).getUTCDay();
  const services = await call("PUT", "/settings/regular-services", { services: [{ name: "Culto da noite", weekday, startsAt: "19:30", active: true }] });
  ids.regularServiceId = services[0].id;
  ids.scheduleYear = Number(date.slice(0, 4));
  ids.scheduleMonth = Number(date.slice(5, 7));
  await call("PUT", `/schedule/${ids.scheduleYear}/${ids.scheduleMonth}`, {
    version: 0, notes: "Encontro das organizações: sexta-feira",
    services: [{ date, regularServiceId: ids.regularServiceId, leader: `Dirigente ${tenant.key}`, speaker: "Pastor" }],
    events: [{ date, title: "Caminhada de oração", ministryId: ids.ministryId }],
  });

  // Logo (Storage) e cartão do painel
  await uploadLogo(h, tenant, admin);

  // Linhas que nenhuma rota grava hoje (fase B das atas e outbox): direto no banco, para a suíte SQL ter massa
  await h.asOwner(async (db) => {
    await insertMinimalRow(db, "outbox_events", tenant.id, ids);
    await insertMinimalRow(db, "ai_usage", tenant.id, ids, { purpose: "EXTRACT" });
  });

  const audit = list(await call("GET", "/audit?limit=1"));
  ids.auditId = audit[0]?.id;
  return ids;
}

/** O front envia o arquivo pela URL assinada; aqui ele é colocado direto no Storage falso, no caminho gravado */
async function putUploadedObject(h, table, bucket, id, body, contentType) {
  const row = await h.asOwner((db) => db.query(`select path from ${table} where id = $1`, [id]));
  const path = row.rows[0]?.path;
  if (!path) throw new Error(`massa: ${table} ${id} sem caminho`);
  h.supabase.objects.set(`${bucket}/${path}`, { body, contentType: contentType ?? (body === PNG ? "image/png" : "application/pdf") });
}

async function uploadLogo(h, tenant, admin) {
  const form = new FormData();
  form.append("file", new Blob([PNG], { type: "image/png" }), "logo.png");
  const token = await h.supabase.sign(admin.id, { email: admin.email });
  const response = await fetch(`${h.api.url}/tenant/logo?theme=LIGHT`, {
    method: "PUT",
    headers: { authorization: `Bearer ${token}`, "x-tenant-id": tenant.id },
    body: form,
  });
  if (response.status >= 300) throw new Error(`massa ${tenant.key}: PUT /tenant/logo → ${response.status} ${await response.text()}`);
}

/** Insere uma linha com o mínimo exigido pela tabela (colunas obrigatórias sem padrão), lido do catálogo do banco */
async function insertMinimalRow(db, table, tenantId, ids, fixed = {}) {
  const columns = await db.query(
    `select column_name, data_type, udt_name, is_nullable, column_default, is_generated, identity_generation
       from information_schema.columns where table_schema = 'public' and table_name = $1 order by ordinal_position`,
    [table],
  );
  const values = { tenant_id: tenantId, ...fixed };
  for (const column of columns.rows) {
    const name = column.column_name;
    if (name in values || column.column_default !== null || column.is_nullable === "YES") continue;
    if (column.is_generated === "ALWAYS" || column.identity_generation) continue;
    if (name.endsWith("file_id")) values[name] = ids.fileId;
    else if (column.data_type === "uuid") values[name] = crypto.randomUUID();
    else if (/int|numeric|double|real/.test(column.data_type)) values[name] = 1;
    else if (column.data_type === "jsonb" || column.data_type === "json") values[name] = "{}";
    else if (column.data_type === "boolean") values[name] = false;
    else if (/timestamp|date/.test(column.data_type)) values[name] = new Date().toISOString();
    else values[name] = "test";
  }
  const names = Object.keys(values);
  await db.query(
    `insert into ${table} (${names.join(", ")}) values (${names.map((_, index) => `$${index + 1}`).join(", ")})`,
    Object.values(values),
  );
}

module.exports = { seedTenant, minimalPdf, PNG, today };
