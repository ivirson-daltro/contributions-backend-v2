const assert = require("node:assert/strict");
const { test } = require("node:test");
const { Kysely, PostgresDialect } = require("kysely");

Object.assign(process.env, {
  NODE_ENV: "test",
  SUPABASE_DB_URL: "postgresql://localhost/test",
  SUPABASE_DB_OWNER_URL: "postgresql://localhost/test",
  SUPABASE_URL: "https://example.test",
  SUPABASE_JWKS_URL: "https://example.test/jwks",
  SUPABASE_SERVICE_KEY: "test",
  APP_BASE_DOMAIN: "example.test",
});
require("reflect-metadata");
const { DocumentsService, pdfPageCount } = require("../dist/modules/documents/documents.service");
const { DocumentsController } = require("../dist/modules/documents/documents.controller");
const { createMinuteSchema, documentTextQuerySchema, documentUploadSchema, minutesSearchSchema } = require("../dist/modules/documents/documents.dto");
const { pageText } = require("../dist/modules/documents/pdf-text");
const { renderReport } = require("../dist/common/pdf/report-layout");
const { permissionsForRoles } = require("../dist/common/authorization/permissions");
const { REQUIRED_PERMISSIONS_KEY } = require("../dist/common/authorization/require-permissions.decorator");
const { documentsDb } = require("./helpers/documents-db.cjs");

const TENANT = "00000000-0000-4000-8000-000000000001";
const OTHER = "00000000-0000-4000-8000-000000000002";
const ANA = "00000000-0000-4000-8000-0000000000a1";
const ctx = { tenantId: TENANT, userId: ANA };

function pdf(pages, marker = "") {
  const objects = Array.from({ length: pages }, (_, i) => `${i + 3} 0 obj << /Type /Page /Parent 2 0 R >> endobj`).join("\n");
  return Buffer.from(`%PDF-1.4\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n2 0 obj << /Type /Pages /Count ${pages} >> endobj\n${objects}\n%${marker}\n%%EOF`);
}

const codeOf = (error) => error.getResponse().code;

async function setup() {
  const db = await documentsDb();
  await db.exec(`insert into tenants values ('${TENANT}'), ('${OTHER}'); insert into tenant_settings values ('${TENANT}'), ('${OTHER}');`);
  const kysely = new Kysely({ dialect: new PostgresDialect({ pool: {} }) });
  const base = kysely.getExecutor();
  const executor = (conn) => new Proxy(base, {
    get(target, prop) {
      if (prop === "executeQuery") return async (compiled) => conn.query(compiled.sql, [...compiled.parameters]);
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const transactions = {
    withTenantTx: async (context, callback) => db.transaction(async (tx) => {
      await tx.query(`select set_config('app.tenant_id', $1, true)`, [context.tenantId]);
      return callback({ getExecutor: () => executor(tx) });
    }),
  };
  const audit = { record: async (trx, record) => {
    await trx.getExecutor().executeQuery({ sql: `insert into audit_log values ($1,$2,$3,$4,$5,$6)`, parameters: [
      record.action, record.entity, record.entityId,
      record.before === undefined ? null : JSON.stringify(record.before),
      record.after === undefined ? null : JSON.stringify(record.after), record.reason ?? null] });
  } };
  const objects = new Map();
  const storage = {
    async createSignedUploadUrl(path) { return { data: { signedUrl: `https://example.test/upload/${path}`, token: "t", path }, error: null }; },
    async createSignedUrl(path, expiresIn) { return { data: { signedUrl: `https://example.test/sign/${path}?e=${expiresIn}` }, error: null }; },
    async download(path) { const body = objects.get(path); return body ? { data: new Blob([body]), error: null } : { data: null, error: { message: "ausente" } }; },
    async remove(paths) { paths.forEach((path) => objects.delete(path)); return { error: null }; },
  };
  const service = new DocumentsService(transactions, audit, storage);
  /** Envio completo: reserva, "PUT" no storage e conferência */
  async function send(bytes, fileName = "livro.pdf", mimeType = "application/pdf") {
    const reservation = await service.createUpload(ctx, { fileName, mimeType, sizeBytes: bytes.length });
    const path = (await db.query(`select path from document_files where id = $1`, [reservation.fileId])).rows[0].path;
    objects.set(path, bytes);
    return { reservation, path, confirm: () => service.confirmUpload(ctx, reservation.fileId) };
  }
  const actions = async () => (await db.query(`select action from audit_log`)).rows.map((row) => row.action);
  return { db, service, objects, send, actions };
}

test("permissões: leitura para os cinco perfis, escrita só para administrador e secretário", () => {
  const writes = ["upload", "confirm", "text", "createMinute", "updateMinute", "confirmMinute", "removeMinute", "remove"];
  const reads = ["search", "listMinutes", "getMinute", "listFiles", "getFile", "url"];
  for (const method of writes) assert.deepEqual(Reflect.getMetadata(REQUIRED_PERMISSIONS_KEY, DocumentsController.prototype[method]), ["documents:write"]);
  for (const method of reads) assert.deepEqual(Reflect.getMetadata(REQUIRED_PERMISSIONS_KEY, DocumentsController.prototype[method]), ["documents:read"]);
  for (const role of ["TENANT_ADMIN", "TREASURER", "SECRETARY", "FISCAL", "PRESIDENT"]) {
    assert.ok(permissionsForRoles([role]).includes("documents:read"), role);
  }
  assert.deepEqual(["TENANT_ADMIN", "TREASURER", "SECRETARY", "FISCAL", "PRESIDENT"]
    .filter((role) => permissionsForRoles([role]).includes("documents:write")), ["TENANT_ADMIN", "SECRETARY"]);
});

test("contratos e contagem de páginas", () => {
  assert.equal(documentUploadSchema.safeParse({ fileName: "a.pdf", mimeType: "application/pdf", sizeBytes: 10 }).success, true);
  assert.equal(documentUploadSchema.safeParse({ fileName: "a.exe", mimeType: "application/x-msdownload", sizeBytes: 10 }).success, false);
  assert.equal(documentUploadSchema.safeParse({ fileName: "a.pdf", mimeType: "application/pdf", sizeBytes: 51 * 1024 * 1024 }).success, false);
  assert.equal(createMinuteSchema.safeParse({ title: "Ata", pageFrom: 4, pageTo: 2 }).success, false);
  assert.equal(createMinuteSchema.safeParse({ title: "Ata", meetingDate: "2025-02-30" }).success, false);
  assert.deepEqual(createMinuteSchema.parse({ title: "Ata", topics: ["obras", "obras"] }).topics, ["obras"]);
  assert.equal(minutesSearchSchema.safeParse({ q: "a" }).success, false);
  assert.equal(pdfPageCount(pdf(7)), 7);
  assert.equal(pdfPageCount(Buffer.from("%PDF-1.7 sem estrutura visível")), null);
});

test("envio em duas fases: confere assinatura, páginas e recusa conteúdo repetido", async () => {
  const { db, service, objects, send, actions } = await setup();
  await assert.rejects(service.createUpload(ctx, { fileName: "ata.png", mimeType: "application/pdf", sizeBytes: 10 }),
    (error) => codeOf(error) === "DOCUMENT_INVALID");

  const first = await send(pdf(12));
  assert.ok(first.path.startsWith(`tenants/${TENANT}/documents/`));
  const file = await first.confirm();
  assert.deepEqual([file.status, file.pageCount, file.minutes], ["UPLOADED", 12, { confirmed: 0, draft: 0 }]);
  await assert.rejects(first.confirm(), (error) => codeOf(error) === "DOCUMENT_NOT_FOUND");

  const copy = await send(pdf(12), "copia.pdf");
  await assert.rejects(copy.confirm(), (error) => codeOf(error) === "DOCUMENT_DUPLICATE" && error.getResponse().existingFileId === file.id);
  assert.equal(objects.has(copy.path), false, "a cópia sai do storage");

  const fake = await send(Buffer.from("MZ executável disfarçado"), "falso.pdf");
  await assert.rejects(fake.confirm(), (error) => codeOf(error) === "DOCUMENT_INVALID");

  const huge = await send(pdf(201, "grande"), "grande.pdf");
  await assert.rejects(huge.confirm(), (error) => codeOf(error) === "DOCUMENT_TOO_LARGE");

  const photo = await send(Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(20)]), "pagina.jpg", "image/jpeg");
  assert.equal((await photo.confirm()).pageCount, 1);

  const list = await service.listFiles(ctx, {});
  assert.deepEqual(list.data.map((item) => item.name).sort(), ["livro.pdf", "pagina.jpg"]);
  assert.equal(list.meta.total, 2);
  assert.deepEqual(await actions(), ["DOCUMENT_UPLOADED", "DOCUMENT_UPLOADED"]);
  const { url } = await service.fileUrl(ctx, file.id);
  assert.match(url, /e=900$/);
  await assert.rejects(db.exec(`delete from document_files where id = '${file.id}'`), /DELETE_FORBIDDEN/);
});

test("atas: rascunho fica fora da lista e da busca até ser confirmado", async () => {
  const { service, send, actions } = await setup();
  const file = await (await send(pdf(10))).confirm();
  const draft = await service.createMinute(ctx, file.id, {
    title: "Assembleia ordinária de março", meetingDate: "2025-03-02", meetingType: "ORDINARY", minuteNumber: "12/2025",
    pageFrom: 1, pageTo: 3, topics: ["patrimônio"],
    text: [{ page: 2, content: "Foi aprovada a aquisição de dois ventiladores de teto para o templo." }, { page: 3, content: "  " }],
  });
  assert.deepEqual([draft.status, draft.seq, draft.text.length], ["DRAFT", 1, 1]);
  assert.equal((await service.listMinutes(ctx, {})).meta.total, 0);
  assert.equal((await service.search(ctx, { q: "ventilador" })).meta.total, 0);
  assert.equal((await service.getFile(ctx, file.id)).status, "UPLOADED");

  await assert.rejects(service.confirmMinute(ctx, draft.id, draft.version + 1), (error) => codeOf(error) === "STALE_VERSION");
  const confirmed = await service.confirmMinute(ctx, draft.id, draft.version);
  assert.equal(confirmed.status, "CONFIRMED");
  assert.equal((await service.getFile(ctx, file.id)).status, "READY");

  const found = await service.search(ctx, { q: "compra de ventiladores" });
  assert.equal(found.meta.total, 1);
  assert.equal(found.data[0].minute.title, "Assembleia ordinária de março");
  assert.deepEqual(found.data[0].hits.map((hit) => hit.page), [2]);
  assert.match(found.data[0].hits[0].snippet, /\[\[ventiladores\]\]/);
  assert.equal((await service.search(ctx, { q: "PATRIMONIO" })).meta.total, 1, "assuntos entram na busca");
  assert.equal((await service.search(ctx, { q: "ventilador", from: "2025-04-01" })).meta.total, 0, "filtro por período");

  const listed = await service.listMinutes(ctx, { year: "2025" });
  assert.deepEqual([listed.meta.total, listed.years], [1, [2025]]);
  assert.equal((await service.listMinutes(ctx, { q: "12/2025" })).meta.total, 1);

  // nova ata manual confirmada de uma vez; outra em rascunho devolve o arquivo para "Enviado"
  const direct = await service.createMinute(ctx, file.id, { title: "Assembleia extraordinária", pageFrom: 4, pageTo: 5, confirm: true });
  assert.deepEqual([direct.status, direct.seq], ["CONFIRMED", 2]);
  await service.createMinute(ctx, file.id, { title: "", pageFrom: 6 });
  assert.equal((await service.getFile(ctx, file.id)).status, "UPLOADED");

  assert.deepEqual(await actions(), ["DOCUMENT_UPLOADED", "MINUTE_CREATED", "MINUTE_CONFIRMED", "MINUTE_CREATED", "MINUTE_CONFIRMED", "MINUTE_CREATED"]);
});

test("atas: validação de páginas, título, edição com versão e remoção", async () => {
  const { db, service, send, actions } = await setup();
  const file = await (await send(pdf(4))).confirm();
  await assert.rejects(service.createMinute(ctx, file.id, { title: "Ata", pageFrom: 3, pageTo: 9 }),
    (error) => codeOf(error) === "MINUTE_NOT_CONFIRMABLE" && /4 páginas/.test(error.getResponse().detail));
  await assert.rejects(service.createMinute(ctx, file.id, { title: "  ", confirm: true }), (error) => codeOf(error) === "MINUTE_NOT_CONFIRMABLE");

  const minute = await service.createMinute(ctx, file.id, { title: "", text: [{ page: 1, content: "reforma do telhado" }] });
  await assert.rejects(service.confirmMinute(ctx, minute.id, minute.version), (error) => codeOf(error) === "MINUTE_NOT_CONFIRMABLE");
  const edited = await service.updateMinute(ctx, minute.id, {
    version: minute.version, title: "Ata da reforma", text: [{ page: 1, content: "Aprovada a reforma do telhado do salão." }], confirm: true,
  });
  assert.deepEqual([edited.status, edited.version, edited.text[0].content], ["CONFIRMED", minute.version + 1, "Aprovada a reforma do telhado do salão."]);
  await assert.rejects(service.updateMinute(ctx, minute.id, { version: minute.version, title: "x" }), (error) => codeOf(error) === "STALE_VERSION");
  await assert.rejects(service.updateMinute(ctx, minute.id, { version: edited.version, title: "" }), (error) => codeOf(error) === "MINUTE_NOT_CONFIRMABLE");
  const audit = (await db.query(`select "before", "after" from audit_log where action = 'MINUTE_UPDATED'`)).rows[0];
  assert.deepEqual([audit.before.title, audit.after.title, audit.after.textChars], ["", "Ata da reforma", 39]);

  await service.removeMinute(ctx, minute.id, edited.version);
  await assert.rejects(service.getMinute(ctx, minute.id), (error) => codeOf(error) === "MINUTE_NOT_FOUND");
  assert.equal((await service.search(ctx, { q: "telhado" })).meta.total, 0);
  await assert.rejects(db.exec(`delete from minutes where id = '${minute.id}'`), /DELETE_FORBIDDEN/);

  const other = await service.createMinute(ctx, file.id, { title: "Outra", confirm: true, text: [{ page: 2, content: "eleição da diretoria" }] });
  assert.equal((await service.search(ctx, { q: "eleicao" })).meta.total, 1);
  await service.removeFile(ctx, file.id);
  assert.equal((await service.search(ctx, { q: "eleicao" })).meta.total, 0, "remover o arquivo tira as atas da busca");
  assert.equal((await service.listMinutes(ctx, {})).meta.total, 0);
  await assert.rejects(service.getMinute(ctx, other.id), (error) => codeOf(error) === "MINUTE_NOT_FOUND");
  await assert.rejects(service.removeFile(ctx, file.id), (error) => codeOf(error) === "DOCUMENT_NOT_FOUND");
  assert.equal((await actions()).at(-1), "DOCUMENT_REMOVED");
});

test("texto do PDF: lê a camada de texto por página e grava a origem PDF_TEXT", async () => {
  const { db, service, send } = await setup();
  const bytes = await renderReport({ defaultStyle: { font: "Helvetica" }, content: [
    { text: "Ata da assembleia ordinária que aprovou a compra de ventiladores para o templo." },
    { text: "Segunda página:   eleição da diretoria\ne reforma do salão.", pageBreak: "before" },
    { text: "7", pageBreak: "before" },
  ] });
  const upload = await send(bytes);
  const file = await upload.confirm();
  assert.equal(file.pageCount, 3);

  const { pages } = await service.fileText(ctx, file.id, 2, 9);
  assert.deepEqual(pages.map((page) => page.page), [2, 3], "limita ao total de páginas");
  assert.equal(pages[0].content, "Segunda página: eleição da diretoria\ne reforma do salão.");
  assert.equal(pages[1].content, "", "página só com número conta como sem texto");

  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
  const image = await (await send(jpeg, "foto.jpg", "image/jpeg")).confirm();
  assert.deepEqual(await service.fileText(ctx, image.id, 1, 1), { pages: [] }, "imagem não tem camada de texto");
  const broken = await (await send(Buffer.concat([pdf(1), Buffer.from("x")]), "quebrado.pdf")).confirm();
  await assert.rejects(service.fileText(ctx, broken.id, 1, 1), (error) => codeOf(error) === "DOCUMENT_TEXT_UNAVAILABLE");
  await assert.rejects(service.fileText({ tenantId: OTHER, userId: ANA }, file.id, 1, 1), (error) => codeOf(error) === "DOCUMENT_NOT_FOUND");

  const minute = await service.createMinute(ctx, file.id, { title: "Ata 1", pageFrom: 1, pageTo: 1, text: (await service.fileText(ctx, file.id, 1, 1)).pages, textSource: "PDF_TEXT" });
  assert.equal(minute.source, "PDF");
  const edited = await service.updateMinute(ctx, minute.id, { title: "Ata 1", pageFrom: 1, pageTo: 1, version: minute.version });
  assert.equal(edited.source, "PDF", "edição sem textSource mantém a origem");
  const typed = await service.updateMinute(ctx, minute.id, { title: "Ata 1", version: edited.version, text: [{ page: 1, content: "x" }], textSource: "MANUAL" });
  assert.equal(typed.source, "MANUAL");
  assert.equal((await db.query("select text_source from minutes where id = $1", [minute.id])).rows[0].text_source, "MANUAL");

  assert.deepEqual(pageText([{ str: "  a  ", hasEOL: true }, { str: "", hasEOL: true }, { str: "", hasEOL: true }, { str: "b" }]), "a\n\nb");
  assert.equal(documentTextQuerySchema.safeParse({ from: "3", to: "2" }).success, false);
  assert.equal(documentTextQuerySchema.safeParse({ from: "1", to: "61" }).success, false);
  assert.equal(documentTextQuerySchema.safeParse({ from: "1", to: "60" }).success, true);
});

test("isolamento: com o role da API, outra igreja não vê arquivos, atas nem resultados de busca", async () => {
  const { db, service, send } = await setup();
  const file = await (await send(pdf(2))).confirm();
  await service.createMinute(ctx, file.id, { title: "Ata", confirm: true, text: [{ page: 1, content: "compra de ventilador" }] });
  await db.exec(`grant usage on schema public to ibg_api; grant select on tenants, tenant_settings to ibg_api;`);
  const asApi = async (tenantId, statement) => db.transaction(async (tx) => {
    await tx.query(`select set_config('app.tenant_id', $1, true)`, [tenantId]);
    await tx.query(`set local role ibg_api`);
    return (await tx.query(statement)).rows;
  });
  assert.equal((await asApi(TENANT, `select * from v2_search_minutes('ventilador')`)).length, 1);
  for (const statement of [`select * from document_files`, `select * from minutes`, `select * from minute_chunks`,
    `select * from v2_search_minutes('ventilador')`]) {
    assert.equal((await asApi(OTHER, statement)).length, 0, statement);
  }
  await assert.rejects(asApi(TENANT, `delete from minutes`), /DELETE_FORBIDDEN/);
  await assert.rejects(asApi(OTHER, `update minutes set title = 'x' returning id`).then((rows) => {
    if (rows.length === 0) throw new Error("permission denied (nenhuma linha visível)");
  }), /permission denied/);
});
