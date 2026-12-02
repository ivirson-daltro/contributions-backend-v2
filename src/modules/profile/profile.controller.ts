import { Body, Controller, Delete, Get, Header, Put, StreamableFile, UploadedFile, UseInterceptors } from "@nestjs/common";
import { FileInterceptor } from "@nestjs/platform-express";
import { ApiBearerAuth, ApiBody, ApiConsumes, ApiHeader, ApiOperation, ApiTags } from "@nestjs/swagger";
import type { SchemaObject } from "@nestjs/swagger/dist/interfaces/open-api-spec.interface";
import { AuthenticatedUser } from "../../common/auth/authenticated-user";
import { CurrentUser } from "../../common/auth/current-user.decorator";
import { CurrentTenant } from "../../common/tenant/current-tenant.decorator";
import { TenantRequestContext } from "../../common/tenant/tenant-context";
import { AVATAR_MAX_BYTES, AvatarFile, AvatarService } from "./avatar.service";
import { UpdateProfileDto } from "./profile.dto";
import { ProfileService } from "./profile.service";

const text = (maxLength: number): SchemaObject => ({ type: "string", nullable: true, maxLength });

/** Sem permissão específica: qualquer pessoa com acesso ativo à igreja edita o próprio perfil */
@ApiTags("profile")
@ApiBearerAuth()
@ApiHeader({ name: "x-tenant-id", required: true })
@Controller("profile")
export class ProfileController {
  constructor(private readonly service: ProfileService, private readonly avatar: AvatarService) {}

  @Get("avatar")
  @Header("Cache-Control", "private, no-store")
  @ApiOperation({ summary: "Foto de perfil do usuário logado (404 AVATAR_NOT_FOUND quando não há)" })
  async getAvatar(@CurrentUser() user: AuthenticatedUser, @CurrentTenant() tenant: TenantRequestContext) {
    const avatar = await this.avatar.get({ tenantId: tenant.tenantId!, userId: user.userId });
    return new StreamableFile(avatar.data, { type: avatar.contentType });
  }

  @Put("avatar")
  @UseInterceptors(FileInterceptor("file", { limits: { fileSize: AVATAR_MAX_BYTES, files: 1 } }))
  @ApiConsumes("multipart/form-data")
  @ApiBody({ schema: { type: "object", required: ["file"], properties: { file: { type: "string", format: "binary" } } } })
  @ApiOperation({ summary: "Envia a foto de perfil (PNG, JPEG ou WebP até 5 MB; salva em 256x256 WebP, sem metadados)" })
  uploadAvatar(
    @CurrentUser() user: AuthenticatedUser,
    @CurrentTenant() tenant: TenantRequestContext,
    @UploadedFile() file: AvatarFile | undefined,
  ) {
    return this.avatar.upload({ tenantId: tenant.tenantId!, userId: user.userId }, file);
  }

  @Delete("avatar")
  @ApiOperation({ summary: "Remove a foto de perfil" })
  removeAvatar(@CurrentUser() user: AuthenticatedUser, @CurrentTenant() tenant: TenantRequestContext) {
    return this.avatar.remove({ tenantId: tenant.tenantId!, userId: user.userId });
  }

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
