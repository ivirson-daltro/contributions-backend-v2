// RN-24.5: a EBD altera o cadastro de membro apenas de quem é aluno (banco completo, API real, RLS ativa).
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

const body = { name: "Maria A", birthDate: "1990-05-10", gender: null, phone: "71999998888", email: "maria.a@example.test" };

test("superintendente altera o cadastro de membro de um aluno", async () => {
  const A = h.tenants.A;
  const response = await h.request("PUT", `/ebd/students/${seed.studentId}/member`, { as: A.users.EBD_SUPERINTENDENT, tenant: A, body });
  assert.equal(response.status, 200, JSON.stringify(response.data));
  const row = await h.asOwner(async (db) => (await db.query(`select phone, email from members where id = $1`, [seed.memberId])).rows[0]);
  assert.equal(row.email, "maria.a@example.test");
});

test("superintendente não altera membro que não é aluno: o cadastro geral de membros é negado", async () => {
  const A = h.tenants.A;
  const read = await h.request("GET", `/members/${seed.guardianMemberId}`, { as: A.users.EBD_SUPERINTENDENT, tenant: A });
  assert.equal(read.status, 403);
  const write = await h.request("PUT", `/members/${seed.guardianMemberId}`, {
    as: A.users.EBD_SUPERINTENDENT, tenant: A, body: { name: "Jose A", version: 1 },
  });
  assert.ok([400, 403].includes(write.status), String(write.status));
  // A rota da EBD é pelo aluno: um id de membro que não é aluno não é encontrado
  const viaEbd = await h.request("PUT", `/ebd/students/${seed.guardianMemberId}/member`, { as: A.users.EBD_SUPERINTENDENT, tenant: A, body });
  assert.equal(viaEbd.status, 404);
});

test("professor não altera cadastro de membro, nem de aluno", async () => {
  const A = h.tenants.A;
  const response = await h.request("PUT", `/ebd/students/${seed.studentId}/member`, { as: A.users.EBD_TEACHER, tenant: A, body });
  assert.equal(response.status, 403);
});
