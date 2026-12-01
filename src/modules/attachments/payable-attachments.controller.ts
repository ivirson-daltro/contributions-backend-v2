import { Body, Controller, Delete, Get, Header, HttpCode, Param, ParseUUIDPipe, Post } from "@nestjs/common";
import { ApiBearerAuth, ApiBody, ApiHeader, ApiTags } from "@nestjs/swagger";
import { AuthenticatedUser } from "../../common/auth/authenticated-user";
import { CurrentUser } from "../../common/auth/current-user.decorator";
import { RequirePermissions } from "../../common/authorization/require-permissions.decorator";
import { CurrentTenant } from "../../common/tenant/current-tenant.decorator";
import { TenantRequestContext } from "../../common/tenant/tenant-context";
import { PayableAttachmentUploadDto } from "./attachments.dto";
import { AttachmentsService } from "./attachments.service";

@ApiTags("payable-attachments")
@ApiBearerAuth()
@ApiHeader({ name: "x-tenant-id", required: true })
@Controller("payable-attachments")
export class PayableAttachmentsController {
  constructor(private readonly service: AttachmentsService) {}
  @Post("uploads")
  @Header("Cache-Control", "no-store")
  @RequirePermissions("payables:write")
  @ApiBody({ schema: { type: "object", required: ["purpose", "fileName", "mimeType", "sizeBytes"], additionalProperties: false, properties: {
    purpose: { type: "string", enum: ["PAYABLE", "PAYMENT"] }, fileName: { type: "string", maxLength: 200 },
    mimeType: { type: "string", enum: ["application/pdf", "image/png", "image/jpeg", "image/heic", "image/webp"] },
    sizeBytes: { type: "integer", minimum: 1, maximum: 26214400 },
  } } })
  upload(@CurrentUser() user: AuthenticatedUser, @CurrentTenant() tenant: TenantRequestContext, @Body() body: PayableAttachmentUploadDto) {
    return this.service.createUpload(tenant.tenantId!, user.userId, body);
  }
  @Get(":id/url")
  @Header("Cache-Control", "no-store")
  @RequirePermissions("payables:read")
  url(@CurrentUser() user: AuthenticatedUser, @CurrentTenant() tenant: TenantRequestContext, @Param("id", ParseUUIDPipe) id: string) {
    return this.service.getPayableUrl(tenant.tenantId!, user.userId, id);
  }
  @Delete(":id")
  @HttpCode(204)
  @RequirePermissions("payables:write")
  remove(@CurrentUser() user: AuthenticatedUser, @CurrentTenant() tenant: TenantRequestContext, @Param("id", ParseUUIDPipe) id: string) {
    return this.service.removePayableAttachment(tenant.tenantId!, user.userId, id);
  }
}
