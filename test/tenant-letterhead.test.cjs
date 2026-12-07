// Cabeçalho dos documentos da igreja (RN-1.8): endereço (em partes), pastor, telefone e e-mail editados em
// Configurações › Dados da igreja e impressos abaixo do logo nos três relatórios em PDF.
// Roda pela API real sobre as migrations (inclui o GRANT de coluna para ibg_api).
const test = require("node:test");
const { before, after } = test;
const assert = require("node:assert/strict");
const zlib = require("node:zlib");
const fs = require("node:fs");
const path = require("node:path");
const { startHarness } = require("./helpers/api-harness.cjs");
const { fullDb } = require("./helpers/full-db.cjs");

function pdfText(pdf) {
  const raw = pdf.toString("latin1");
  const texts = [];
  for (const match of raw.matchAll(/stream\r?\n/g)) {
    const end = raw.indexOf("endstream", match.index);
    try {
      const stream = zlib.inflateSync(pdf.subarray(match.index + match[0].length, end)).toString("latin1");
      for (const entry of stream.matchAll(/\[([^\]]*)\]\s*TJ/g)) {
        texts.push([...entry[1].matchAll(/<([0-9a-f]+)>/gi)].map((part) => Buffer.from(part[1], "hex").toString("latin1")).join(""));
      }
    } catch (error) {
      if (error.code !== "Z_DATA_ERROR") throw error;
    }
  }
  return texts.join("");
}

test("banco com a primeira versão do cabeçalho: a 20261207130000 separa o endereço e limpa o telefone", { timeout: 180_000 }, async () => {
  const MIGRATION = "20261207130000_tenant_letterhead_parts.sql";
  const db = await fullDb({ before: MIGRATION });
  const ids = ["00000000-0000-4000-8000-0000000000b1", "00000000-0000-4000-8000-0000000000b2", "00000000-0000-4000-8000-0000000000b3"];
  await db.query(
    `insert into tenants (id, slug, name, status, timezone, address, pastor_name, phone, email) values
       ($1, 'igreja-x', 'Igreja X', 'ACTIVE', 'America/Sao_Paulo', 'Rua A, 1, Centro', 'Pr. Fulano', '(71) 98121-5544', 'a@b.test'),
       ($2, 'igreja-y', 'Igreja Y', 'ACTIVE', 'America/Sao_Paulo', null, null, 'ramal 12', null),
       ($3, 'igreja-z', 'Igreja Z', 'ACTIVE', 'America/Sao_Paulo', null, null, null, null)`,
    ids,
  );
  await db.exec(fs.readFileSync(path.join(__dirname, "../supabase/migrations", MIGRATION), "utf8"));
  const rows = (await db.query(
    `select slug, address_street, address_zip_code, pastor_name, phone, email from tenants where id = any($1::uuid[]) order by slug`, [ids],
  )).rows;
  assert.deepEqual(rows, [
    { slug: "igreja-x", address_street: "Rua A, 1, Centro", address_zip_code: null, pastor_name: "Pr. Fulano", phone: "71981215544", email: "a@b.test" },
    { slug: "igreja-y", address_street: null, address_zip_code: null, pastor_name: null, phone: null, email: null },
    { slug: "igreja-z", address_street: null, address_zip_code: null, pastor_name: null, phone: null, email: null },
  ]);
  const columns = (await db.query(`select column_name from information_schema.columns where table_name = 'tenants' and column_name = 'address'`)).rows;
  assert.equal(columns.length, 0, "coluna de texto livre removida");
  await assert.rejects(db.query(`update tenants set phone = '(71) 3333-4444' where id = $1`, [ids[2]]));
  await assert.rejects(db.query(`update tenants set address_zip_code = '4281128' where id = $1`, [ids[2]]));
  await assert.rejects(db.query(`update tenants set address_state = 'XX' where id = $1`, [ids[2]]));
  await db.close();
});

let h;

before(async () => {
  h = await startHarness();
}, { timeout: 180_000 });

after(async () => {
  await h?.close();
});

// como a tela envia: CEP e telefone com máscara, número em branco
const letterhead = {
  document: "34326413000182",
  zipCode: "42811-280", street: "Rua Marechal Floriano", number: "", complement: "",
  neighborhood: "Parafuso", city: "Camaçari", state: "ba",
  pastorName: "Márcio Chagas da Silva",
  phone: "(71) 9 8121-5544",
  email: "igreja@example.test",
};
// como a API devolve: só números, vazio como null, UF em maiúsculas
const stored = {
  zipCode: "42811280", street: "Rua Marechal Floriano", number: null, complement: null,
  neighborhood: "Parafuso", city: "Camaçari", state: "BA",
  pastorName: "Márcio Chagas da Silva", phone: "71981215544", email: "igreja@example.test",
};
const pick = (data) => Object.fromEntries(Object.keys(stored).map((key) => [key, data[key]]));

test("admin grava o cabeçalho; vazio limpa; e-mail inválido é recusado; outra igreja não muda", async () => {
  const tenant = h.tenants.A;
  const admin = tenant.users.TENANT_ADMIN;

  const saved = await h.request("PUT", "/tenant", { as: admin, tenant, body: letterhead });
  assert.equal(saved.status, 200, JSON.stringify(saved.data));
  assert.deepEqual(pick(saved.data), stored);
  assert.equal(saved.data.document, "34326413000182");
  const read = await h.request("GET", "/tenant", { as: admin, tenant });
  assert.equal(read.data.pastorName, letterhead.pastorName);
  assert.equal(read.data.name, saved.data.name, "nome preservado");

  // campo omitido fica como está; texto vazio limpa
  const cleared = await h.request("PUT", "/tenant", { as: admin, tenant, body: { phone: "  " } });
  assert.equal(cleared.status, 200);
  assert.equal(cleared.data.phone, null);
  assert.equal(cleared.data.street, stored.street);

  const invalid = await h.request("PUT", "/tenant", { as: admin, tenant, body: { email: "sem-arroba" } });
  assert.equal(invalid.status, 400);
  for (const body of [{ street: "x".repeat(201) }, { zipCode: "4281128" }, { phone: "981215544" }, { state: "XX" }]) {
    const refused = await h.request("PUT", "/tenant", { as: admin, tenant, body });
    assert.equal(refused.status, 400, JSON.stringify(body));
  }

  // só quem escreve nas configurações altera
  const treasurer = await h.request("PUT", "/tenant", { as: tenant.users.TREASURER, tenant, body: { phone: "1" } });
  assert.equal(treasurer.status, 403);

  const other = await h.request("GET", "/tenant", { as: h.tenants.B.users.TENANT_ADMIN, tenant: h.tenants.B });
  assert.equal(other.data.street, null);
  assert.equal(other.data.pastorName, null);

  await h.request("PUT", "/tenant", { as: admin, tenant, body: letterhead });
});

test("os três relatórios em PDF trazem endereço e contatos da igreja", async () => {
  const tenant = h.tenants.A;
  const admin = tenant.users.TENANT_ADMIN;
  await h.request("PUT", "/tenant", { as: admin, tenant, body: letterhead });
  const year = new Date().getUTCFullYear();
  const paths = [
    `/contributions/report?from=${year}-01-01&to=${year}-12-31`,
    `/expenses/monthly-report?year=${year}&month=1`,
    `/members/contributors/year/report?year=${year}`,
  ];
  for (const path of paths) {
    const result = await h.request("GET", path, { as: admin, tenant, raw: true });
    assert.equal(result.status, 200, path);
    const text = pdfText(Buffer.from(await result.response.arrayBuffer()));
    for (const part of [
      "CNPJ: 34.326.413/0001-82", "Rua Marechal Floriano, S/N, Parafuso, Camaçari", "BA, CEP: 42811-280",
      "PASTOR:", "Márcio Chagas da Silva", "TEL:", "(71) 9 8121-5544", "EMAIL:", "igreja@example.test",
    ]) {
      assert.ok(text.includes(part), `${path}: ${part}`);
    }
  }
});
