import { Body, Controller, Get, Headers, Param, Post, Put, Query } from "@nestjs/common";
import { ApiBearerAuth, ApiBody, ApiOperation, ApiTags } from "@nestjs/swagger";
import { AuthenticatedUser } from "../../common/auth/authenticated-user";
import { CurrentUser } from "../../common/auth/current-user.decorator";
import { Public } from "../../common/auth/public.decorator";
import {
  SkipMfa,
  TenantOptional,
} from "../../common/tenant/tenant-optional.decorator";
import {
  AdminParamsDto,
  ChangeAdminAccessDto,
  CreateTenantDto,
  InvitationParamsDto,
  InviteGlobalAdminDto,
  IssueAdminInvitationDto,
  PlatformAuditQueryDto,
  SetTenantStatusDto,
  TENANT_STATUSES,
  TenantParamsDto,
} from "./platform.dto";
import { PlatformService } from "./platform.service";

@ApiTags("platform")
@Controller("platform")
export class PlatformController {
  constructor(private readonly platformService: PlatformService) {}

  @Get("tenants")
  @ApiBearerAuth()
  @TenantOptional()
  @SkipMfa()
  @ApiOperation({ summary: "Lista igrejas da plataforma" })
  listTenants(@CurrentUser() user: AuthenticatedUser) {
    return this.platformService.listTenants(user);
  }

  @Post("tenants")
  @ApiBearerAuth()
  @TenantOptional()
  @SkipMfa()
  @ApiOperation({
    summary: "Cria uma igreja e emite o primeiro convite de TENANT_ADMIN",
  })
  createTenant(
    @CurrentUser() user: AuthenticatedUser,
    @Body() payload: CreateTenantDto,
  ) {
    return this.platformService.createTenant(user, payload);
  }

  @Post("tenants/:id/admin-invitations")
  @ApiBearerAuth()
  @TenantOptional()
  @SkipMfa()
  @ApiOperation({
    summary:
      "Emite novo convite de TENANT_ADMIN para igreja sem administrador ativo",
  })
  @ApiBody({ type: IssueAdminInvitationDto })
  issueAdminInvitation(
    @CurrentUser() user: AuthenticatedUser,
    @Param("id") tenantId: string,
    @Body() payload: IssueAdminInvitationDto,
  ) {
    return this.platformService.issueAdminInvitation(user, tenantId, payload);
  }

  @Get("tenants/:id")
  @ApiBearerAuth()
  @TenantOptional()
  @SkipMfa()
  @ApiOperation({ summary: "Detalhe da igreja: metadados, uso, convite pendente e histórico (sem dados internos)" })
  getTenant(@CurrentUser() user: AuthenticatedUser, @Param() params: TenantParamsDto) {
    return this.platformService.getTenant(user, params.id);
  }

  @Put("tenants/:id/status")
  @ApiBearerAuth()
  @TenantOptional()
  @SkipMfa()
  @ApiOperation({ summary: "Altera o status da igreja (cancelamento é irreversível)" })
  @ApiBody({ schema: { type: "object", required: ["status", "reason"], additionalProperties: false, properties: {
    status: { type: "string", enum: [...TENANT_STATUSES] },
    reason: { type: "string", minLength: 5, maxLength: 2000 },
  } } })
  setTenantStatus(
    @CurrentUser() user: AuthenticatedUser,
    @Param() params: TenantParamsDto,
    @Body() body: SetTenantStatusDto,
  ) {
    return this.platformService.setTenantStatus(user, params.id, body);
  }

  @Post("tenants/:id/admin-invitations/:invitationId/revoke")
  @ApiBearerAuth()
  @TenantOptional()
  @SkipMfa()
  @ApiOperation({ summary: "Revoga o convite de administrador pendente emitido pela plataforma" })
  revokeAdminInvitation(@CurrentUser() user: AuthenticatedUser, @Param() params: InvitationParamsDto) {
    return this.platformService.revokeAdminInvitation(user, params.id, params.invitationId);
  }

  @Get("admins")
  @ApiBearerAuth()
  @TenantOptional()
  @SkipMfa()
  @ApiOperation({ summary: "Administradores globais" })
  listAdmins(@CurrentUser() user: AuthenticatedUser) {
    return this.platformService.listAdmins(user);
  }

  @Post("admins")
  @ApiBearerAuth()
  @TenantOptional()
  @SkipMfa()
  @ApiOperation({ summary: "Convida um administrador global (e-mail para definir a senha; MFA no primeiro acesso)" })
  @ApiBody({ schema: { type: "object", required: ["name", "email"], additionalProperties: false, properties: {
    name: { type: "string", minLength: 2, maxLength: 120 },
    email: { type: "string", format: "email" },
  } } })
  inviteAdmin(
    @CurrentUser() user: AuthenticatedUser,
    @Body() body: InviteGlobalAdminDto,
    @Headers("origin") origin?: string,
  ) {
    return this.platformService.inviteAdmin(user, body, origin);
  }

  @Put("admins/:userId/access")
  @ApiBearerAuth()
  @TenantOptional()
  @SkipMfa()
  @ApiOperation({ summary: "Suspende, reativa ou remove um administrador global (com motivo)" })
  @ApiBody({ schema: { type: "object", required: ["action", "reason"], additionalProperties: false, properties: {
    action: { type: "string", enum: ["SUSPEND", "REACTIVATE", "REMOVE"] },
    reason: { type: "string", minLength: 5, maxLength: 2000 },
  } } })
  changeAdminAccess(
    @CurrentUser() user: AuthenticatedUser,
    @Param() params: AdminParamsDto,
    @Body() body: ChangeAdminAccessDto,
  ) {
    return this.platformService.changeAdminAccess(user, params.userId, body);
  }

  @Get("audit")
  @ApiBearerAuth()
  @TenantOptional()
  @SkipMfa()
  @ApiOperation({ summary: "Auditoria da plataforma (ações administrativas globais, sem dados internos)" })
  audit(@CurrentUser() user: AuthenticatedUser, @Query() query: PlatformAuditQueryDto) {
    return this.platformService.audit(user, query);
  }

  @Get("public/tenants/by-slug/:slug")
  @Public()
  @ApiOperation({ summary: "Resolve uma igreja pelo slug" })
  getTenantBySlug(@Param("slug") slug: string) {
    return this.platformService.findTenantBySlug(slug);
  }
}
