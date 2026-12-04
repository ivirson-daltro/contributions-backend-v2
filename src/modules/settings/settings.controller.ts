import { Body, Controller, DefaultValuePipe, Delete, Get, Header, HttpCode, ParseBoolPipe, ParseEnumPipe, Post, Put, Query, StreamableFile, UploadedFile, UseInterceptors } from "@nestjs/common";
import { FileInterceptor } from "@nestjs/platform-express";
import { ApiBearerAuth, ApiBody, ApiConflictResponse, ApiConsumes, ApiHeader, ApiOkResponse, ApiOperation, ApiProduces, ApiQuery, ApiTags } from "@nestjs/swagger";
import { AuthenticatedUser } from "../../common/auth/authenticated-user";
import { CurrentUser } from "../../common/auth/current-user.decorator";
import { RequirePermissions } from "../../common/authorization/require-permissions.decorator";
import { CurrentTenant } from "../../common/tenant/current-tenant.decorator";
import { TenantRequestContext } from "../../common/tenant/tenant-context";
import { CancelRequestDto, TenantExportQueryDto, TenantSettingsDto, TenantUpdateDto } from "../tenant/tenant.dto";
import { TenantExportService } from "../tenant/tenant-export.service";
import { SettingsService } from "./settings.service";
import { RoleAccessDto } from "./role-access.dto";
import { LogoService, LogoTheme } from "./logo.service";

const XLSX_MIME = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

@ApiTags("settings")
@ApiBearerAuth()
@ApiHeader({ name: "x-tenant-id", required: true })
@Controller("tenant")
export class SettingsController {
  constructor(
    private readonly service: SettingsService,
    private readonly logo: LogoService,
    private readonly exports: TenantExportService,
  ) {}

  @Get("logo")
  @Header("Cache-Control", "private, no-store")
  @ApiOperation({ summary: "Obtém a logo privada da igreja" })
  @ApiQuery({ name: "theme", required: false, enum: LogoTheme })
  @ApiQuery({ name: "fallback", required: false, type: Boolean })
  async getLogo(
    @CurrentUser() user: AuthenticatedUser, @CurrentTenant() tenant: TenantRequestContext,
    @Query("theme", new DefaultValuePipe(LogoTheme.Light), new ParseEnumPipe(LogoTheme)) theme: LogoTheme,
    @Query("fallback", new DefaultValuePipe(true), new ParseBoolPipe()) fallback: boolean,
  ) {
    const logo = await this.logo.get(tenant.tenantId!, user.userId, theme, fallback);
    return new StreamableFile(logo.data, { type: logo.contentType });
  }

  @Put("logo")
  @RequirePermissions("tenant-settings:write")
  @UseInterceptors(FileInterceptor("file", { limits: { fileSize: 2_097_152, files: 1 } }))
  @ApiConsumes("multipart/form-data")
  @ApiBody({ schema: { type: "object", required: ["file"], properties: { file: { type: "string", format: "binary" } } } })
  @ApiOperation({ summary: "Atualiza a logo da igreja" })
  @ApiQuery({ name: "theme", required: false, enum: LogoTheme })
  uploadLogo(
    @CurrentUser() user: AuthenticatedUser, @CurrentTenant() tenant: TenantRequestContext,
    @UploadedFile() file: { buffer: Buffer; size: number; mimetype: string } | undefined,
    @Query("theme", new DefaultValuePipe(LogoTheme.Light), new ParseEnumPipe(LogoTheme)) theme: LogoTheme,
  ) {
    return this.logo.upload(tenant.tenantId!, user.userId, theme, file);
  }

  @Get("export")
  @RequirePermissions("data:export")
  @Header("Cache-Control", "no-store")
  @ApiOperation({
    summary: "Exporta os cadastros e históricos da igreja em Excel (.xlsx)",
    description:
      "Uma aba por entidade (membros, contribuições, despesas, contas a pagar, parcelas e pagamentos, fechamentos, saldo em mãos, depósitos e saques, cadastros auxiliares). Com includeMembers=false, a aba de membros e o nome do membro nas contribuições são omitidos.",
  })
  @ApiQuery({ name: "includeMembers", required: false, enum: ["true", "false"], description: "Padrão: true." })
  @ApiProduces(XLSX_MIME)
  @ApiOkResponse({ description: "Planilha gerada diretamente.", schema: { type: "string", format: "binary" } })
  async exportData(
    @CurrentUser() user: AuthenticatedUser, @CurrentTenant() tenant: TenantRequestContext,
    @Query() query: TenantExportQueryDto,
  ): Promise<StreamableFile> {
    const file = await this.exports.generate(tenant.tenantId!, user, { includeMembers: query.includeMembers });
    return new StreamableFile(file.buffer, { type: XLSX_MIME, disposition: `attachment; filename="${file.filename}"` });
  }

  @Get()
  @RequirePermissions("tenant-settings:write")
  @ApiOperation({ summary: "Consulta dados da igreja" })
  getTenant(@CurrentUser() user: AuthenticatedUser, @CurrentTenant() tenant: TenantRequestContext) {
    return this.service.getTenant(tenant.tenantId!, user.userId);
  }

  @Put()
  @RequirePermissions("tenant-settings:write")
  @ApiOperation({ summary: "Atualiza dados da igreja" })
  @ApiBody({ schema: { type: "object", properties: {
    name: { type: "string", minLength: 2, maxLength: 120 },
    document: { type: "string", maxLength: 50, nullable: true },
    timezone: { type: "string", example: "America/Sao_Paulo" },
  }, additionalProperties: false } })
  updateTenant(@CurrentUser() user: AuthenticatedUser, @CurrentTenant() tenant: TenantRequestContext, @Body() body: TenantUpdateDto) {
    return this.service.updateTenant(tenant.tenantId!, user.userId, body);
  }

  @Get("role-access")
  @RequirePermissions("tenant-settings:write")
  @ApiOperation({
    summary: "Acesso dos perfis nesta igreja",
    description: "Nível por perfil e módulo (NONE, READ, WRITE) em vigor e o padrão do sistema. O administrador da igreja tem sempre acesso total e não aparece na matriz.",
  })
  getRoleAccess(@CurrentUser() user: AuthenticatedUser, @CurrentTenant() tenant: TenantRequestContext) {
    return this.service.getRoleAccess(tenant.tenantId!, user.userId);
  }

  @Put("role-access")
  @RequirePermissions("tenant-settings:write")
  @ApiOperation({
    summary: "Ajusta o acesso dos perfis nesta igreja",
    description: "Envie a matriz (perfil → módulo → nível). O que for igual ao padrão ou omitido volta ao padrão. Módulos só de consulta (dashboard, fees, audit) não aceitam WRITE.",
  })
  @ApiBody({ schema: { type: "object", required: ["access"], additionalProperties: false, properties: {
    access: { type: "object", example: { SECRETARY: { contributions: "NONE", ebd: "READ" }, FISCAL: { members: "READ" } } },
  } } })
  updateRoleAccess(@CurrentUser() user: AuthenticatedUser, @CurrentTenant() tenant: TenantRequestContext, @Body() body: RoleAccessDto) {
    return this.service.updateRoleAccess(tenant.tenantId!, user.userId, body);
  }

  @Post("cancel-request")
  @HttpCode(200)
  @RequirePermissions("tenant-settings:write")
  @ApiOperation({
    summary: "Registra o pedido de cancelamento da igreja",
    description: "Grava o pedido no cadastro da igreja (data, motivo e quem pediu). A plataforma vê o pedido na grade de igrejas; o cancelamento em si é feito depois pela plataforma.",
  })
  @ApiBody({ schema: { type: "object", required: ["reason"], additionalProperties: false, properties: {
    reason: { type: "string", minLength: 5, maxLength: 500 },
  } } })
  @ApiConflictResponse({ description: "CANCEL_ALREADY_REQUESTED: já existe pedido registrado." })
  requestCancellation(@CurrentUser() user: AuthenticatedUser, @CurrentTenant() tenant: TenantRequestContext, @Body() body: CancelRequestDto) {
    return this.service.requestCancellation(tenant.tenantId!, user.userId, body);
  }

  @Delete("cancel-request")
  @RequirePermissions("tenant-settings:write")
  @ApiOperation({ summary: "Retira o pedido de cancelamento da igreja" })
  @ApiConflictResponse({ description: "CANCEL_NOT_REQUESTED: não há pedido registrado." })
  withdrawCancellation(@CurrentUser() user: AuthenticatedUser, @CurrentTenant() tenant: TenantRequestContext) {
    return this.service.withdrawCancellation(tenant.tenantId!, user.userId);
  }

  @Get("settings")
  @RequirePermissions("tenant-settings:write")
  @ApiOperation({ summary: "Consulta preferências da igreja" })
  getPreferences(@CurrentUser() user: AuthenticatedUser, @CurrentTenant() tenant: TenantRequestContext) {
    return this.service.getPreferences(tenant.tenantId!, user.userId);
  }

  @Put("settings")
  @RequirePermissions("tenant-settings:write")
  @ApiOperation({ summary: "Atualiza preferências da igreja" })
  @ApiBody({ schema: { type: "object", additionalProperties: false, properties: {
    weekStartsOn: { type: "integer", minimum: 0, maximum: 6 },
    allowFutureDates: { type: "boolean" },
    payableWindowDays: { type: "integer", minimum: 0, maximum: 60 },
    payableAlertDays: { type: "integer", minimum: 0, maximum: 30 },
    requirePaymentReceipt: { type: "boolean" },
    attachmentMaxMb: { type: "integer", minimum: 1, maximum: 25 },
    attachmentMaxFiles: { type: "integer", minimum: 1, maximum: 20 },
    requireMfaRoles: { type: "array", items: { type: "string", enum: ["TENANT_ADMIN", "TREASURER"] } },
    cascadeReopen: { type: "boolean" },
  } } })
  updatePreferences(@CurrentUser() user: AuthenticatedUser, @CurrentTenant() tenant: TenantRequestContext, @Body() body: TenantSettingsDto) {
    return this.service.updatePreferences(tenant.tenantId!, user.userId, body);
  }
}
