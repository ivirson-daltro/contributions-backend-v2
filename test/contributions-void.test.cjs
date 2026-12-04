// Anular contribuição no banco completo (todas as migrations, RLS ativa), pela API real.
// Cobre a restrição contributions_void_ck: status VOIDED exige voided_at preenchido.
const test = require("node:test");
const { before, after } = test;
const assert = require("node:assert/strict");
const { startHarness } = require("./helpers/api-harness.cjs");
const { seedTenant } = require("./helpers/seed.cjs");

let h;
let seed;

before(async () => {
  h = await startHarness();
  seed = await seedTenant(h, h.tenants.A);
}, { timeout: 180_000 });

after(async () => {
  await h?.close();
});

test("anular contribuição grava motivo, data e autor, e não deixa anular de novo", async () => {
  const treasurer = h.tenants.A.users.TREASURER;
  const tenant = h.tenants.A;
  const path = `/contributions/${seed.contributionId}`;

  const withoutReason = await h.request("DELETE", path, { as: treasurer, tenant, body: { version: seed.contributionVersion } });
  assert.equal(withoutReason.status, 400);

  const voided = await h.request("DELETE", path, {
    as: treasurer, tenant, body: { voidReason: "Lançada em duplicidade", version: seed.contributionVersion },
  });
  assert.equal(voided.status, 200, JSON.stringify(voided.data));
  assert.equal(voided.data.status, "VOIDED");

  const row = await h.asOwner(async (db) => (await db.query(
    `select status, voided_at, voided_by, void_reason from contributions where id = $1`, [seed.contributionId],
  )).rows[0]);
  assert.equal(row.status, "VOIDED");
  assert.ok(row.voided_at);
  assert.equal(row.voided_by, treasurer.id);
  assert.equal(row.void_reason, "Lançada em duplicidade");

  const again = await h.request("DELETE", path, {
    as: treasurer, tenant, body: { voidReason: "De novo", version: seed.contributionVersion + 1 },
  });
  assert.equal(again.status, 409);
  assert.equal(again.data.code, "ALREADY_VOIDED");

  const audit = await h.request("GET", "/audit?limit=5", { as: h.tenants.A.users.TENANT_ADMIN, tenant });
  assert.equal(audit.status, 200);
  const items = audit.data.data ?? audit.data.items ?? audit.data;
  assert.ok(items.some((item) => item.action === "CONTRIBUTION_VOIDED"));
});
