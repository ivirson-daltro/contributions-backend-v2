import { Body, Controller, Delete, Get, HttpCode, Param, ParseUUIDPipe, Post, Put, Query } from "@nestjs/common";
import { ApiBearerAuth, ApiHeader, ApiOperation, ApiTags } from "@nestjs/swagger";
import { AuthenticatedUser } from "../../common/auth/authenticated-user";
import { CurrentUser } from "../../common/auth/current-user.decorator";
import { RequirePermissions } from "../../common/authorization/require-permissions.decorator";
import { CurrentTenant } from "../../common/tenant/current-tenant.decorator";
import { TenantRequestContext } from "../../common/tenant/tenant-context";
import {
  AlertsQueryDto, AttendanceDto, ClassDto, EbdSettingsDto, EnrollmentDto, LessonDto, LessonsQueryDto, LookupQueryDto, NoteDto,
  OptionalReasonDto, PeriodDto, PeriodQueryDto, ReasonDto, StudentDto, StudentMemberDto, StudentsQueryDto, TeachersDto, TransferDto, UpdateStudentDto,
  UpdateLessonDto, UpdateNoteDto, VersionQueryDto, WithdrawDto,
} from "./ebd.dto";
import { EbdContext, EbdService } from "./ebd.service";

/** F24 — EBD. Toda rota aplica o recorte do professor (só as próprias classes; fora delas, 404). */
@ApiTags("ebd")
@ApiBearerAuth()
@ApiHeader({ name: "x-tenant-id", required: true })
@Controller("ebd")
export class EbdController {
  constructor(private readonly service: EbdService) {}

  private context(user: AuthenticatedUser, tenant: TenantRequestContext): EbdContext {
    return {
      tenantId: tenant.tenantId!, userId: user.userId, membershipId: tenant.membershipId!,
      roles: tenant.roles, permissions: tenant.permissions, allClasses: tenant.ebdAllClasses,
    };
  }

  // ---------------------------------------------------------------- períodos
  @Get("periods")
  @RequirePermissions("ebd:read")
  @ApiOperation({ summary: "Períodos (trimestres/semestres)" })
  listPeriods(@CurrentUser() user: AuthenticatedUser, @CurrentTenant() tenant: TenantRequestContext) {
    return this.service.listPeriods(this.context(user, tenant));
  }

  @Post("periods")
  @RequirePermissions("ebd:manage")
  createPeriod(@CurrentUser() user: AuthenticatedUser, @CurrentTenant() tenant: TenantRequestContext, @Body() body: PeriodDto) {
    return this.service.createPeriod(this.context(user, tenant), body);
  }

  @Put("periods/:id")
  @RequirePermissions("ebd:manage")
  updatePeriod(
    @CurrentUser() user: AuthenticatedUser, @CurrentTenant() tenant: TenantRequestContext,
    @Param("id", ParseUUIDPipe) id: string, @Body() body: PeriodDto,
  ) {
    return this.service.updatePeriod(this.context(user, tenant), id, body);
  }

  @Post("periods/:id/activate")
  @HttpCode(200)
  @RequirePermissions("ebd:manage")
  @ApiOperation({ summary: "Inicia o período (PLANNED → ACTIVE)" })
  activatePeriod(@CurrentUser() user: AuthenticatedUser, @CurrentTenant() tenant: TenantRequestContext, @Param("id", ParseUUIDPipe) id: string) {
    return this.service.activatePeriod(this.context(user, tenant), id);
  }

  @Post("periods/:id/close")
  @HttpCode(200)
  @RequirePermissions("ebd:manage")
  @ApiOperation({ summary: "Encerra o período: trava aulas e chamadas e conclui as matrículas" })
  closePeriod(
    @CurrentUser() user: AuthenticatedUser, @CurrentTenant() tenant: TenantRequestContext,
    @Param("id", ParseUUIDPipe) id: string, @Body() body: OptionalReasonDto,
  ) {
    return this.service.closePeriod(this.context(user, tenant), id, body.reason ?? null);
  }

  @Post("periods/:id/reopen")
  @HttpCode(200)
  @RequirePermissions("ebd:manage")
  @ApiOperation({ summary: "Reabre o período (motivo obrigatório)" })
  reopenPeriod(
    @CurrentUser() user: AuthenticatedUser, @CurrentTenant() tenant: TenantRequestContext,
    @Param("id", ParseUUIDPipe) id: string, @Body() body: ReasonDto,
  ) {
    return this.service.reopenPeriod(this.context(user, tenant), id, body.reason);
  }

  // ---------------------------------------------------------------- classes
  @Get("classes")
  @RequirePermissions("ebd:read")
  @ApiOperation({ summary: "Classes com professores, alunos, frequência e alertas do período" })
  listClasses(@CurrentUser() user: AuthenticatedUser, @CurrentTenant() tenant: TenantRequestContext, @Query() query: PeriodQueryDto) {
    return this.service.listClasses(this.context(user, tenant), query.periodId);
  }

  @Get("teacher-options")
  @RequirePermissions("ebd:manage")
  @ApiOperation({ summary: "Membros ativos que podem ser professores (com ou sem acesso ao sistema)" })
  teacherOptions(@CurrentUser() user: AuthenticatedUser, @CurrentTenant() tenant: TenantRequestContext) {
    return this.service.teacherOptions(this.context(user, tenant));
  }

  @Get("classes/:id")
  @RequirePermissions("ebd:read")
  getClass(@CurrentUser() user: AuthenticatedUser, @CurrentTenant() tenant: TenantRequestContext, @Param("id", ParseUUIDPipe) id: string) {
    return this.service.getClass(this.context(user, tenant), id);
  }

  @Post("classes")
  @RequirePermissions("ebd:manage")
  createClass(@CurrentUser() user: AuthenticatedUser, @CurrentTenant() tenant: TenantRequestContext, @Body() body: ClassDto) {
    return this.service.createClass(this.context(user, tenant), body);
  }

  @Put("classes/:id")
  @RequirePermissions("ebd:manage")
  updateClass(
    @CurrentUser() user: AuthenticatedUser, @CurrentTenant() tenant: TenantRequestContext,
    @Param("id", ParseUUIDPipe) id: string, @Body() body: ClassDto,
  ) {
    return this.service.updateClass(this.context(user, tenant), id, body);
  }

  @Put("classes/:id/teachers")
  @RequirePermissions("ebd:manage")
  setTeachers(
    @CurrentUser() user: AuthenticatedUser, @CurrentTenant() tenant: TenantRequestContext,
    @Param("id", ParseUUIDPipe) id: string, @Body() body: TeachersDto,
  ) {
    return this.service.setTeachers(this.context(user, tenant), id, body);
  }

  @Get("classes/:id/summary")
  @RequirePermissions("ebd:report")
  @ApiOperation({ summary: "Frequência por aluno da classe no período" })
  classSummary(
    @CurrentUser() user: AuthenticatedUser, @CurrentTenant() tenant: TenantRequestContext,
    @Param("id", ParseUUIDPipe) id: string, @Query() query: PeriodQueryDto,
  ) {
    return this.service.classSummary(this.context(user, tenant), id, query.periodId);
  }

  // ---------------------------------------------------------------- alunos e matrículas
  @Get("members/lookup")
  @RequirePermissions("ebd:lookup-members")
  @ApiOperation({ summary: "Nome e contato mínimo de membros, para vincular alunos" })
  lookupMembers(@CurrentUser() user: AuthenticatedUser, @CurrentTenant() tenant: TenantRequestContext, @Query() query: LookupQueryDto) {
    return this.service.lookupMembers(this.context(user, tenant), query.q);
  }

  @Get("students")
  @RequirePermissions("ebd:read")
  listStudents(@CurrentUser() user: AuthenticatedUser, @CurrentTenant() tenant: TenantRequestContext, @Query() query: StudentsQueryDto) {
    return this.service.listStudents(this.context(user, tenant), query);
  }

  @Get("students/:id")
  @RequirePermissions("ebd:read")
  getStudent(@CurrentUser() user: AuthenticatedUser, @CurrentTenant() tenant: TenantRequestContext, @Param("id", ParseUUIDPipe) id: string) {
    return this.service.getStudent(this.context(user, tenant), id);
  }

  @Post("students")
  @RequirePermissions("ebd:manage")
  createStudent(@CurrentUser() user: AuthenticatedUser, @CurrentTenant() tenant: TenantRequestContext, @Body() body: StudentDto) {
    return this.service.createStudent(this.context(user, tenant), body);
  }

  @Put("students/:id")
  @RequirePermissions("ebd:manage")
  updateStudent(
    @CurrentUser() user: AuthenticatedUser, @CurrentTenant() tenant: TenantRequestContext,
    @Param("id", ParseUUIDPipe) id: string, @Body() body: UpdateStudentDto,
  ) {
    return this.service.updateStudent(this.context(user, tenant), id, body);
  }

  @Get("students/:id/member")
  @RequirePermissions("ebd:edit-member")
  @ApiOperation({ summary: "Dados básicos do membro vinculado ao aluno (nome, nascimento, sexo, telefone, e-mail)" })
  getStudentMember(@CurrentUser() user: AuthenticatedUser, @CurrentTenant() tenant: TenantRequestContext, @Param("id", ParseUUIDPipe) id: string) {
    return this.service.getStudentMember(this.context(user, tenant), id);
  }

  @Put("students/:id/member")
  @RequirePermissions("ebd:edit-member")
  @ApiOperation({
    summary: "Altera os dados básicos do membro vinculado ao aluno",
    description: "Só nome, nascimento, sexo, telefone e e-mail, e só de membros que são alunos da EBD. Auditado como MEMBER_UPDATED (source: ebd).",
  })
  updateStudentMember(
    @CurrentUser() user: AuthenticatedUser, @CurrentTenant() tenant: TenantRequestContext,
    @Param("id", ParseUUIDPipe) id: string, @Body() body: StudentMemberDto,
  ) {
    return this.service.updateStudentMember(this.context(user, tenant), id, body);
  }

  @Get("students/:id/progress")
  @RequirePermissions("ebd:report")
  @ApiOperation({ summary: "Evolução do aluno por período e classe, mais a linha do tempo de presenças" })
  studentProgress(@CurrentUser() user: AuthenticatedUser, @CurrentTenant() tenant: TenantRequestContext, @Param("id", ParseUUIDPipe) id: string) {
    return this.service.studentProgress(this.context(user, tenant), id);
  }

  @Post("enrollments")
  @RequirePermissions("ebd:manage")
  enroll(@CurrentUser() user: AuthenticatedUser, @CurrentTenant() tenant: TenantRequestContext, @Body() body: EnrollmentDto) {
    return this.service.enroll(this.context(user, tenant), body);
  }

  @Post("enrollments/:id/transfer")
  @HttpCode(200)
  @RequirePermissions("ebd:manage")
  transfer(
    @CurrentUser() user: AuthenticatedUser, @CurrentTenant() tenant: TenantRequestContext,
    @Param("id", ParseUUIDPipe) id: string, @Body() body: TransferDto,
  ) {
    return this.service.transfer(this.context(user, tenant), id, body);
  }

  @Post("enrollments/:id/withdraw")
  @HttpCode(200)
  @RequirePermissions("ebd:manage")
  withdraw(
    @CurrentUser() user: AuthenticatedUser, @CurrentTenant() tenant: TenantRequestContext,
    @Param("id", ParseUUIDPipe) id: string, @Body() body: WithdrawDto,
  ) {
    return this.service.withdraw(this.context(user, tenant), id, body.on, body.note ?? null);
  }

  // ---------------------------------------------------------------- aulas e chamada
  @Get("lessons")
  @RequirePermissions("ebd:read")
  listLessons(@CurrentUser() user: AuthenticatedUser, @CurrentTenant() tenant: TenantRequestContext, @Query() query: LessonsQueryDto) {
    return this.service.listLessons(this.context(user, tenant), query);
  }

  @Get("lessons/:id")
  @RequirePermissions("ebd:read")
  @ApiOperation({ summary: "Aula com a lista de chamada" })
  getLesson(@CurrentUser() user: AuthenticatedUser, @CurrentTenant() tenant: TenantRequestContext, @Param("id", ParseUUIDPipe) id: string) {
    return this.service.getLesson(this.context(user, tenant), id);
  }

  @Post("lessons")
  @RequirePermissions("ebd:attendance")
  createLesson(@CurrentUser() user: AuthenticatedUser, @CurrentTenant() tenant: TenantRequestContext, @Body() body: LessonDto) {
    return this.service.createLesson(this.context(user, tenant), body);
  }

  @Put("lessons/:id")
  @RequirePermissions("ebd:attendance")
  updateLesson(
    @CurrentUser() user: AuthenticatedUser, @CurrentTenant() tenant: TenantRequestContext,
    @Param("id", ParseUUIDPipe) id: string, @Body() body: UpdateLessonDto,
  ) {
    return this.service.updateLesson(this.context(user, tenant), id, body);
  }

  @Post("lessons/:id/hold")
  @HttpCode(200)
  @RequirePermissions("ebd:attendance")
  @ApiOperation({ summary: "Marca a aula como realizada (libera a chamada)" })
  holdLesson(@CurrentUser() user: AuthenticatedUser, @CurrentTenant() tenant: TenantRequestContext, @Param("id", ParseUUIDPipe) id: string) {
    return this.service.holdLesson(this.context(user, tenant), id);
  }

  @Post("lessons/:id/cancel")
  @HttpCode(200)
  @RequirePermissions("ebd:attendance")
  cancelLesson(
    @CurrentUser() user: AuthenticatedUser, @CurrentTenant() tenant: TenantRequestContext,
    @Param("id", ParseUUIDPipe) id: string, @Body() body: ReasonDto,
  ) {
    return this.service.cancelLesson(this.context(user, tenant), id, body.reason);
  }

  @Put("lessons/:id/attendance")
  @RequirePermissions("ebd:attendance")
  @ApiOperation({ summary: "Grava a chamada em lote; finalize=true completa os demais como presentes e finaliza" })
  saveAttendance(
    @CurrentUser() user: AuthenticatedUser, @CurrentTenant() tenant: TenantRequestContext,
    @Param("id", ParseUUIDPipe) id: string, @Body() body: AttendanceDto,
  ) {
    return this.service.saveAttendance(this.context(user, tenant), id, body);
  }

  @Get("alerts/absences")
  @RequirePermissions("ebd:report")
  @ApiOperation({ summary: "Alunos com faltas seguidas (padrão: o limiar configurado pela igreja)" })
  absenceAlerts(@CurrentUser() user: AuthenticatedUser, @CurrentTenant() tenant: TenantRequestContext, @Query() query: AlertsQueryDto) {
    return this.service.absenceAlerts(this.context(user, tenant), query.min ? Math.max(1, Number(query.min)) : undefined, query.classId);
  }

  // ---------------------------------------------------------------- ajustes
  @Get("settings")
  @RequirePermissions("ebd:read")
  @ApiOperation({ summary: "Ajustes da EBD na igreja (limiar de faltas seguidas)" })
  getSettings(@CurrentUser() user: AuthenticatedUser, @CurrentTenant() tenant: TenantRequestContext) {
    return this.service.getSettings(this.context(user, tenant));
  }

  @Put("settings")
  @RequirePermissions("ebd:settings")
  updateSettings(@CurrentUser() user: AuthenticatedUser, @CurrentTenant() tenant: TenantRequestContext, @Body() body: EbdSettingsDto) {
    return this.service.updateSettings(this.context(user, tenant), body);
  }

  // ---------------------------------------------------------------- anotações
  @Get("students/:id/notes")
  @RequirePermissions("ebd:read")
  @ApiOperation({ summary: "Anotações visíveis a quem pede (autor, professores da classe ou ebd:notes-read-all)" })
  listNotes(@CurrentUser() user: AuthenticatedUser, @CurrentTenant() tenant: TenantRequestContext, @Param("id", ParseUUIDPipe) id: string) {
    return this.service.listNotes(this.context(user, tenant), id);
  }

  @Post("students/:id/notes")
  @RequirePermissions("ebd:notes")
  createNote(
    @CurrentUser() user: AuthenticatedUser, @CurrentTenant() tenant: TenantRequestContext,
    @Param("id", ParseUUIDPipe) id: string, @Body() body: NoteDto,
  ) {
    return this.service.createNote(this.context(user, tenant), id, body);
  }

  @Put("notes/:id")
  @RequirePermissions("ebd:notes")
  updateNote(
    @CurrentUser() user: AuthenticatedUser, @CurrentTenant() tenant: TenantRequestContext,
    @Param("id", ParseUUIDPipe) id: string, @Body() body: UpdateNoteDto,
  ) {
    return this.service.updateNote(this.context(user, tenant), id, body);
  }

  @Delete("notes/:id")
  @HttpCode(204)
  @RequirePermissions("ebd:notes")
  async removeNote(
    @CurrentUser() user: AuthenticatedUser, @CurrentTenant() tenant: TenantRequestContext,
    @Param("id", ParseUUIDPipe) id: string, @Query() query: VersionQueryDto,
  ) {
    await this.service.removeNote(this.context(user, tenant), id, Number(query.version));
  }
}
