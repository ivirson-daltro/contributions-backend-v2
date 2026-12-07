// MFA para os perfis que fazem escrita (RN-2.3), pela API real com todas as migrations.
// Quem tem alguma permissão de escrita na igreja precisa de sessão aal2; quem só consulta entra com aal1.
// A regra segue o acesso dos perfis da igreja: liberar "ver e alterar" passa a exigir MFA.
const test = require("node:test");
const { before, after } = test;
const assert = require("node:assert/strict");
const { startHarness } = require("./helpers/api-harness.cjs");

let h;

before(async () => {
  h = await startHarness();
}, { timeout: 180_000 });

after(async () => {
  await h?.close();
});

test("perfis com escrita exigem aal2; o fiscal (só consulta) entra com aal1", async () => {
  const tenant = h.tenants.A;
  for (const role of ["TENANT_ADMIN", "TREASURER", "SECRETARY", "PRESIDENT", "RELIGIOUS_EDUCATION", "EBD_SUPERINTENDENT", "EBD_TEACHER"]) {
    const response = await h.request("GET", "/me", { as: tenant.users[role], tenant, aal: "aal1" });
    assert.equal(response.status, 200, `${role}: /me fica liberado para levar a pessoa à tela de MFA`);
    assert.deepEqual(response.data.mfa, { required: true, satisfied: false }, role);

    const blocked = await h.request("GET", "/dashboard/summary", { as: tenant.users[role], tenant, aal: "aal1" });
    assert.equal(blocked.status, 403, role);
    assert.equal(blocked.data.code, "MFA_REQUIRED", role);
  }

  const fiscal = tenant.users.FISCAL;
  const me = await h.request("GET", "/me", { as: fiscal, tenant, aal: "aal1" });
  assert.deepEqual(me.data.mfa, { required: false, satisfied: false });
  const members = await h.request("GET", "/members", { as: fiscal, tenant, aal: "aal1" });
  assert.equal(members.status, 200, JSON.stringify(members.data));

  // sem igreja escolhida, a lista de igrejas mostra a exigência de cada uma
  const list = await h.request("GET", "/me", { as: fiscal, aal: "aal1" });
  assert.equal(list.status, 200);
  assert.deepEqual(list.data.memberships.find((item) => item.tenantId === tenant.id).mfa, { required: false, satisfied: false });
});

test("liberar escrita para o fiscal passa a exigir MFA dele; voltar ao padrão libera de novo", async () => {
  const tenant = h.tenants.B;
  const admin = tenant.users.TENANT_ADMIN;
  const fiscal = tenant.users.FISCAL;

  const opened = await h.request("PUT", "/tenant/role-access", {
    as: admin, tenant, body: { access: { FISCAL: { contributions: "WRITE" } } },
  });
  assert.equal(opened.status, 200, JSON.stringify(opened.data));
  const blocked = await h.request("GET", "/members", { as: fiscal, tenant, aal: "aal1" });
  assert.equal(blocked.status, 403);
  assert.equal(blocked.data.code, "MFA_REQUIRED");
  const withMfa = await h.request("GET", "/members", { as: fiscal, tenant });
  assert.equal(withMfa.status, 200);

  const team = await h.request("GET", "/team", { as: admin, tenant });
  assert.equal(team.status, 200, JSON.stringify(team.data));
  assert.ok(team.data.requireMfaRoles.includes("FISCAL"));

  const reset = await h.request("PUT", "/tenant/role-access", { as: admin, tenant, body: { access: {} } });
  assert.equal(reset.status, 200, JSON.stringify(reset.data));
  const free = await h.request("GET", "/members", { as: fiscal, tenant, aal: "aal1" });
  assert.equal(free.status, 200);
});

test("a configuração da igreja não aceita mais a lista de perfis com MFA", async () => {
  const tenant = h.tenants.A;
  const response = await h.request("PUT", "/tenant/settings", {
    as: tenant.users.TENANT_ADMIN, tenant, body: { requireMfaRoles: ["TENANT_ADMIN"] },
  });
  assert.equal(response.status, 400);
  const preferences = await h.request("GET", "/tenant/settings", { as: tenant.users.TENANT_ADMIN, tenant });
  assert.equal(preferences.status, 200);
  assert.equal("requireMfaRoles" in preferences.data, false);
});
