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
const sharp = require("sharp");
const { AvatarService } = require("../dist/modules/profile/avatar.service");
const { ProfileController } = require("../dist/modules/profile/profile.controller");
const { REQUIRED_PERMISSIONS_KEY } = require("../dist/common/authorization/require-permissions.decorator");

const TENANT = "00000000-0000-4000-8000-000000000001";
const ANA = "00000000-0000-4000-8000-0000000000a1";
const ctx = { tenantId: TENANT, userId: ANA };

async function setup() {
  const { PGlite } = require("@electric-sql/pglite");
  const db = new PGlite();
  await db.exec(`
    create table user_profiles (user_id uuid primary key, display_name text, avatar_key text, avatar_updated_at timestamptz);
    create table audit_log (action text, entity text, entity_id text, "after" jsonb);
  `);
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
    withTenantTx: async (_context, callback) => db.transaction((tx) => callback({ getExecutor: () => executor(tx) })),
  };
  const audit = { record: async (trx, record) => {
    await trx.getExecutor().executeQuery({ sql: `insert into audit_log values ($1,$2,$3,$4)`, parameters: [
      record.action, record.entity, record.entityId, JSON.stringify(record.after ?? null)] });
  } };
  const objects = new Map();
  const storage = {
    failUpload: false,
    async upload(key, body, options) {
      if (this.failUpload) return { error: { message: "falhou" } };
      objects.set(key, { body, contentType: options.contentType });
      return { error: null };
    },
    async download(key) {
      const object = objects.get(key);
      return object ? { data: new Blob([object.body]), error: null } : { data: null, error: { message: "ausente" } };
    },
    async remove(keys) { keys.forEach((key) => objects.delete(key)); return { error: null }; },
  };
  return { db, objects, storage, service: new AvatarService(transactions, audit, storage) };
}

async function photo(width = 800, height = 600, format = "jpeg") {
  return sharp({ create: { width, height, channels: 3, background: { r: 90, g: 70, b: 200 } } })
    .withMetadata({ exif: { IFD0: { Copyright: "secreto" } } })
    .toFormat(format).toBuffer();
}

test("rotas de foto sem permissão específica", () => {
  for (const method of ["getAvatar", "uploadAvatar", "removeAvatar"]) {
    assert.equal(Reflect.getMetadata(REQUIRED_PERMISSIONS_KEY, ProfileController.prototype[method]), undefined);
  }
});

test("envia foto: normaliza para 256x256 WebP sem metadados, substitui a anterior e audita", async () => {
  const { db, objects, service } = await setup();
  await assert.rejects(service.get(ctx), (error) => error.getResponse().code === "AVATAR_NOT_FOUND");

  const first = await photo();
  const result = await service.upload(ctx, { buffer: first, size: first.length, mimetype: "image/jpeg" });
  assert.ok(result.avatarUpdatedAt);
  assert.equal(objects.size, 1);

  const saved = await service.get(ctx);
  assert.equal(saved.contentType, "image/webp");
  const meta = await sharp(saved.data).metadata();
  assert.deepEqual([meta.format, meta.width, meta.height, meta.exif], ["webp", 256, 256, undefined]);

  const firstKey = [...objects.keys()][0];
  const second = await photo(300, 900, "png");
  await service.upload(ctx, { buffer: second, size: second.length, mimetype: "image/png" });
  assert.equal(objects.size, 1, "a foto anterior sai do bucket");
  assert.notEqual([...objects.keys()][0], firstKey);
  assert.ok([...objects.keys()][0].startsWith(`${ANA}/`));

  const log = (await db.query(`select action, entity, entity_id, "after" from audit_log`)).rows;
  assert.deepEqual(log.map((row) => [row.action, row.entity, row.entity_id, row.after.replaced]), [
    ["PROFILE_AVATAR_UPDATED", "user_profile", ANA, false],
    ["PROFILE_AVATAR_UPDATED", "user_profile", ANA, true],
  ]);
});

test("rejeita arquivo que não é imagem e não deixa objeto órfão quando o storage falha", async () => {
  const { db, objects, storage, service } = await setup();
  const fake = Buffer.from("isto não é uma imagem");
  await assert.rejects(service.upload(ctx, { buffer: fake, size: fake.length, mimetype: "image/png" }),
    (error) => error.getResponse().code === "VALIDATION_ERROR");
  await assert.rejects(service.upload(ctx, undefined), (error) => error.getResponse().code === "VALIDATION_ERROR");
  const truncated = Buffer.from([0xff, 0xd8, 0xff, 0x00, 0x01]);
  await assert.rejects(service.upload(ctx, { buffer: truncated, size: truncated.length, mimetype: "image/jpeg" }),
    (error) => error.getResponse().code === "VALIDATION_ERROR");

  storage.failUpload = true;
  const image = await photo();
  await assert.rejects(service.upload(ctx, { buffer: image, size: image.length, mimetype: "image/jpeg" }),
    (error) => error.getResponse().code === "AVATAR_STORAGE_ERROR");
  assert.equal(objects.size, 0);
  assert.equal((await db.query(`select count(*)::int as n from user_profiles`)).rows[0].n, 0);
});

test("remove a foto, preservando o nome de exibição", async () => {
  const { db, objects, service } = await setup();
  await db.query(`insert into user_profiles (user_id, display_name) values ($1, 'Ana')`, [ANA]);
  assert.deepEqual(await service.remove(ctx), { removed: false });

  const image = await photo();
  await service.upload(ctx, { buffer: image, size: image.length, mimetype: "image/jpeg" });
  assert.deepEqual(await service.remove(ctx), { removed: true });
  assert.equal(objects.size, 0);
  const row = (await db.query(`select display_name, avatar_key, avatar_updated_at from user_profiles`)).rows[0];
  assert.deepEqual(row, { display_name: "Ana", avatar_key: null, avatar_updated_at: null });
  const actions = (await db.query(`select action from audit_log`)).rows.map((r) => r.action);
  assert.deepEqual(actions, ["PROFILE_AVATAR_UPDATED", "PROFILE_AVATAR_REMOVED"]);
});
