// Servidor dos testes de ponta a ponta (frontend/e2e): API real + banco descartável em memória
// (todas as migrations) + Supabase falso (login por senha, JWT e Storage), em portas fixas.
// Uso: npm run build && node test/e2e-server.cjs   (o Playwright sobe isto sozinho)
process.env.API_PORT ??= "3999";
process.env.FAKE_SUPABASE_PORT ??= "54399";
process.env.E2E_FRONT_ORIGIN ??= "http://127.0.0.1:4300,http://localhost:4300";

const fs = require("node:fs");
const path = require("node:path");
const { startHarness } = require("./helpers/api-harness.cjs");
const { seedTenant } = require("./helpers/seed.cjs");

(async () => {
  const h = await startHarness();
  const seedA = await seedTenant(h, h.tenants.A);
  const seedB = await seedTenant(h, h.tenants.B);

  // A igreja A volta à matriz padrão (o seed ajusta o acesso do Secretário para os testes de isolamento);
  // a igreja B mantém o ajuste (Secretário vê contribuições), usado no teste de acesso por igreja.
  await h.asOwner((db) => db.query(`delete from tenant_role_access where tenant_id = $1`, [h.tenants.A.id]));

  // Usuário com duas igrejas (seletor de igreja)
  const multi = h.supabase.addUser({ email: "duas.igrejas@example.test", displayName: "Duas Igrejas" });
  await h.asOwner(async (db) => {
    await db.query(`insert into auth.users (id, email) values ($1, $2)`, [multi.id, multi.email]);
    await db.query(`insert into user_profiles (user_id, display_name) values ($1, $2) on conflict do nothing`, [multi.id, multi.displayName]);
    for (const tenant of [h.tenants.A, h.tenants.B]) {
      const membership = await db.query(
        `insert into tenant_memberships (tenant_id, user_id, status) values ($1, $2, 'ACTIVE') returning id`,
        [tenant.id, multi.id],
      );
      await db.query(`insert into membership_roles (tenant_id, membership_id, role) values ($1, $2, 'FISCAL')`, [tenant.id, membership.rows[0].id]);
    }
  });

  // Conta de tesoureiro ainda sem autenticador: o perfil altera dados, então o primeiro acesso passa pela configuração do MFA (CT-E2E-001)
  const newMfa = h.supabase.addUser({ email: "sem.mfa@example.test", displayName: "Sem MFA", aal: "aal1" });
  await h.asOwner(async (db) => {
    await db.query(`insert into auth.users (id, email) values ($1, $2)`, [newMfa.id, newMfa.email]);
    await db.query(`insert into user_profiles (user_id, display_name) values ($1, $2) on conflict do nothing`, [newMfa.id, newMfa.displayName]);
    const membership = await db.query(
      `insert into tenant_memberships (tenant_id, user_id, status) values ($1, $2, 'ACTIVE') returning id`,
      [h.tenants.A.id, newMfa.id],
    );
    await db.query(`insert into membership_roles (tenant_id, membership_id, role) values ($1, $2, 'TREASURER')`, [h.tenants.A.id, membership.rows[0].id]);
  });

  // Fiscal sem autenticador: só consulta, entra sem MFA (RN-2.3)
  const readOnly = h.supabase.addUser({ email: "so.consulta@example.test", displayName: "Fiscal Consulta", aal: "aal1" });
  await h.asOwner(async (db) => {
    await db.query(`insert into auth.users (id, email) values ($1, $2)`, [readOnly.id, readOnly.email]);
    await db.query(`insert into user_profiles (user_id, display_name) values ($1, $2) on conflict do nothing`, [readOnly.id, readOnly.displayName]);
    const membership = await db.query(
      `insert into tenant_memberships (tenant_id, user_id, status) values ($1, $2, 'ACTIVE') returning id`,
      [h.tenants.A.id, readOnly.id],
    );
    await db.query(`insert into membership_roles (tenant_id, membership_id, role) values ($1, $2, 'FISCAL')`, [h.tenants.A.id, membership.rows[0].id]);
  });

  // Administrador da plataforma (grade de igrejas com o pedido de cancelamento)
  const platformAdmin = h.supabase.addUser({ email: "plataforma@example.test", displayName: "Equipe Plataforma" });
  await h.asOwner(async (db) => {
    await db.query(`insert into auth.users (id, email) values ($1, $2)`, [platformAdmin.id, platformAdmin.email]);
    await db.query(`insert into user_profiles (user_id, display_name) values ($1, $2) on conflict do nothing`, [platformAdmin.id, platformAdmin.displayName]);
    await db.query(`insert into platform_admins (user_id, status) values ($1, 'ACTIVE')`, [platformAdmin.id]);
  });

  const fixture = {
    platformAdmin: platformAdmin.email,
    apiUrl: h.api.url,
    supabaseUrl: h.supabase.url,
    password: "Senha123",
    tenants: Object.fromEntries(Object.entries(h.tenants).map(([key, tenant]) => [key, {
      id: tenant.id,
      slug: `igreja-${key.toLowerCase()}`,
      name: `Igreja ${key}`,
      users: Object.fromEntries(Object.entries(tenant.users).map(([role, user]) => [role, user.email])),
    }])),
    multiChurchUser: multi.email,
    mfaSetupUser: newMfa.email,
    readOnlyUser: readOnly.email,
    totpCode: "123456",
    seed: { A: seedA, B: seedB },
  };
  const target = path.join(__dirname, "..", "..", "frontend", "e2e", ".fixture.json");
  fs.writeFileSync(target, JSON.stringify(fixture, null, 2));
  console.log(`E2E pronto: API ${h.api.url}, Supabase falso ${h.supabase.url}`);

  const stop = async () => {
    await h.close().catch(() => undefined);
    process.exit(0);
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
