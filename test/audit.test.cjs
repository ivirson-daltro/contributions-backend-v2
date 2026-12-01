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
const { AuditLogService, recordLabel, actorLabel, decodeCursor, encodeCursor } = require("../dist/modules/audit/audit-log.service");
const { AuditController } = require("../dist/modules/audit/audit.controller");
const { auditQuerySchema } = require("../dist/modules/audit/audit.dto");
const { REQUIRED_PERMISSIONS_KEY } = require("../dist/common/authorization/require-permissions.decorator");
const { ROLE_PERMISSIONS } = require("../dist/common/authorization/permissions");

const TENANT = "00000000-0000-4000-8000-000000000001";
const OTHER = "00000000-0000-4000-8000-000000000002";
const ANA = "00000000-0000-4000-8000-0000000000a1";
const BEATRIZ = "00000000-0000-4000-8000-0000000000b2";
const MEMBERSHIP = "00000000-0000-4000-8000-0000000000c3";

test("contratos, permissões e rótulos da auditoria", () => {
  assert.equal(auditQuerySchema.safeParse({ from: "2026-11-01", to: "2026-11-30", actor: "SYSTEM", limit: "50" }).success, true);
  assert.equal(auditQuerySchema.safeParse({ from: "2026-11-30", to: "2026-11-01" }).success, false);
  assert.equal(auditQuerySchema.safeParse({ entity: "contribution; drop" }).success, false);
  assert.equal(auditQuerySchema.safeParse({ limit: "500" }).success, false);
  for (const method of ["list", "filters", "exportCsv", "detail"]) {
    assert.deepEqual(Reflect.getMetadata(REQUIRED_PERMISSIONS_KEY, AuditController.prototype[method]), ["audit:read"]);
  }
  assert.deepEqual(["TENANT_ADMIN", "FISCAL", "PRESIDENT"].map((role) => ROLE_PERMISSIONS[role].includes("audit:read")), [true, true, true]);
  assert.equal(ROLE_PERMISSIONS.TREASURER.includes("audit:read"), false);

  assert.equal(recordLabel({ entity: "monthly_balance", entity_id: "2026-11", before: null, after: null }), "Novembro de 2026");
  assert.equal(recordLabel({ entity: "contribution", entity_id: "x", before: null, after: { member: { name: "Ana Paula Martins" } } }), "Ana Paula Martins");
  assert.equal(recordLabel({ entity: "expense", entity_id: "x", before: { description: "Água", occurredOn: "2026-11-05" }, after: null }), "Água · nov/2026");
  assert.equal(recordLabel({ entity: "membership", entity_id: "x", before: null, after: null, subject: "Beatriz" }), "Beatriz");
  assert.equal(actorLabel({ source: "SYSTEM", actor: "Ana", actor_user_id: ANA }), "Sistema");
  assert.equal(actorLabel({ source: "V1", actor: null, actor_user_id: null }), "Sistema anterior (v1)");
  const cursor = { at: "2026-11-12T10:21:00.123456+00:00", id: "00000000-0000-4000-8000-000000000009" };
  assert.deepEqual(decodeCursor(encodeCursor(cursor)), cursor);
  assert.throws(() => decodeCursor("bm9wZQ"), (error) => error.getResponse().code === "VALIDATION_ERROR");
});

test("consulta real: filtros no fuso da igreja, cursor, busca, detalhe e CSV", async () => {
  const { PGlite } = require("@electric-sql/pglite");
  const db = new PGlite();
  await db.exec(`
    create table tenants (id uuid primary key, timezone text not null);
    create table user_profiles (user_id uuid primary key, display_name text);
    create table tenant_memberships (id uuid primary key, tenant_id uuid, user_id uuid);
    create table audit_log (id uuid not null default gen_random_uuid(), tenant_id uuid not null, created_at timestamptz not null,
      actor_user_id uuid, actor_membership_id uuid, action text not null, entity text not null, entity_id text,
      "before" jsonb, "after" jsonb, reason text, request_id text, source text not null default 'APP');
  `);
  await db.query("insert into tenants values ($1,'America/Sao_Paulo'),($2,'UTC')", [TENANT, OTHER]);
  await db.query("insert into user_profiles values ($1,'Ana Martins'),($2,'Beatriz Santos')", [ANA, BEATRIZ]);
  await db.query("insert into tenant_memberships values ($1,$2,$3)", [MEMBERSHIP, TENANT, BEATRIZ]);
  const insert = (tenant, at, actor, action, entity, entityId, before, after, extra = {}) => db.query(
    `insert into audit_log (tenant_id, created_at, actor_user_id, action, entity, entity_id, "before", "after", reason, request_id, source)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
    [tenant, at, actor, action, entity, entityId, before && JSON.stringify(before), after && JSON.stringify(after),
      extra.reason ?? null, extra.requestId ?? null, extra.source ?? "APP"]);
  // 01/11 00:30 em São Paulo = 01/11 03:30 UTC; 31/10 23:30 local = 01/11 02:30 UTC
  await insert(TENANT, "2026-11-01T02:30:00Z", ANA, "MONTH_CLOSED", "monthly_balance", "2026-10", null, { accumulated: 100 });
  await insert(TENANT, "2026-11-01T03:30:00Z", null, "OPENING_CARRIED_OVER", "monthly_balance", "2026-11", null, { amount: "100.00" },
    { source: "SYSTEM" });
  await insert(TENANT, "2026-11-12T13:21:00Z", ANA, "CONTRIBUTION_UPDATED", "contribution", "c1",
    { amount: "1500.00", observation: "Valor a conferir", member: { name: "Ana Paula Martins" } },
    { amount: "1650.00", observation: "Referente a novembro", member: { name: "Ana Paula Martins" } },
    { reason: "Valor corrigido conforme comprovante", requestId: "req-7f3a" });
  await insert(TENANT, "2026-11-12T13:48:00Z", BEATRIZ, "membership.roles_changed", "membership", MEMBERSHIP,
    { roles: ["SECRETARY"] }, { roles: ["FISCAL"] }, { reason: "Nova função" });
  await insert(OTHER, "2026-11-12T14:00:00Z", ANA, "CONTRIBUTION_UPDATED", "contribution", "c9", null, { member: { name: "Outra igreja" } });

  const kysely = new Kysely({ dialect: new PostgresDialect({ pool: {} }) });
  const base = kysely.getExecutor();
  const executor = (conn) => new Proxy(base, {
    get(target, prop) {
      if (prop === "executeQuery") return async (compiled) => conn.query(compiled.sql, [...compiled.parameters]);
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const transactions = { withTenantTx: async (_ctx, callback) => db.transaction((tx) => callback({ getExecutor: () => executor(tx) })) };
  let permissions = ROLE_PERMISSIONS.TENANT_ADMIN;
  const context = { current: () => ({ permissions }) };
  const service = new AuditLogService(transactions, context);

  const all = await service.list(TENANT, ANA, {});
  assert.deepEqual(all.items.map((item) => [item.action, item.record, item.actor]), [
    ["membership.roles_changed", "Beatriz Santos", "Beatriz Santos"],
    ["CONTRIBUTION_UPDATED", "Ana Paula Martins", "Ana Martins"],
    ["OPENING_CARRIED_OVER", "Novembro de 2026", "Sistema"],
    ["MONTH_CLOSED", "Outubro de 2026", "Ana Martins"],
  ]);
  assert.equal(all.nextCursor, null);
  assert.equal("before" in all.items[0], false);

  // Paginação por cursor não repete nem pula registros
  const first = await service.list(TENANT, ANA, { limit: 3 });
  const second = await service.list(TENANT, ANA, { limit: 3, cursor: first.nextCursor });
  assert.deepEqual([...first.items, ...second.items].map((item) => item.id), all.items.map((item) => item.id));
  assert.equal(second.nextCursor, null);

  // Período no fuso da igreja: o fechamento das 23:30 de 31/10 fica fora de novembro
  const november = await service.list(TENANT, ANA, { from: "2026-11-01", to: "2026-11-30" });
  assert.equal(november.items.some((item) => item.action === "MONTH_CLOSED"), false);
  assert.equal((await service.list(TENANT, ANA, { to: "2026-10-31" })).items[0].action, "MONTH_CLOSED");

  assert.deepEqual((await service.list(TENANT, ANA, { actor: "SYSTEM" })).items.map((item) => item.action), ["OPENING_CARRIED_OVER"]);
  assert.equal((await service.list(TENANT, ANA, { actor: ANA })).items.length, 2);
  assert.equal((await service.list(TENANT, ANA, { entity: "contribution" })).items.length, 1);
  assert.equal((await service.list(TENANT, ANA, { action: "MONTH_CLOSED" })).items.length, 1);
  assert.equal((await service.list(TENANT, ANA, { q: "c1" })).items[0].entityId, "c1");
  assert.equal((await service.list(TENANT, ANA, { q: "req-7f3a" })).items.length, 1);
  assert.equal((await service.list(TENANT, ANA, { q: "a conferir" })).items.length, 1);
  assert.equal((await service.list(TENANT, ANA, { q: "100%" })).items.length, 0);

  const detail = await service.detail(TENANT, ANA, all.items[1].id);
  assert.deepEqual([detail.requestId, detail.reason, detail.before.amount, detail.after.amount],
    ["req-7f3a", "Valor corrigido conforme comprovante", "1500.00", "1650.00"]);
  const otherId = (await db.query("select id from audit_log where tenant_id = $1", [OTHER])).rows[0].id;
  await assert.rejects(service.detail(TENANT, ANA, otherId), (error) => error.getResponse().code === "AUDIT_ENTRY_NOT_FOUND");

  const filters = await service.filters(TENANT, ANA);
  assert.deepEqual(filters.actors.map((actor) => actor.name), ["Ana Martins", "Beatriz Santos"]);
  assert.deepEqual(filters.entities, ["contribution", "membership", "monthly_balance"]);
  assert.equal(filters.hasSystem, true);

  const csv = await service.exportCsv(TENANT, ANA, { entity: "contribution" });
  const lines = csv.replace(/^﻿/, "").trim().split("\r\n");
  assert.equal(lines.length, 2);
  assert.match(lines[0], /^data_hora;responsavel;acao/);
  assert.match(lines[1], /Ana Paula Martins/);
  assert.match(lines[1], /"\{""amount"":""1500.00""/);

  // Retrato: o cancelamento grava só a situação, mas o detalhe mostra o registro inteiro antes e depois
  await insert(TENANT, "2026-11-20T10:00:00Z", ANA, "CONTRIBUTION_CREATED", "contribution", "c2", null,
    { amount: "80.00", status: "ACTIVE", member: { name: "Carlos" }, type: { description: "Dízimo" } });
  await insert(TENANT, "2026-11-21T10:00:00Z", ANA, "CONTRIBUTION_UPDATED", "contribution", "c2",
    { amount: "80.00" }, { amount: "90.00", status: "ACTIVE", member: { name: "Carlos" }, type: { description: "Dízimo" } });
  await insert(TENANT, "2026-11-22T10:00:00Z", BEATRIZ, "CONTRIBUTION_VOIDED", "contribution", "c2", null,
    { status: "VOIDED", voidReason: "Lançada em duplicidade" });
  await insert(TENANT, "2026-11-23T10:00:00Z", ANA, "CONTRIBUTION_UPDATED", "contribution", "c2", null, { observation: "Depois" });
  const c2 = (await service.list(TENANT, ANA, { q: "c2" })).items;
  const voided = await service.detail(TENANT, ANA, c2.find((item) => item.action === "CONTRIBUTION_VOIDED").id);
  assert.deepEqual(voided.after, { status: "VOIDED", voidReason: "Lançada em duplicidade" });
  assert.equal(voided.snapshot.reconstructed, true);
  assert.deepEqual(voided.snapshot.before, { amount: "90.00", status: "ACTIVE", member: { name: "Carlos" }, type: { description: "Dízimo" } });
  assert.deepEqual(voided.snapshot.after, { ...voided.snapshot.before, status: "VOIDED", voidReason: "Lançada em duplicidade" });
  assert.deepEqual(voided.history.map((item) => item.action),
    ["CONTRIBUTION_UPDATED", "CONTRIBUTION_VOIDED", "CONTRIBUTION_UPDATED", "CONTRIBUTION_CREATED"]);
  const createdC2 = await service.detail(TENANT, ANA, c2.find((item) => item.action === "CONTRIBUTION_CREATED").id);
  assert.deepEqual([createdC2.snapshot.before, createdC2.snapshot.reconstructed, createdC2.snapshot.after.amount], [null, false, "80.00"]);
  // Fechamento mensal tem formatos diferentes por ação: o retrato não mistura operações
  const closing = await service.detail(TENANT, ANA, all.items[3].id);
  assert.deepEqual([closing.snapshot.before, closing.snapshot.after, closing.snapshot.reconstructed], [null, { accumulated: 100 }, false]);

  // Dados pessoais de membros: visíveis só com members:read-detail
  await insert(TENANT, "2026-11-24T10:00:00Z", ANA, "MEMBER_UPDATED", "member", "m1",
    { name: "Carlos Lima", phone: "11 99999-0000", status: "ACTIVE" },
    { name: "Carlos Lima", phone: "11 98888-0000", status: "ACTIVE", changedFields: ["phone"] });
  const memberEntry = (await service.list(TENANT, ANA, { entity: "member" })).items[0];
  assert.equal((await service.detail(TENANT, ANA, memberEntry.id)).snapshot.after.phone, "11 98888-0000");
  assert.equal((await service.detail(TENANT, ANA, memberEntry.id)).snapshot.after.changedFields, undefined);
  permissions = ROLE_PERMISSIONS.FISCAL;
  const restricted = await service.detail(TENANT, ANA, memberEntry.id);
  assert.deepEqual([restricted.snapshot.before.phone, restricted.after.phone, restricted.snapshot.after.name], ["[restrito]", "[restrito]", "Carlos Lima"]);
  assert.equal((await service.list(TENANT, ANA, { q: "98888" })).items.length, 0);
  assert.doesNotMatch(await service.exportCsv(TENANT, ANA, { entity: "member" }), /98888/);
  permissions = ROLE_PERMISSIONS.TENANT_ADMIN;
  assert.equal((await service.list(TENANT, ANA, { q: "98888" })).items.length, 1);
  await db.close();
});
