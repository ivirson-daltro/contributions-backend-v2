import { Body, Controller, Delete, Get, Header, HttpCode, Param, ParseUUIDPipe, Post } from "@nestjs/common";
import { ApiBearerAuth, ApiBody, ApiHeader, ApiOperation, ApiTags } from "@nestjs/swagger";
import { AuthenticatedUser } from "../../common/auth/authenticated-user";
import { CurrentUser } from "../../common/auth/current-user.decorator";
import { RequirePermissions } from "../../common/authorization/require-permissions.decorator";
import { CurrentTenant } from "../../common/tenant/current-tenant.decorator";
import { TenantRequestContext } from "../../common/tenant/tenant-context";
import { AttachmentUploadDto } from "./attachments.dto";
import { AttachmentsService } from "./attachments.service";

@ApiTags("attachments")
@ApiBearerAuth()
@ApiHeader({ name: "x-tenant-id", required: true })
@Controller("attachments")
export class AttachmentsController {
  constructor(private readonly service: AttachmentsService) {}

  @Post("uploads")
  @Header("Cache-Control", "no-store")
  @RequirePermissions("expenses:write")
  @ApiOperation({ summary: "Cria URL de upload para comprovante de despesa" })
  @ApiBody({ schema: { type: "object", required: ["purpose", "fileName", "mimeType", "sizeBytes"], properties: {
    purpose: { type: "string", enum: ["EXPENSE"] },
    fileName: { type: "string", example: "comprovante.pdf" },
    mimeType: { type: "string", enum: ["application/pdf", "image/png", "image/jpeg", "image/heic", "image/webp"] },
    sizeBytes: { type: "integer", minimum: 1 },
  }, additionalProperties: false } })
  upload(@CurrentUser() user: AuthenticatedUser, @CurrentTenant() tenant: TenantRequestContext, @Body() body: AttachmentUploadDto) {
    return this.service.createUpload(tenant.tenantId!, user.userId, body);
  }

  @Get(":id/url")
  @Header("Cache-Control", "no-store")
  @RequirePermissions("expenses:read")
  @ApiOperation({ summary: "Gera URL temporária de um comprovante de despesa" })
  url(@CurrentUser() user: AuthenticatedUser, @CurrentTenant() tenant: TenantRequestContext, @Param("id", ParseUUIDPipe) id: string) {
    return this.service.getUrl(tenant.tenantId!, user.userId, id);
  }

  @Delete(":id")
  @HttpCode(204)
  @RequirePermissions("expenses:write")
  @ApiOperation({ summary: "Remove um comprovante ou cancela um upload pendente" })
  remove(@CurrentUser() user: AuthenticatedUser, @CurrentTenant() tenant: TenantRequestContext, @Param("id", ParseUUIDPipe) id: string) {
    return this.service.remove(tenant.tenantId!, user.userId, id);
  }
}
