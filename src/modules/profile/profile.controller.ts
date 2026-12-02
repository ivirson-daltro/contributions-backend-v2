import { Body, Controller, Get, Put } from "@nestjs/common";
import { ApiBearerAuth, ApiBody, ApiHeader, ApiOperation, ApiTags } from "@nestjs/swagger";
import type { SchemaObject } from "@nestjs/swagger/dist/interfaces/open-api-spec.interface";
import { AuthenticatedUser } from "../../common/auth/authenticated-user";
import { CurrentUser } from "../../common/auth/current-user.decorator";
import { CurrentTenant } from "../../common/tenant/current-tenant.decorator";
import { TenantRequestContext } from "../../common/tenant/tenant-context";
import { UpdateProfileDto } from "./profile.dto";
import { ProfileService } from "./profile.service";

const text = (maxLength: number): SchemaObject => ({ type: "string", nullable: true, maxLength });

/** Sem permissão específica: qualquer pessoa com acesso ativo à igreja edita o próprio perfil */
@ApiTags("profile")
@ApiBearerAuth()
@ApiHeader({ name: "x-tenant-id", required: true })
@Controller("profile")
export class ProfileController {
  constructor(private readonly service: ProfileService) {}

  @Get()
  @ApiOperation({ summary: "Perfil do usuário logado: nome de exibição e contato do membro vinculado" })
  get(@CurrentUser() user: AuthenticatedUser, @CurrentTenant() tenant: TenantRequestContext) {
    return this.service.get(tenant.tenantId!, tenant.membershipId!, user);
  }

  @Put()
  @ApiOperation({ summary: "Atualiza o próprio perfil (tipo e situação do membro não mudam por aqui)" })
  @ApiBody({ schema: { type: "object", required: ["displayName"], additionalProperties: false, properties: {
    displayName: { type: "string", minLength: 2, maxLength: 120 },
    contact: { type: "object", additionalProperties: false, properties: {
      email: { type: "string", format: "email", nullable: true },
      phone: text(40), zipCode: text(20), street: text(200), number: text(30),
      complement: text(120), neighborhood: text(120), city: text(120), state: text(40),
    } },
  } } })
  update(
    @CurrentUser() user: AuthenticatedUser,
    @CurrentTenant() tenant: TenantRequestContext,
    @Body() body: UpdateProfileDto,
  ) {
    return this.service.update(tenant.tenantId!, tenant.membershipId!, user, body);
  }
}
