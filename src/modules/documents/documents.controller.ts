import { Body, Controller, Delete, Get, Header, HttpCode, Param, ParseUUIDPipe, Post, Put, Query } from "@nestjs/common";
import { ApiBearerAuth, ApiHeader, ApiOperation, ApiTags } from "@nestjs/swagger";
import { AuthenticatedUser } from "../../common/auth/authenticated-user";
import { CurrentUser } from "../../common/auth/current-user.decorator";
import { RequirePermissions } from "../../common/authorization/require-permissions.decorator";
import { CurrentTenant } from "../../common/tenant/current-tenant.decorator";
import { TenantRequestContext } from "../../common/tenant/tenant-context";
import {
  CreateMinuteDto, DocumentFilesQueryDto, DocumentTextQueryDto, DocumentUploadDto, MinuteVersionDto, MinuteVersionQueryDto, MinutesQueryDto,
  MinutesSearchDto,
  UpdateMinuteDto,
} from "./documents.dto";
import { DocumentsService } from "./documents.service";

/** F23 — Documentos: atas de assembleia. Rotas fixas (minutes, uploads) vêm antes das com :fileId. */
@ApiTags("documents")
@ApiBearerAuth()
@ApiHeader({ name: "x-tenant-id", required: true })
@Controller("documents")
export class DocumentsController {
  constructor(private readonly service: DocumentsService) {}

  private context(user: AuthenticatedUser, tenant: TenantRequestContext) {
    return { tenantId: tenant.tenantId!, userId: user.userId };
  }

  @Get("minutes/search")
  @RequirePermissions("documents:read")
  @ApiOperation({ summary: "Busca nas atas confirmadas (acento, caixa e plural não importam; tolera erro de leitura)" })
  search(@CurrentUser() user: AuthenticatedUser, @CurrentTenant() tenant: TenantRequestContext, @Query() query: MinutesSearchDto) {
    return this.service.search(this.context(user, tenant), query);
  }

  @Get("minutes")
  @RequirePermissions("documents:read")
  @ApiOperation({ summary: "Lista as atas confirmadas" })
  listMinutes(@CurrentUser() user: AuthenticatedUser, @CurrentTenant() tenant: TenantRequestContext, @Query() query: MinutesQueryDto) {
    return this.service.listMinutes(this.context(user, tenant), query);
  }

  @Get("minutes/:id")
  @RequirePermissions("documents:read")
  @ApiOperation({ summary: "Ata com o texto por página" })
  getMinute(@CurrentUser() user: AuthenticatedUser, @CurrentTenant() tenant: TenantRequestContext, @Param("id", ParseUUIDPipe) id: string) {
    return this.service.getMinute(this.context(user, tenant), id);
  }

  @Put("minutes/:id")
  @RequirePermissions("documents:write")
  @ApiOperation({ summary: "Edita a ata (versão otimista); confirm=true confirma um rascunho" })
  updateMinute(
    @CurrentUser() user: AuthenticatedUser, @CurrentTenant() tenant: TenantRequestContext,
    @Param("id", ParseUUIDPipe) id: string, @Body() body: UpdateMinuteDto,
  ) {
    return this.service.updateMinute(this.context(user, tenant), id, body);
  }

  @Post("minutes/:id/confirm")
  @HttpCode(200)
  @RequirePermissions("documents:write")
  @ApiOperation({ summary: "Confirma a ata (DRAFT → CONFIRMED); só atas confirmadas aparecem na lista e na busca" })
  confirmMinute(
    @CurrentUser() user: AuthenticatedUser, @CurrentTenant() tenant: TenantRequestContext,
    @Param("id", ParseUUIDPipe) id: string, @Body() body: MinuteVersionDto,
  ) {
    return this.service.confirmMinute(this.context(user, tenant), id, body.version);
  }

  @Delete("minutes/:id")
  @HttpCode(204)
  @RequirePermissions("documents:write")
  @ApiOperation({ summary: "Remove a ata (lógico)" })
  async removeMinute(
    @CurrentUser() user: AuthenticatedUser, @CurrentTenant() tenant: TenantRequestContext,
    @Param("id", ParseUUIDPipe) id: string, @Query() query: MinuteVersionQueryDto,
  ) {
    await this.service.removeMinute(this.context(user, tenant), id, Number(query.version));
  }

  @Post("uploads")
  @Header("Cache-Control", "no-store")
  @RequirePermissions("documents:write")
  @ApiOperation({ summary: "Cria URL de envio de documento (PDF ou imagem, até 50 MB)" })
  upload(@CurrentUser() user: AuthenticatedUser, @CurrentTenant() tenant: TenantRequestContext, @Body() body: DocumentUploadDto) {
    return this.service.createUpload(this.context(user, tenant), body);
  }

  @Get()
  @RequirePermissions("documents:read")
  @ApiOperation({ summary: "Arquivos enviados, com a contagem de atas" })
  listFiles(@CurrentUser() user: AuthenticatedUser, @CurrentTenant() tenant: TenantRequestContext, @Query() query: DocumentFilesQueryDto) {
    return this.service.listFiles(this.context(user, tenant), query);
  }

  @Get(":fileId")
  @RequirePermissions("documents:read")
  @ApiOperation({ summary: "Arquivo com as atas cadastradas nele (inclui rascunhos)" })
  getFile(@CurrentUser() user: AuthenticatedUser, @CurrentTenant() tenant: TenantRequestContext, @Param("fileId", ParseUUIDPipe) fileId: string) {
    return this.service.getFile(this.context(user, tenant), fileId);
  }

  @Post(":fileId/confirm")
  @HttpCode(200)
  @RequirePermissions("documents:write")
  @ApiOperation({ summary: "Confere o arquivo enviado (assinatura, tamanho, páginas e duplicidade)" })
  confirm(@CurrentUser() user: AuthenticatedUser, @CurrentTenant() tenant: TenantRequestContext, @Param("fileId", ParseUUIDPipe) fileId: string) {
    return this.service.confirmUpload(this.context(user, tenant), fileId);
  }

  @Get(":fileId/url")
  @Header("Cache-Control", "no-store")
  @RequirePermissions("documents:read")
  @ApiOperation({ summary: "URL temporária (15 min) do arquivo original" })
  url(@CurrentUser() user: AuthenticatedUser, @CurrentTenant() tenant: TenantRequestContext, @Param("fileId", ParseUUIDPipe) fileId: string) {
    return this.service.fileUrl(this.context(user, tenant), fileId);
  }

  @Get(":fileId/text")
  @Header("Cache-Control", "no-store")
  @RequirePermissions("documents:write")
  @ApiOperation({ summary: "Texto das páginas do PDF (camada de texto, sem IA); página digitalizada vem vazia" })
  text(
    @CurrentUser() user: AuthenticatedUser, @CurrentTenant() tenant: TenantRequestContext,
    @Param("fileId", ParseUUIDPipe) fileId: string, @Query() query: DocumentTextQueryDto,
  ) {
    const from = Number(query.from);
    return this.service.fileText(this.context(user, tenant), fileId, from, Number(query.to ?? from));
  }

  @Post(":fileId/minutes")
  @RequirePermissions("documents:write")
  @ApiOperation({ summary: "Cadastra uma ata manualmente no arquivo" })
  createMinute(
    @CurrentUser() user: AuthenticatedUser, @CurrentTenant() tenant: TenantRequestContext,
    @Param("fileId", ParseUUIDPipe) fileId: string, @Body() body: CreateMinuteDto,
  ) {
    return this.service.createMinute(this.context(user, tenant), fileId, body);
  }

  @Delete(":fileId")
  @HttpCode(204)
  @RequirePermissions("documents:write")
  @ApiOperation({ summary: "Remove o arquivo (lógico); as atas dele saem da lista e da busca" })
  async remove(@CurrentUser() user: AuthenticatedUser, @CurrentTenant() tenant: TenantRequestContext, @Param("fileId", ParseUUIDPipe) fileId: string) {
    await this.service.removeFile(this.context(user, tenant), fileId);
  }
}
