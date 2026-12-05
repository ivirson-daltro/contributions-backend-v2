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
const { EbdService } = require("../dist/modules/ebd/ebd.service");
const { EbdController } = require("../dist/modules/ebd/ebd.controller");
const { studentSchema, attendanceSchema, periodSchema, withdrawSchema, noteSchema } = require("../dist/modules/ebd/ebd.dto");
const { permissionsForRoles } = require("../dist/common/authorization/permissions");
const { REQUIRED_PERMISSIONS_KEY } = require("../dist/common/authorization/require-permissions.decorator");
const { mapDatabaseError } = require("../dist/common/http/db-error-mapper");
const { ebdDb } = require("./helpers/ebd-db.cjs");

const TENANT = "00000000-0000-4000-8000-000000000001";
const OTHER = "00000000-0000-4000-8000-000000000002";
const id = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
// pessoas com acesso: superintendente, professora A, professor B, presidente, secretária
const SUPER = { membershipId: id(101), userId: id(201), roles: ["EBD_SUPERINTENDENT"] };
const TEACHER_A = { membershipId: id(102), userId: id(202), roles: ["EBD_TEACHER"] };
const TEACHER_B = { membershipId: id(103), userId: id(203), roles: ["EBD_TEACHER"] };
const PRESIDENT = { membershipId: id(104), userId: id(204), roles: ["PRESIDENT"] };
const SECRETARY = { membershipId: id(105), userId: id(205), roles: ["SECRETARY"] };
const ctx = (person, tenantId = TENANT) => ({ tenantId, ...person, permissions: permissionsForRoles(person.roles) });

const day = (offset) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
const codeOf = (error) => error.getResponse().code;

async function setup() {
  const db = await ebdDb();
  await db.exec(`
    insert into tenants values ('${TENANT}', 'UTC'), ('${OTHER}', 'UTC');
    insert into tenant_settings values ('${TENANT}', false), ('${OTHER}', false);
    insert into members (id, tenant_id, name, phone, birth_date) values
      ('${id(301)}', '${TENANT}', 'Maria Souza', '71 99999-0001', '1990-05-01'),
      ('${id(302)}', '${TENANT}', 'José Lima', '71 99999-0002', '1985-01-01'),
      ('${id(303)}', '${OTHER}', 'Outra Igreja', null, null),
      ('${id(311)}', '${TENANT}', 'Ana Professora', null, '1970-01-01'),
      ('${id(312)}', '${TENANT}', 'Bruno Professor', null, '1975-01-01');
    -- professores são membros; os que têm acesso estão vinculados ao cadastro de membro
    insert into tenant_memberships (id, tenant_id, user_id, member_id) values
      ('${SUPER.membershipId}', '${TENANT}', '${SUPER.userId}', null), ('${TEACHER_A.membershipId}', '${TENANT}', '${TEACHER_A.userId}', '${id(311)}'),
      ('${TEACHER_B.membershipId}', '${TENANT}', '${TEACHER_B.userId}', '${id(312)}');
    insert into tenant_memberships (id, tenant_id, user_id) values
      ('${PRESIDENT.membershipId}', '${TENANT}', '${PRESIDENT.userId}'),
      ('${SECRETARY.membershipId}', '${TENANT}', '${SECRETARY.userId}');
    insert into user_profiles values ('${TEACHER_A.userId}', 'Ana Professora'), ('${TEACHER_B.userId}', 'Bruno Professor');
  `);
  const kysely = new Kysely({ dialect: new PostgresDialect({ pool: {} }) });
  const base = kysely.getExecutor();
  const executor = (conn) => new Proxy(base, {
    get(target, prop) {
      if (prop === "executeQuery") return async (compiled) => {
        const result = await conn.query(compiled.sql, [...compiled.parameters]);
        return { ...result, numAffectedRows: result.affectedRows === undefined ? undefined : BigInt(result.affectedRows) };
      };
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
  const service = new EbdService(transactions, audit);
  const actions = async () => (await db.query(`select action from audit_log`)).rows.map((row) => row.action);
  const admin = ctx(SUPER);

  // cenário: período ativo, classes A e B, cada uma com seu professor
  const period = await service.createPeriod(admin, { name: "1º trimestre", startsOn: day(-60), endsOn: day(60) });
  await service.activatePeriod(admin, period.id);
  const classA = await service.createClass(admin, { name: "Adultos", minAge: 18 });
  const classB = await service.createClass(admin, { name: "Jovens", minAge: 12, maxAge: 17 });
  await service.setTeachers(admin, classA.id, { teachers: [{ memberId: id(311), role: "TEACHER" }] });
  await service.setTeachers(admin, classB.id, { teachers: [{ memberId: id(312), role: "TEACHER" }] });
  return { db, service, actions, admin, period, classA, classB };
}

/** Todo membro já é aluno: `{ memberId }` acha o registro dele; o resto cadastra visitante ou criança */
async function student(service, admin, classId, periodId, body, enrolledOn = day(-50)) {
  const created = body.memberId
    ? (await service.listStudents(admin, { kind: "MEMBER", pageSize: 100 })).data.find((item) => item.memberId === body.memberId)
    : await service.createStudent(admin, body);
  const enrollment = await service.enroll(admin, { studentId: created.id, classId, periodId, enrolledOn });
  return { ...created, enrollmentId: enrollment.id };
}

/** Cria uma aula passada, marca como realizada e lança a chamada */
async function heldLesson(service, actor, classId, periodId, offset, items, finalize = true) {
  const lesson = await service.createLesson(actor, { classId, periodId, lessonDate: day(offset), title: `Lição ${offset}` });
  await service.holdLesson(actor, lesson.id);
  return service.saveAttendance(actor, lesson.id, { items, finalize });
}

test("permissões: matriz da EBD por perfil e por rota", () => {
  const perms = (role) => permissionsForRoles([role]).filter((permission) => permission.startsWith("ebd:"));
  assert.deepEqual(perms("EBD_TEACHER"), ["ebd:attendance", "ebd:notes", "ebd:read", "ebd:report"]);
  assert.equal(perms("EBD_SUPERINTENDENT").length, 9);
  assert.equal(perms("TENANT_ADMIN").length, 9);
  assert.ok(!permissionsForRoles(["SECRETARY"]).includes("ebd:settings"));
  // Secretário: EBD só para consulta (decisão de 03/12/2026)
  assert.deepEqual(perms("SECRETARY"), ["ebd:read", "ebd:report"]);
  assert.deepEqual(perms("PRESIDENT"), ["ebd:notes-read-all", "ebd:read", "ebd:report"]);
  assert.deepEqual(perms("TREASURER"), []);
  assert.deepEqual(perms("FISCAL"), []);
  for (const role of ["EBD_TEACHER", "EBD_SUPERINTENDENT"]) {
    const all = permissionsForRoles([role]);
    assert.ok(!all.includes("dashboard:read") && !all.some((permission) => /^(members|contributions|expenses|audit):/.test(permission)), role);
  }
  const route = (method) => Reflect.getMetadata(REQUIRED_PERMISSIONS_KEY, EbdController.prototype[method]);
  for (const method of ["createPeriod", "closePeriod", "reopenPeriod", "createClass", "setTeachers", "createStudent", "enroll", "transfer", "withdraw", "teacherOptions"]) {
    assert.deepEqual(route(method), ["ebd:manage"], method);
  }
  for (const method of ["createLesson", "updateLesson", "holdLesson", "cancelLesson", "saveAttendance"]) assert.deepEqual(route(method), ["ebd:attendance"], method);
  for (const method of ["classSummary", "studentProgress", "absenceAlerts"]) assert.deepEqual(route(method), ["ebd:report"], method);
  assert.deepEqual(route("lookupMembers"), ["ebd:lookup-members"]);
  assert.deepEqual(route("createNote"), ["ebd:notes"]);
  assert.deepEqual(route("updateSettings"), ["ebd:settings"]);
});

test("contratos e tradução das travas do banco", () => {
  assert.equal(periodSchema.safeParse({ name: "T1", startsOn: "2026-03-01", endsOn: "2026-02-01" }).success, false);
  assert.equal(studentSchema.safeParse({}).success, false, "membro ou nome");
  assert.equal(attendanceSchema.safeParse({ items: [{ studentId: id(1), status: "PRESENT" }, { studentId: id(1), status: "ABSENT" }] }).success, false);
  assert.deepEqual(mapDatabaseError({ code: "P0001", message: "EBD_PERIOD_CLOSED: o período está encerrado" }),
    { status: 409, code: "EBD_PERIOD_CLOSED", detail: "o período está encerrado" });
  assert.equal(mapDatabaseError({ code: "P0001", message: "EBD_ATTENDANCE_INCOMPLETE: falta marcar" }).status, 422);
  assert.equal(mapDatabaseError({ code: "23505", constraint: "ebd_enrollments_active_uk" }).code, "EBD_ALREADY_ENROLLED");
});

test("professor só enxerga as próprias classes; matrícula única por período", async () => {
  const { service, admin, period, classA, classB } = await setup();
  const ana = await student(service, admin, classA.id, period.id, { memberId: id(301) });
  const joao = await student(service, admin, classB.id, period.id, { kind: "VISITOR", name: "João Visitante", birthDate: day(-365 * 14) });

  const teacher = ctx(TEACHER_A);
  const classes = await service.listClasses(teacher);
  assert.deepEqual(classes.classes.map((item) => item.name), ["Adultos"]);
  assert.equal(classes.classes[0].mine, true);
  assert.equal(classes.period.name, "1º trimestre");
  await assert.rejects(service.getClass(teacher, classB.id), (error) => codeOf(error) === "EBD_CLASS_NOT_FOUND");
  await assert.rejects(service.getStudent(teacher, joao.id), (error) => codeOf(error) === "EBD_STUDENT_NOT_FOUND");
  await assert.rejects(service.createLesson(teacher, { classId: classB.id, periodId: period.id, lessonDate: day(-7) }),
    (error) => codeOf(error) === "EBD_CLASS_NOT_FOUND");
  const list = await service.listStudents(teacher, {});
  assert.deepEqual(list.data.map((item) => item.name), ["Maria Souza"], "aluno membro usa o nome do cadastro");
  assert.equal(list.data[0].current.className, "Adultos");
  assert.equal((await service.listStudents(admin, { kind: "VISITOR" })).meta.total, 1);
  assert.equal((await service.listStudents(admin, { kind: "MEMBER" })).meta.total, 4, "todo membro da igreja é aluno");

  await assert.rejects(service.enroll(admin, { studentId: ana.id, classId: classA.id, periodId: period.id }), /ebd_enrollments_active_uk/);
  // classe por idade: só entra quem está na faixa
  await assert.rejects(service.transfer(admin, ana.enrollmentId, { classId: classB.id, on: day(-10) }),
    (error) => codeOf(error) === "EBD_AGE_OUT_OF_RANGE" && /faixa da classe Jovens \(12 a 17 anos\)/.test(error.getResponse().detail));
  const noBirth = await service.createStudent(admin, { kind: "VISITOR", name: "Sem Nascimento" });
  await assert.rejects(service.enroll(admin, { studentId: noBirth.id, classId: classA.id, periodId: period.id }), (error) => codeOf(error) === "EBD_AGE_UNKNOWN");
  // classe especial (novos convertidos): só o superintendente coloca e tira
  const converts = await service.createClass(admin, { name: "Novos convertidos", kind: "SPECIAL", minAge: 10 });
  assert.equal(converts.kind, "SPECIAL");
  assert.equal(converts.minAge, null, "classe especial não tem faixa etária");
  await assert.rejects(service.transfer(ctx(SECRETARY), ana.enrollmentId, { classId: converts.id, on: day(-10) }),
    (error) => codeOf(error) === "EBD_SUPERINTENDENT_REQUIRED");
  await assert.rejects(service.enroll(ctx(SECRETARY), { studentId: noBirth.id, classId: converts.id, periodId: period.id }),
    (error) => codeOf(error) === "EBD_SUPERINTENDENT_REQUIRED");
  // transferir encerra a matrícula antiga e abre outra
  const moved = await service.transfer(admin, ana.enrollmentId, { classId: converts.id, on: day(-10) });
  const detail = await service.getStudent(admin, ana.id);
  assert.deepEqual(detail.enrollments.map((item) => [item.className, item.status]), [["Novos convertidos", "ACTIVE"], ["Adultos", "TRANSFERRED"]]);
  await assert.rejects(service.transfer(ctx(SECRETARY), moved.id, { classId: classA.id, on: day(-6) }),
    (error) => codeOf(error) === "EBD_SUPERINTENDENT_REQUIRED", "sair da classe especial também é do superintendente");
  // CT-EBD-092: a saída aceita um comentário, que aparece no histórico do aluno e na classe
  await service.withdraw(admin, moved.id, day(-5), "Mudou de cidade");
  const after = (await service.getStudent(admin, ana.id)).enrollments[0];
  assert.equal(after.status, "WITHDRAWN");
  assert.equal(after.leftNote, "Mudou de cidade");
  const summary = await service.classSummary(admin, converts.id, period.id);
  assert.equal(summary.students.find((row) => row.studentId === ana.id).leftNote, "Mudou de cidade");
  assert.equal(detail.enrollments[1].leftNote, null, "transferência não leva comentário");
  assert.equal(withdrawSchema.parse({ on: day(0), note: "   " }).note, undefined, "só espaços vira sem comentário");
  assert.equal(withdrawSchema.safeParse({ on: day(0), note: "x".repeat(501) }).success, false);
});

test("aluno: criança (menor de 12) exige nascimento, responsável e consentimento; visitante não", async () => {
  const { service, admin, db } = await setup();
  const child = { kind: "CHILD", name: "Pedrinho", birthDate: day(-365 * 8) };
  await assert.rejects(service.createStudent(admin, { kind: "CHILD", name: "Sem data", guardianMemberId: id(301), guardianConsent: true }),
    (error) => codeOf(error) === "EBD_CHILD_BIRTH_REQUIRED");
  await assert.rejects(service.createStudent(admin, { ...child, birthDate: day(-365 * 13), guardianMemberId: id(301), guardianConsent: true }),
    (error) => codeOf(error) === "EBD_CHILD_TOO_OLD", "12 anos ou mais é visitante");
  await assert.rejects(service.createStudent(admin, { kind: "VISITOR", name: "Pequeno", birthDate: day(-365 * 8) }),
    (error) => codeOf(error) === "EBD_VISITOR_IS_CHILD");
  const visitor = await service.createStudent(admin, { kind: "VISITOR", name: "Visitante de 14", birthDate: day(-365 * 14) });
  assert.equal(visitor.kind, "VISITOR");
  assert.equal(visitor.guardian.name, null, "visitante não pede responsável");
  await assert.rejects(service.createStudent(admin, child), (error) => codeOf(error) === "EBD_GUARDIAN_REQUIRED");
  await assert.rejects(service.createStudent(admin, { ...child, guardianName: "Maria", guardianPhone: "71 9" }),
    (error) => codeOf(error) === "EBD_GUARDIAN_REQUIRED", "sem consentimento");
  const created = await service.createStudent(admin, { ...child, guardianMemberId: id(301), guardianConsent: true });
  assert.equal(created.kind, "CHILD");
  assert.equal(created.minor, true);
  assert.equal(created.guardian.name, "Maria Souza");
  assert.ok(created.guardian.consentAt);
  const consentAt = created.guardian.consentAt;
  const edited = await service.updateStudent(admin, created.id, { ...child, name: "Pedro", guardianMemberId: id(301) });
  assert.equal(edited.guardian.consentAt, consentAt, "editar não renova o consentimento");

  const lookup = await service.lookupMembers(admin, "jose");
  assert.equal(lookup[0].name, "José Lima");
  assert.ok(lookup[0].studentId);
  const audit = (await db.query(`select "after" from audit_log where action = 'EBD_STUDENT_CREATED'`)).rows;
  assert.ok(audit.every((row) => !JSON.stringify(row.after).includes("birthDate")), "nascimento não vai ao log");
});

test("todo membro é aluno: cadastro automático, situação do membro e cadastro da EBD só de visitante e criança", async () => {
  const { service, admin, db, period, classA } = await setup();
  assert.equal(studentSchema.safeParse({ memberId: id(302) }).success, false, "não se cadastra membro como aluno");
  await db.exec(`insert into members (id, tenant_id, name, birth_date) values ('${id(320)}', '${TENANT}', 'Novo Membro', '1990-01-01')`);
  const members = await service.listStudents(admin, { kind: "MEMBER" });
  const novo = members.data.find((item) => item.memberId === id(320));
  assert.ok(novo, "membro novo vira aluno na hora");
  assert.equal(novo.kind, "MEMBER");
  assert.ok(!members.data.some((item) => item.name === "Outra Igreja"));
  // aluno membro: só situação e observações; os dados vêm do cadastro de membros
  const kept = await service.updateStudent(admin, novo.id, { name: "Outro Nome", notes: "Prefere a classe da manhã" });
  assert.equal(kept.name, "Novo Membro");
  assert.equal(kept.notes, "Prefere a classe da manhã");
  // membro inativo: aluno inativo, não matricula; membro excluído some da lista
  await db.exec(`update members set status = 'INACTIVE' where id = '${id(320)}'`);
  assert.equal((await service.getStudent(admin, novo.id)).status, "INACTIVE");
  await assert.rejects(service.enroll(admin, { studentId: novo.id, classId: classA.id, periodId: period.id }),
    (error) => codeOf(error) === "EBD_STUDENT_INACTIVE");
  await db.exec(`update members set deleted_at = now() where id = '${id(320)}'`);
  assert.ok(!(await service.listStudents(admin, { kind: "MEMBER" })).data.some((item) => item.memberId === id(320)));
});

test("professor é membro, com ou sem acesso ao sistema", async () => {
  const { service, admin, db, classA } = await setup();
  const options = await service.teacherOptions(admin);
  const jose = options.find((item) => item.memberId === id(302));
  assert.equal(jose.hasAccess, false);
  assert.equal(options.find((item) => item.memberId === id(311)).hasAccess, true);
  assert.ok(!options.some((item) => item.name === "Outra Igreja"));
  // José não tem acesso ao sistema e passa a ser professor auxiliar da classe A
  const updated = await service.setTeachers(admin, classA.id, { teachers: [{ memberId: id(311), role: "TEACHER" }, { memberId: id(302), role: "ASSISTANT" }] });
  assert.deepEqual(updated.teachers.map((item) => [item.name, item.role, item.hasAccess]),
    [["Ana Professora", "TEACHER", true], ["José Lima", "ASSISTANT", false]]);
  await assert.rejects(service.setTeachers(admin, classA.id, { teachers: [{ memberId: id(303), role: "TEACHER" }] }),
    (error) => codeOf(error) === "INVALID_REFERENCE", "membro de outra igreja");
  await assert.rejects(service.setTeachers(admin, classA.id, { teachers: [{ membershipId: ctx(TEACHER_A).membershipId, role: "TEACHER" }] }),
    /./, "o professor não é mais indicado pelo acesso");
  // a aula registrada pela professora fica, por padrão, em nome do membro dela
  const lesson = await service.createLesson(ctx(TEACHER_A), { classId: classA.id, periodId: (await service.listPeriods(admin))[0].id, lessonDate: day(-3) });
  assert.deepEqual(lesson.taughtBy, { memberId: id(311), name: "Ana Professora" });
  // acesso de professor sem vínculo com o cadastro de membro não enxerga classe nenhuma
  await db.exec(`update tenant_memberships set member_id = null where id = '${TEACHER_A.membershipId}'`);
  assert.equal((await service.listClasses(ctx(TEACHER_A))).classes.length, 0);
});

test("chamada: frequência, faltas seguidas, quem entrou depois e chamada completa", async () => {
  const { service, admin, period, classA, actions } = await setup();
  const teacher = ctx(TEACHER_A);
  const maria = await student(service, admin, classA.id, period.id, { memberId: id(301) });
  const late = await student(service, admin, classA.id, period.id, { kind: "VISITOR", name: "Chegou Depois", birthDate: "1980-01-01" }, day(-12));

  // aula futura: não dá para marcar como realizada
  const future = await service.createLesson(teacher, { classId: classA.id, periodId: period.id, lessonDate: day(3) });
  await assert.rejects(service.holdLesson(teacher, future.id), (error) => codeOf(error) === "EBD_FUTURE_ATTENDANCE");
  // aula planejada: sem chamada
  const planned = await service.createLesson(teacher, { classId: classA.id, periodId: period.id, lessonDate: day(-35) });
  await assert.rejects(service.saveAttendance(teacher, planned.id, { items: [] }), (error) => codeOf(error) === "EBD_LESSON_NOT_HELD");
  await assert.rejects(service.createLesson(teacher, { classId: classA.id, periodId: period.id, lessonDate: day(-35) }), /ebd_lessons_day_uk/);
  await assert.rejects(service.createLesson(teacher, { classId: classA.id, periodId: period.id, lessonDate: day(-90) }), /EBD_LESSON_OUT_OF_PERIOD/);

  // P, P, A, A → 50 % e 2 faltas seguidas
  const first = await heldLesson(service, teacher, classA.id, period.id, -28, [{ studentId: maria.id, status: "PRESENT" }]);
  assert.deepEqual(first.roster.map((row) => row.name), ["Maria Souza"], "quem se matriculou depois não está na aula antiga");
  assert.equal(first.attendanceClosed, true);
  await heldLesson(service, teacher, classA.id, period.id, -21, [{ studentId: maria.id, status: "PRESENT" }]);
  await heldLesson(service, teacher, classA.id, period.id, -14, [{ studentId: maria.id, status: "ABSENT" }]);
  const last = await heldLesson(service, teacher, classA.id, period.id, -7, [{ studentId: maria.id, status: "ABSENT", note: "viajou" }]);
  assert.deepEqual(last.roster.map((row) => [row.name, row.status]), [["Chegou Depois", "ABSENT"], ["Maria Souza", "ABSENT"]],
    "finalizar: quem não foi marcado entra como falta");
  assert.deepEqual(last.roster.find((row) => row.studentId === maria.id).recent, ["ABSENT", "PRESENT", "PRESENT"]);

  const summary = await service.classSummary(teacher, classA.id);
  const row = summary.students.find((item) => item.studentId === maria.id);
  assert.equal(row.attendancePct, 50);
  assert.equal(row.absenceStreak, 2);
  const classes = await service.listClasses(teacher);
  assert.equal(classes.classes[0].lessonsHeld, 4);
  assert.equal(classes.classes[0].nextLesson.id, future.id);

  // correção depois de finalizada: J conta como falta seguida, mas sai do %
  await service.saveAttendance(teacher, last.id, { items: [{ studentId: maria.id, status: "JUSTIFIED" }] });
  assert.ok((await actions()).includes("EBD_ATTENDANCE_CORRECTED"));
  await heldLesson(service, teacher, classA.id, period.id, -2, [{ studentId: maria.id, status: "ABSENT" }]);
  const progress = await service.studentProgress(teacher, maria.id);
  assert.equal(progress.periods[0].attendancePct, 50, "P,P,A,J,A → 2/(2+2)");
  assert.equal(progress.periods[0].absenceStreak, 3);
  assert.equal(progress.timeline.length, 5);
  const alerts = await service.absenceAlerts(teacher, 3);
  assert.deepEqual(alerts.map((item) => [item.name, item.absenceStreak, item.phone]), [["Maria Souza", 3, "71 99999-0001"]]);
  assert.deepEqual(await service.absenceAlerts(ctx(TEACHER_B), 3), [], "outro professor não vê o alerta");
  // limiar por igreja: com 2, quem chegou depois (2 faltas) também entra no alerta
  assert.equal((await service.listClasses(teacher)).settings.absenceAlertMin, 3);
  assert.equal((await service.absenceAlerts(teacher, undefined)).length, 1);
  await service.updateSettings(admin, { absenceAlertMin: 2 });
  assert.deepEqual((await service.absenceAlerts(teacher, undefined)).map((item) => item.name).sort(), ["Chegou Depois", "Maria Souza"]);
  assert.equal((await service.listClasses(teacher)).classes[0].alerts, 2);
  assert.ok((await actions()).includes("EBD_SETTINGS_UPDATED"));

  // cancelar uma aula tira ela das contas
  await service.cancelLesson(teacher, planned.id, "Culto especial");
  await assert.rejects(service.cancelLesson(teacher, planned.id, "de novo"), (error) => codeOf(error) === "EBD_LESSON_CANCELLED");
});

test("período encerrado trava aulas e chamadas; reabrir libera e devolve as matrículas", async () => {
  const { service, admin, period, classA } = await setup();
  const teacher = ctx(TEACHER_A);
  const maria = await student(service, admin, classA.id, period.id, { memberId: id(301) });
  const lesson = await heldLesson(service, teacher, classA.id, period.id, -7, [{ studentId: maria.id, status: "PRESENT" }]);

  const closed = await service.closePeriod(admin, period.id, null);
  assert.equal(closed.status, "CLOSED");
  assert.equal((await service.getStudent(admin, maria.id)).enrollments[0].status, "COMPLETED");
  await assert.rejects(service.saveAttendance(teacher, lesson.id, { items: [{ studentId: maria.id, status: "ABSENT" }] }),
    (error) => codeOf(error) === "EBD_PERIOD_CLOSED");
  await assert.rejects(service.createLesson(teacher, { classId: classA.id, periodId: period.id, lessonDate: day(-3) }), /EBD_PERIOD_CLOSED/);
  await assert.rejects(service.updatePeriod(admin, period.id, { name: "x", startsOn: day(-60), endsOn: day(60) }), (error) => codeOf(error) === "EBD_PERIOD_CLOSED");
  await assert.rejects(service.enroll(admin, { studentId: maria.id, classId: classA.id, periodId: period.id }), (error) => codeOf(error) === "EBD_PERIOD_CLOSED");

  const reopened = await service.reopenPeriod(admin, period.id, "Correção de chamada");
  assert.equal(reopened.status, "ACTIVE");
  assert.equal((await service.getStudent(admin, maria.id)).enrollments[0].status, "ACTIVE");
  const corrected = await service.saveAttendance(teacher, lesson.id, { items: [{ studentId: maria.id, status: "ABSENT" }] });
  assert.equal(corrected.roster[0].status, "ABSENT");
  await assert.rejects(service.updatePeriod(admin, period.id, { name: "T1", startsOn: day(-5), endsOn: day(60) }),
    (error) => codeOf(error) === "EBD_LESSON_OUT_OF_PERIOD", "aula ficaria fora do período");
});

test("anotações: autor e professores da classe; presidente lê tudo e fica registrado", async () => {
  const { service, admin, period, classA, classB, actions } = await setup();
  const maria = await student(service, admin, classA.id, period.id, { memberId: id(301) });
  const note = await service.createNote(ctx(TEACHER_A), maria.id, { kind: "PASTORAL", note: "Pediu oração pela família." });
  await assert.rejects(service.createNote(ctx(TEACHER_B), maria.id, { kind: "GENERAL", note: "x" }),
    (error) => codeOf(error) === "EBD_STUDENT_NOT_FOUND", "aluno de outra classe");
  // superintendente escreve numa classe; a professora A vê a própria nota e as da classe dela
  await service.createNote(admin, maria.id, { kind: "FOLLOW_UP", note: "Ligar na semana que vem.", classId: classA.id });
  await service.createNote(admin, maria.id, { kind: "GENERAL", note: "Nota sem classe.", classId: classB.id });
  const teacherNotes = await service.listNotes(ctx(TEACHER_A), maria.id);
  assert.deepEqual(teacherNotes.map((item) => item.kind).sort(), ["FOLLOW_UP", "PASTORAL"]);

  assert.equal((await actions()).filter((action) => action === "EBD_NOTE_READ").length, 0);
  const presidentNotes = await service.listNotes(ctx(PRESIDENT), maria.id);
  assert.equal(presidentNotes.length, 3);
  assert.equal((await actions()).filter((action) => action === "EBD_NOTE_READ").length, 1);
  assert.throws(() => service.listNotes(ctx(SECRETARY), maria.id), (error) => codeOf(error) === "FORBIDDEN");

  await assert.rejects(service.updateNote(ctx(TEACHER_B), note.id, { kind: "GENERAL", note: "x", version: 1 }),
    (error) => codeOf(error) === "EBD_NOTE_NOT_FOUND", "só o autor edita");
  await service.updateNote(ctx(TEACHER_A), note.id, { kind: "PASTORAL", note: "Pediu oração.", version: 1 });
  await assert.rejects(service.removeNote(ctx(TEACHER_A), note.id, 1), (error) => codeOf(error) === "STALE_VERSION");
  await service.removeNote(ctx(TEACHER_A), note.id, 2);
  assert.equal((await service.listNotes(ctx(TEACHER_A), maria.id)).length, 1);

  // CT-EBD-142: tipo Pedagógico, gravado no banco com as mesmas regras de leitura
  await service.createNote(ctx(TEACHER_A), maria.id, { kind: "PEDAGOGICAL", note: "Lê bem; precisa participar mais." });
  assert.deepEqual((await service.listNotes(ctx(TEACHER_A), maria.id)).map((item) => item.kind).sort(), ["FOLLOW_UP", "PEDAGOGICAL"]);
  assert.equal(noteSchema.safeParse({ kind: "OTHER", note: "x" }).success, false);
});

test("isolamento: com o role da API, outra igreja não vê nada da EBD", async () => {
  const { db, service, admin, period, classA } = await setup();
  await student(service, admin, classA.id, period.id, { memberId: id(301) });
  await db.exec(`grant usage on schema public to ibg_api; grant select on all tables in schema public to ibg_api;`);
  await db.transaction(async (tx) => {
    await tx.query(`set local role ibg_api`);
    await tx.query(`select set_config('app.tenant_id', $1, true)`, [OTHER]);
    for (const table of ["ebd_periods", "ebd_classes", "ebd_students", "ebd_enrollments", "ebd_class_teachers"]) {
      // a outra igreja só enxerga o que é dela (o membro dela já é aluno dela)
      assert.equal((await tx.query(`select count(*)::int as n from ${table} where tenant_id <> $1`, [OTHER])).rows[0].n, 0, table);
    }
  });
  // cada tentativa recusada aborta a própria transação
  await assert.rejects(db.transaction(async (tx) => {
    await tx.query(`set local role ibg_api`);
    await tx.query(`select set_config('app.tenant_id', $1, true)`, [OTHER]);
    await tx.query(`insert into ebd_classes (tenant_id, name) values ($1, 'Invasora')`, [TENANT]);
  }), /row-level security/);
  await assert.rejects(db.transaction(async (tx) => {
    await tx.query(`select set_config('app.tenant_id', $1, true)`, [TENANT]);
    await tx.query(`delete from ebd_periods`);
  }), /DELETE_FORBIDDEN/);
});
