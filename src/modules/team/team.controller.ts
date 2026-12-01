import { Body, Controller, Get, HttpCode, Param, Post, Put } from "@nestjs/common";
import { ApiBearerAuth, ApiBody, ApiHeader, ApiOperation, ApiParam, ApiTags } from "@nestjs/swagger";
import type { SchemaObject } from "@nestjs/swagger/dist/interfaces/open-api-spec.interface";
import { AuthenticatedUser } from "../../common/auth/authenticated-user";
import { CurrentUser } from "../../common/auth/current-user.decorator";
import { RequirePermissions } from "../../common/authorization/require-permissions.decorator";
import { CurrentTenant } from "../../common/tenant/current-tenant.decorator";
import { TenantRequestContext } from "../../common/tenant/tenant-context";
import {
  CreateInvitationDto, IdParamDto, LinkMemberDto, TEAM_ROLES, UpdateRolesDto, UpdateStatusDto,
} from "./team.dto";
import { TeamService } from "./team.service";

const rolesSchema: SchemaObject = { type: "array", minItems: 1, items: { type: "string", enum: [...TEAM_ROLES] } };
const reasonSchema: SchemaObject = { type: "string", minLength: 5, maxLength: 2000 };

@ApiTags("team")
@ApiBearerAuth()
@ApiHeader({ name: "x-tenant-id", required: true })
@Controller("team")
export class TeamController {
  constructor(private readonly service: TeamService) {}

  @Get()
  @RequirePermissions("users:manage")
  @ApiOperation({ summary: "Usuários com acesso à igreja e convites ainda não aceitos" })
  overview(@CurrentUser() user: AuthenticatedUser, @CurrentTenant() tenant: TenantRequestContext) {
    return this.service.overview(tenant.tenantId!, user.userId);
  }

  @Post("invitations")
  @RequirePermissions("users:manage")
  @ApiOperation({ summary: "Gera um convite de uso único (o link é devolvido uma única vez)" })
  @ApiBody({ schema: { type: "object", required: ["email", "roles"], properties: {
    email: { type: "string", format: "email" },
    name: { type: "string", nullable: true, maxLength: 120 },
    roles: rolesSchema,
    memberId: { type: "string", format: "uuid", nullable: true },
  }, additionalProperties: false } })
  createInvitation(
    @CurrentUser() user: AuthenticatedUser, @CurrentTenant() tenant: TenantRequestContext,
    @Body() body: CreateInvitationDto,
  ) {
    return this.service.createInvitation(tenant.tenantId!, user.userId, body);
  }

  @Post("invitations/:id/resend")
  @HttpCode(200)
  @RequirePermissions("users:manage")
  @ApiOperation({ summary: "Gera um novo link e invalida o anterior; renova a validade" })
  @ApiParam({ name: "id", format: "uuid" })
  resendInvitation(
    @CurrentUser() user: AuthenticatedUser, @CurrentTenant() tenant: TenantRequestContext,
    @Param() params: IdParamDto,
  ) {
    return this.service.resendInvitation(tenant.tenantId!, user.userId, params.id);
  }

  @Post("invitations/:id/revoke")
  @HttpCode(200)
  @RequirePermissions("users:manage")
  @ApiOperation({ summary: "Revoga um convite pendente ou expirado" })
  @ApiParam({ name: "id", format: "uuid" })
  revokeInvitation(
    @CurrentUser() user: AuthenticatedUser, @CurrentTenant() tenant: TenantRequestContext,
    @Param() params: IdParamDto,
  ) {
    return this.service.revokeInvitation(tenant.tenantId!, user.userId, params.id);
  }

  @Put("users/:id/roles")
  @RequirePermissions("users:manage")
  @ApiOperation({ summary: "Substitui os perfis de outro usuário (motivo obrigatório)" })
  @ApiParam({ name: "id", format: "uuid", description: "Id da associação" })
  @ApiBody({ schema: { type: "object", required: ["roles", "reason"], properties: {
    roles: rolesSchema, reason: reasonSchema,
  }, additionalProperties: false } })
  updateRoles(
    @CurrentUser() user: AuthenticatedUser, @CurrentTenant() tenant: TenantRequestContext,
    @Param() params: IdParamDto, @Body() body: UpdateRolesDto,
  ) {
    return this.service.updateRoles(tenant.tenantId!, user.userId, params.id, body);
  }

  @Put("users/:id/status")
  @RequirePermissions("users:manage")
  @ApiOperation({ summary: "Ativa, suspende ou remove o acesso de outro usuário (motivo obrigatório)" })
  @ApiParam({ name: "id", format: "uuid", description: "Id da associação" })
  @ApiBody({ schema: { type: "object", required: ["status", "reason"], properties: {
    status: { type: "string", enum: ["ACTIVE", "SUSPENDED", "REMOVED"] }, reason: reasonSchema,
  }, additionalProperties: false } })
  updateStatus(
    @CurrentUser() user: AuthenticatedUser, @CurrentTenant() tenant: TenantRequestContext,
    @Param() params: IdParamDto, @Body() body: UpdateStatusDto,
  ) {
    return this.service.updateStatus(tenant.tenantId!, user.userId, params.id, body);
  }

  @Put("users/:id/member")
  @RequirePermissions("users:manage")
  @ApiOperation({ summary: "Vincula (ou desvincula, com null) o cadastro de membro do usuário" })
  @ApiParam({ name: "id", format: "uuid", description: "Id da associação" })
  @ApiBody({ schema: { type: "object", required: ["memberId"], properties: {
    memberId: { type: "string", format: "uuid", nullable: true },
  }, additionalProperties: false } })
  linkMember(
    @CurrentUser() user: AuthenticatedUser, @CurrentTenant() tenant: TenantRequestContext,
    @Param() params: IdParamDto, @Body() body: LinkMemberDto,
  ) {
    return this.service.linkMember(tenant.tenantId!, user.userId, params.id, body);
  }
}
