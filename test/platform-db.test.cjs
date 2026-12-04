// Console da plataforma no banco completo, pela API real, conectando como ibg_platform
// (SUPABASE_PLATFORM_DB_URL), como na produção prevista (§4.3): sem acesso às tabelas de negócio,
// só pelas funções v2_platform_*.
const test = require("node:test");
const { before, after } = test;
const assert = require("node:assert/strict");
const { startHarness } = require("./helpers/api-harness.cjs");

let h;
let platformAdmin;

before(async () => {
  h = await startHarness();
  platformAdmin = h.supabase.addUser({ email: "plataforma@example.test", displayName: "Equipe Plataforma" });
  await h.asOwner(async (db) => {
    await db.query(`insert into auth.users (id, email) values ($1, $2)`, [platformAdmin.id, platformAdmin.email]);
    await db.query(`insert into platform_admins (user_id, status) values ($1, 'ACTIVE')`, [platformAdmin.id]);
  });
}, { timeout: 180_000 });

after(async () => {
  await h?.close();
});

test("ADMIN global lista as igrejas e vê o pedido de cancelamento registrado pela igreja", async () => {
  const A = h.tenants.A;
  const requested = await h.request("POST", "/tenant/cancel-request", {
    as: A.users.TENANT_ADMIN, tenant: A, body: { reason: "Fusão com outra igreja" },
  });
  assert.ok([200, 201].includes(requested.status), JSON.stringify(requested.data));

  const list = await h.request("GET", "/platform/tenants", { as: platformAdmin });
  assert.equal(list.status, 200, JSON.stringify(list.data));
  const items = list.data.data ?? list.data.items ?? list.data;
  const byId = Object.fromEntries(items.map((item) => [item.id, item]));
  assert.ok(byId[A.id]?.cancelRequest, "igreja A com pedido");
  assert.equal(byId[h.tenants.B.id]?.cancelRequest ?? null, null);

  const detail = await h.request("GET", `/platform/tenants/${A.id}`, { as: platformAdmin });
  assert.equal(detail.status, 200, JSON.stringify(detail.data));
});

test("ADMIN global promove uma conta existente, achada pelo e-mail sem ler auth.users diretamente", async () => {
  const treasurer = h.tenants.B.users.TREASURER;
  const invited = await h.request("POST", "/platform/admins", {
    as: platformAdmin, body: { name: "Tesoureiro B", email: treasurer.email },
  });
  assert.ok([200, 201].includes(invited.status), JSON.stringify(invited.data));
  const admins = await h.request("GET", "/platform/admins", { as: platformAdmin });
  assert.equal(admins.status, 200);
  const list = admins.data.data ?? admins.data.items ?? admins.data;
  assert.ok(list.some((item) => (item.userId ?? item.id) === treasurer.id));
});

test("quem não é ADMIN global recebe 403 no console, mesmo sendo administrador de igreja", async () => {
  const response = await h.request("GET", "/platform/tenants", { as: h.tenants.A.users.TENANT_ADMIN });
  assert.equal(response.status, 403);
});

test("o role ibg_platform não lê tabelas de negócio nem auth.users", async () => {
  await h.asOwner(async (db) => {
    await db.exec("set role ibg_platform");
    try {
      for (const table of ["contributions", "members", "tenant_role_access", "auth.users"]) {
        await assert.rejects(db.query(`select 1 from ${table} limit 1`), /permission denied/, table);
      }
    } finally {
      await db.exec("reset role");
    }
  });
});
