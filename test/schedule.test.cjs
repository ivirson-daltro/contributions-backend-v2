// Escala do mês (F25) pela API real sobre as migrations: cultos regulares (parâmetro), ministérios,
// gravação do mês inteiro com versão, validações, permissões por perfil e o calendário em PDF.
const test = require("node:test");
const { before, after } = test;
const assert = require("node:assert/strict");
const zlib = require("node:zlib");
const { startHarness } = require("./helpers/api-harness.cjs");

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

let h;
let tenant;
let admin;
const PATH = "/schedule/2026/12";

before(async () => {
  h = await startHarness();
  tenant = h.tenants.A;
  admin = tenant.users.TENANT_ADMIN;
}, { timeout: 180_000 });

after(async () => {
  await h?.close();
});

const call = (method, path, as, body) => h.request(method, path, { as, tenant, body });

// Quarta: 02, 09, 16, 23, 30 · Domingo: 06, 13, 20, 27 (dezembro/2026)
const REGULAR = [
  { name: "Quarta manhã", weekday: 3, startsAt: "09:00", active: true },
  { name: "Quarta noite", weekday: 3, startsAt: "19:30", active: true },
  { name: "Domingo manhã", weekday: 0, startsAt: "09:00", active: true },
  { name: "Domingo noite", weekday: 0, startsAt: "18:00", active: true },
];

test("cultos regulares: só quem altera as configurações; dia e horário não se repetem", async () => {
  const duplicate = await call("PUT", "/settings/regular-services", admin, { services: [REGULAR[0], { ...REGULAR[0], name: "Outro" }] });
  assert.equal(duplicate.status, 422);
  assert.equal(duplicate.data.code, "DUPLICATE_SLOT");
  assert.equal((await call("PUT", "/settings/regular-services", tenant.users.SECRETARY, { services: REGULAR })).status, 403);
  assert.equal((await call("PUT", "/settings/regular-services", admin, { services: [{ ...REGULAR[0], startsAt: "25:00" }] })).status, 400);

  const saved = await call("PUT", "/settings/regular-services", admin, { services: REGULAR });
  assert.equal(saved.status, 200, JSON.stringify(saved.data));
  assert.deepEqual(saved.data.map((item) => [item.name, item.weekday, item.startsAt, item.sortOrder]), [
    ["Quarta manhã", 3, "09:00", 0], ["Quarta noite", 3, "19:30", 1], ["Domingo manhã", 0, "09:00", 2], ["Domingo noite", 0, "18:00", 3],
  ]);
  // trocar o horário de dois cultos na mesma gravação
  const swapped = await call("PUT", "/settings/regular-services", admin, {
    services: saved.data.map((item, index) => ({
      id: item.id, name: item.name, weekday: item.weekday, active: true,
      startsAt: index === 0 ? "19:30" : index === 1 ? "09:00" : item.startsAt,
    })),
  });
  assert.equal(swapped.status, 200, JSON.stringify(swapped.data));
  const restored = await call("PUT", "/settings/regular-services", admin, {
    services: saved.data.map(({ id, name, weekday, startsAt }) => ({ id, name, weekday, startsAt, active: true })),
  });
  assert.equal(restored.status, 200);
});

test("escala do mês: datas geradas pelos cultos regulares, gravação com ministério e versão", async () => {
  const writer = tenant.users.RELIGIOUS_EDUCATION; // perfil Educação religiosa: altera a escala por padrão
  const ministry = await call("POST", "/settings/catalogs/ministries", admin, { description: "Ministério de oração" });
  assert.equal(ministry.status, 201, JSON.stringify(ministry.data));
  const inactive = await call("POST", "/settings/catalogs/ministries", admin, { description: "Antigo", active: false });

  const empty = await call("GET", PATH, writer);
  assert.equal(empty.status, 200);
  assert.equal(empty.data.version, 0);
  assert.equal(empty.data.services.length, 18, "5 quartas e 4 domingos, dois cultos cada");
  assert.deepEqual(empty.data.services.slice(0, 2).map((item) => [item.date, item.name, item.startsAt]),
    [["2026-12-02", "Quarta manhã", "09:00"], ["2026-12-02", "Quarta noite", "19:30"]]);
  assert.ok(empty.data.ministries.some((item) => item.id === ministry.data.id));
  assert.ok(!empty.data.ministries.some((item) => item.id === inactive.data.id), "inativo não aparece para novas programações");

  const byName = (name, date) => empty.data.services.find((item) => item.name === name && item.date === date).regularServiceId;
  const body = {
    version: 0,
    notes: "ENCONTRO DAS ORGANIZAÇÕES: Sexta-Feira (SMHB, ER's, MCM, MR's, AM)",
    services: [
      { date: "2026-12-02", regularServiceId: byName("Quarta manhã", "2026-12-02"), leader: "Dcª. Zilma Maria" },
      { date: "2026-12-02", regularServiceId: byName("Quarta noite", "2026-12-02"), leader: "Ir. Italo Eider", speaker: "Pr. Márcio Chagas" },
      { date: "2026-12-06", regularServiceId: byName("Domingo manhã", "2026-12-06"), tag: "EBD", leader: "Dc. Ileles Antônio", speaker: "Ir. Eric Abreu" },
      { date: "2026-12-09", regularServiceId: byName("Quarta manhã", "2026-12-09"), leader: "  ", speaker: "" },
    ],
    events: [
      { date: "2026-12-06", title: "Caminhada de oração", ministryId: ministry.data.id },
      { date: "2026-12-31", startsAt: "22:00", title: "Culto da Virada", ministryId: ministry.data.id },
      { date: "2026-12-20", title: "Ceia do SENHOR", ministryId: null },
    ],
    reminders: [
      { title: "Reunião de planejamento de 2027", ministryId: ministry.data.id },
      { title: "Trazer alimentos para a cesta básica" },
    ],
  };
  const saved = await call("PUT", PATH, writer, body);
  assert.equal(saved.status, 200, JSON.stringify(saved.data));
  assert.equal(saved.data.version, 1);
  assert.equal(saved.data.services.length, 18, "os vazios continuam aparecendo");
  const sunday = saved.data.services.find((item) => item.date === "2026-12-06" && item.name === "Domingo manhã");
  assert.deepEqual([sunday.tag, sunday.leader, sunday.speaker], ["EBD", "Dc. Ileles Antônio", "Ir. Eric Abreu"]);
  assert.deepEqual(saved.data.events.map((item) => [item.date, item.startsAt, item.title, item.ministry]), [
    ["2026-12-06", null, "Caminhada de oração", "Ministério de oração"],
    ["2026-12-20", null, "Ceia do SENHOR", null],
    ["2026-12-31", "22:00", "Culto da Virada", "Ministério de oração"],
  ]);
  // lembretes: sem data, na ordem da lista, responsável opcional
  assert.deepEqual(saved.data.reminders.map((item) => [item.title, item.ministry]), [
    ["Reunião de planejamento de 2027", "Ministério de oração"], ["Trazer alimentos para a cesta básica", null],
  ]);
  assert.ok(saved.data.suggestions.includes("Pr. Márcio Chagas"));
  // só os cultos com algo escalado são gravados (o 09/12 em branco não)
  const rows = await h.asOwner((db) => db.query(`select count(*)::int as n from schedule_entries where tenant_id = $1 and kind = 'SERVICE'`, [tenant.id]));
  assert.equal(rows.rows[0].n, 3);

  // versão desatualizada
  const stale = await call("PUT", PATH, writer, body);
  assert.equal(stale.status, 409);
  assert.equal(stale.data.code, "STALE_VERSION");
  const next = { ...body, version: 1 };
  const invalid = [
    [{ ...next, events: [{ date: "2027-01-01", title: "Fora", ministryId: ministry.data.id }] }, 422, "OUT_OF_MONTH"],
    [{ ...next, services: [{ date: "2026-12-03", regularServiceId: byName("Quarta manhã", "2026-12-02"), leader: "X" }] }, 422, "INVALID_REFERENCE"],
    [{ ...next, events: [{ date: "2026-12-10", title: "  " }] }, 400, undefined],
    [{ ...next, reminders: [{ title: "Com data", date: "2026-12-10" }] }, 400, undefined],
    [{ ...next, events: [{ date: "2026-12-10", title: "Com dirigente", leader: "X" }] }, 400, undefined],
    [{ ...next, reminders: [{ title: "Inativo", ministryId: inactive.data.id }] }, 422, "INVALID_REFERENCE"],
    [{ ...next, events: [{ date: "2026-12-10", title: "Inativo", ministryId: inactive.data.id }] }, 422, "INVALID_REFERENCE"],
    [{ ...next, services: [body.services[0], body.services[0]] }, 422, "DUPLICATE_SERVICE"],
  ];
  for (const [payload, status, code] of invalid) {
    const response = await call("PUT", PATH, writer, payload);
    assert.equal(response.status, status, JSON.stringify(payload));
    if (code) assert.equal(response.data.code, code);
  }

  // auditoria
  const audit = await h.asOwner((db) => db.query(`select action, entity_id from audit_log where tenant_id = $1 and action = 'SCHEDULE_SAVED'`, [tenant.id]));
  assert.deepEqual(audit.rows, [{ action: "SCHEDULE_SAVED", entity_id: "2026-12" }]);

  // ministério em uso não pode ser excluído
  const remove = await call("DELETE", `/settings/catalogs/ministries/${ministry.data.id}`, admin);
  assert.equal(remove.status, 409);
});

test("perfis: secretário, tesoureiro e fiscal só consultam; presidente e educação religiosa alteram; EBD sem acesso", async () => {
  const current = (await call("GET", PATH, admin)).data;
  const body = { version: current.version, notes: current.notes, services: [], events: [] };
  assert.equal((await call("GET", PATH, tenant.users.SECRETARY)).status, 200);
  assert.equal((await call("PUT", PATH, tenant.users.SECRETARY, body)).status, 403);
  assert.equal((await call("GET", PATH, tenant.users.TREASURER)).status, 200);
  assert.equal((await call("PUT", PATH, tenant.users.TREASURER, body)).status, 403);
  assert.equal((await call("GET", PATH, tenant.users.FISCAL)).status, 200);
  assert.equal((await call("PUT", PATH, tenant.users.FISCAL, body)).status, 403);
  const president = await call("PUT", PATH, tenant.users.PRESIDENT, { ...body, notes: "Ajuste do presidente" });
  assert.equal(president.status, 200, JSON.stringify(president.data));
  assert.equal(president.data.events.length, 0);
  assert.equal((await call("GET", PATH, tenant.users.EBD_TEACHER)).status, 403);
  assert.equal((await call("GET", `${PATH}/report`, tenant.users.EBD_SUPERINTENDENT)).status, 403);
  // a igreja pode liberar a escala para a superintendência da EBD
  const matrix = (await call("GET", "/tenant/role-access", admin)).data;
  const access = { ...matrix.access, EBD_SUPERINTENDENT: { ...matrix.access.EBD_SUPERINTENDENT, schedule: "READ" } };
  assert.equal((await call("PUT", "/tenant/role-access", admin, { access })).status, 200);
  assert.equal((await call("GET", PATH, tenant.users.EBD_SUPERINTENDENT)).status, 200);
  assert.equal((await call("PUT", "/tenant/role-access", admin, { access: matrix.access })).status, 200);
});

test("culto removido dos parâmetros: o que já foi escalado continua; as datas em branco somem", async () => {
  // volta a escala completa (o teste anterior gravou o mês vazio)
  const current = (await call("GET", PATH, admin)).data;
  const id = (name, date) => current.services.find((item) => item.name === name && item.date === date).regularServiceId;
  const ministryId = (await call("GET", "/settings/catalogs/ministries", admin)).data.find((item) => item.description === "Ministério de oração").id;
  const restored = await call("PUT", PATH, admin, {
    version: current.version, notes: "ENCONTRO DAS ORGANIZAÇÕES: Sexta-Feira (SMHB, ER's, MCM, MR's, AM)",
    services: [
      { date: "2026-12-02", regularServiceId: id("Quarta manhã", "2026-12-02"), leader: "Dcª. Zilma Maria" },
      { date: "2026-12-06", regularServiceId: id("Domingo manhã", "2026-12-06"), tag: "EBD", leader: "Dc. Ileles Antônio", speaker: "Ir. Eric Abreu" },
    ],
    events: [
      { date: "2026-12-06", title: "Caminhada de oração", ministryId },
      { date: "2026-12-31", startsAt: "22:00", title: "Culto da Virada", ministryId },
    ],
    reminders: [{ title: "Reunião de planejamento de 2027", ministryId }, { title: "Trazer alimentos para a cesta básica" }],
  });
  assert.equal(restored.status, 200, JSON.stringify(restored.data));
  const services = (await call("GET", "/settings/regular-services", admin)).data;
  const keep = services.filter((item) => item.name !== "Quarta manhã").map(({ id, name, weekday, startsAt, active }) => ({ id, name, weekday, startsAt, active }));
  assert.equal((await call("PUT", "/settings/regular-services", admin, { services: keep })).status, 200);
  const month = (await call("GET", PATH, admin)).data;
  const morning = month.services.filter((item) => item.name === "Quarta manhã");
  assert.deepEqual(morning.map((item) => [item.date, item.regularServiceId, item.leader]), [["2026-12-02", null, "Dcª. Zilma Maria"]]);
  assert.equal(month.services.length, 14);
});

test("calendário em PDF: cabeçalho, uma tabela por dia, cultos como grupos de colunas e atividades", async () => {
  const response = await h.request("GET", `${PATH}/report`, { as: tenant.users.TREASURER, tenant, raw: true });
  assert.equal(response.status, 200);
  // nome do arquivo = título: "Calendário de Atividades <sigla> – DEZEMBRO-2026.pdf"
  const disposition = response.headers.get("content-disposition");
  assert.match(disposition, /filename="Calendario de Atividades [A-Z]* - DEZEMBRO-2026\.pdf"/);
  assert.match(disposition, /filename\*=UTF-8''Calend%C3%A1rio%20de%20Atividades%20[A-Z]*%20%E2%80%93%20DEZEMBRO-2026\.pdf/);
  const text = pdfText(Buffer.from(await response.response.arrayBuffer()));
  for (const part of [
    "Calendário de Atividades", "DEZEMBRO/2026", "ENCONTRO DAS ORGANIZAÇÕES", "QUARTA-FEIRA", "DOMINGO",
    "Dcª. Zilma Maria", "EBD", "Dc. Ileles Antônio", "Ir. Eric Abreu",
    "ATIVIDADES / LEMBRETES", "Caminhada de oração", "Culto da Virada", "Ministério de oração",
  ]) {
    assert.ok(text.includes(part), part);
  }
  assert.ok(text.indexOf("QUARTA-FEIRA") < text.indexOf("DOMINGO"), "segunda a sábado antes do domingo");
  assert.ok(text.includes("QUARTA NOITE"), "nome do culto no cabeçalho do grupo");
  assert.equal(text.split("QUARTA-FEIRA").length - 1, 1, "um título por dia");
  assert.ok(text.indexOf("QUARTA NOITE") < text.indexOf("DOMINGO"), "cultos dentro do dia");
  assert.ok(!text.slice(0, text.indexOf("CULTOS REGULARES")).includes("CULTO"), "sem a coluna CULTO");
  assert.ok(!text.includes("Período"), "sem a linha do período");
  // atividades primeiro, depois os lembretes; o último termina com ponto
  assert.ok(text.indexOf("Culto da Virada") < text.indexOf("Reunião de planejamento"), "lembretes depois das atividades");
  assert.ok(text.includes("Trazer alimentos para a cesta básica."), "último item com ponto");
  // por último, os cultos regulares ativos com os horários (o removido dos parâmetros não entra)
  assert.ok(text.indexOf("Trazer alimentos") < text.indexOf("CULTOS REGULARES"), "cultos regulares depois das atividades e lembretes");
  assert.ok(text.indexOf("Quarta-feira:") < text.indexOf("Domingo:"), "um dia por linha, segunda a domingo");
  assert.ok(text.includes("Quarta noite às 19:30."), "culto e horário");
  assert.ok(text.includes("Domingo manhã às 09:00; Domingo noite às 18:00."), "cultos do dia em ordem de horário");
  assert.ok(!text.includes("Quarta manhã às"), "culto removido fica fora da relação");
});

test("avisos do mês em quadro com borda; sem cultos regulares, sem a relação", () => {
  const { scheduleDocument } = require("../dist/modules/schedule/schedule-report.service");
  const header = { name: "Igreja", document: null, timezone: "America/Sao_Paulo", display_name: null };
  const month = { year: 2026, month: 12, version: 1, notes: "Encontro das organizações", updatedAt: null, services: [], events: [], reminders: [], ministries: [], suggestions: [] };
  const doc = scheduleDocument(header, "Ana", month, new Date(), [{ name: "Culto da noite", weekday: 0, startsAt: "18:00" }]);
  const notes = doc.content.find((item) => item.table && JSON.stringify(item).includes("Encontro das organizações"));
  assert.ok(notes, "avisos dentro de uma tabela (quadro)");
  assert.equal(notes.layout.hLineWidth(), 0.8);
  assert.ok(JSON.stringify(doc.content).includes("CULTOS REGULARES"));
  assert.ok(!JSON.stringify(scheduleDocument(header, "Ana", month, new Date()).content).includes("CULTOS REGULARES"));
});

test("culto sem mensagem: a escala tem só destaque e dirigente", async () => {
  const list = (await call("GET", "/settings/regular-services", admin)).data;
  assert.ok(list.every((item) => item.hasMessage === true), "padrão: com mensagem");
  const target = list[0];
  const updated = await call("PUT", "/settings/regular-services", admin, {
    services: list.map(({ id, name, weekday, startsAt, active }) => ({ id, name, weekday, startsAt, active, hasMessage: id !== target.id })),
  });
  assert.equal(updated.status, 200, JSON.stringify(updated.data));
  assert.equal(updated.data.find((item) => item.id === target.id).hasMessage, false);

  const path = "/schedule/2027/1";
  const month = (await call("GET", path, admin)).data;
  const slots = month.services.filter((item) => item.regularServiceId === target.id);
  assert.ok(slots.length > 0);
  assert.ok(slots.every((item) => item.hasMessage === false));
  assert.ok(month.services.some((item) => item.hasMessage === true));

  const withSpeaker = await call("PUT", path, admin, {
    version: 0, services: [{ date: slots[0].date, regularServiceId: target.id, leader: "Dc. Pedro", speaker: "Pr. Márcio" }], events: [],
  });
  assert.equal(withSpeaker.status, 422);
  assert.equal(withSpeaker.data.code, "SERVICE_WITHOUT_MESSAGE");
  const leaderOnly = await call("PUT", path, admin, {
    version: 0, services: [{ date: slots[0].date, regularServiceId: target.id, tag: "CEIA", leader: "Dc. Pedro" }], events: [],
  });
  assert.equal(leaderOnly.status, 200, JSON.stringify(leaderOnly.data));
  assert.equal((await call("GET", `${path}/report`, admin)).status, 200);

  await call("PUT", "/settings/regular-services", admin, {
    services: list.map(({ id, name, weekday, startsAt, active }) => ({ id, name, weekday, startsAt, active })),
  });
});

test("destaque sem dirigente sai sem o travessão", () => {
  const { scheduleDocument } = require("../dist/modules/schedule/schedule-report.service");
  const service = (date, tag, leader) => ({ date, regularServiceId: "s", name: "EBD", startsAt: "09:00", hasMessage: false, tag, leader, speaker: null });
  const doc = scheduleDocument({ name: "Igreja", document: null, timezone: "America/Sao_Paulo", display_name: null }, "Ana", {
    year: 2026, month: 12, version: 1, notes: null, updatedAt: null, events: [], reminders: [], ministries: [], suggestions: [],
    services: [service("2026-12-06", "EBD", null), service("2026-12-13", "CEIA", "Dc. Pedro")],
  }, new Date());
  const json = JSON.stringify(doc.content);
  assert.ok(json.includes('{"text":"EBD","bold":true}'), "só o destaque");
  assert.ok(!json.includes('"EBD – "'), "sem travessão quando não há dirigente");
  assert.ok(json.includes('{"text":"CEIA – ","bold":true}'), "com dirigente, destaque e travessão");
});

test("sigla da igreja e nome do arquivo do calendário", () => {
  const { churchInitials, calendarFileName } = require("../dist/modules/schedule/schedule-report.service");
  assert.equal(churchInitials("Igreja Batista Getsêmani"), "IBG");
  assert.equal(churchInitials("Primeira Igreja Batista em Camaçari"), "PIBC");
  assert.equal(calendarFileName("Igreja Batista Getsêmani", 2026, 12), "Calendário de Atividades IBG – DEZEMBRO-2026.pdf");
});

test("banco: lembrete sem data; atividade com data; ministério opcional", async () => {
  const insert = (kind, date, extra = "") => h.asOwner((db) => db.query(
    `insert into schedule_entries (tenant_id, year, month, kind, entry_date, title${extra ? ", tag" : ""})
     values ($1, 2026, 12, $2, $3, 'Teste'${extra ? ", 'X'" : ""})`, [tenant.id, kind, date],
  ));
  await assert.rejects(insert("REMINDER", "2026-12-10"), /schedule_entries_kind_ck/);
  await assert.rejects(insert("EVENT", null), /schedule_entries_kind_ck/);
  await assert.rejects(insert("REMINDER", null, "tag"), /schedule_entries_kind_ck/);
  await assert.rejects(insert("EVENT", "2027-01-02"), /schedule_entries_date_ck/);
  await insert("EVENT", "2026-12-10");
  await insert("REMINDER", null);
  await h.asOwner((db) => db.query(`delete from schedule_entries where tenant_id = $1 and title = 'Teste'`, [tenant.id]));
});

test("culto fora da escala: não gera datas nem tabela no PDF, mas entra na relação de cultos regulares", async () => {
  const list = (await call("GET", "/settings/regular-services", admin)).data;
  assert.ok(list.every((item) => item.inSchedule === true), "padrão: entra na escala");
  const body = (extra) => ({ services: [...list.map(({ id, name, weekday, startsAt, active, hasMessage }) => ({ id, name, weekday, startsAt, active, hasMessage })), ...extra] });
  const updated = await call("PUT", "/settings/regular-services", admin, body([
    { name: "Encontro das organizações", weekday: 5, startsAt: "19:00", hasMessage: false, inSchedule: false },
  ]));
  assert.equal(updated.status, 200, JSON.stringify(updated.data));
  const meeting = updated.data.find((item) => item.name === "Encontro das organizações");
  assert.equal(meeting.inSchedule, false);

  const path = "/schedule/2027/2";
  const month = (await call("GET", path, admin)).data;
  assert.ok(!month.services.some((item) => item.regularServiceId === meeting.id), "sem datas na escala");
  assert.ok(month.services.length > 0, "os demais cultos continuam");
  const save = await call("PUT", path, admin, {
    version: 0, services: [{ date: "2027-02-05", regularServiceId: meeting.id, leader: "Ir. Ana" }], events: [],
  });
  assert.equal(save.status, 422);
  assert.equal(save.data.code, "SERVICE_NOT_IN_SCHEDULE");

  const report = await h.request("GET", `${path}/report`, { as: admin, tenant, raw: true });
  const text = pdfText(Buffer.from(await report.response.arrayBuffer()));
  assert.ok(!text.includes("SEXTA-FEIRA") && !text.includes("ENCONTRO DAS ORGANIZA"), "sem tabela da sexta");
  assert.ok(text.includes("Encontro das organizações às 19:00."), "na relação de cultos regulares");

  assert.equal((await call("PUT", "/settings/regular-services", admin, body([]))).status, 200);
});
