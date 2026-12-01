import { Body, Controller, Get, Headers, HttpCode, Param, ParseUUIDPipe, Post, Put, Query } from "@nestjs/common";
import { ApiBearerAuth, ApiBody, ApiHeader, ApiOperation, ApiQuery, ApiTags } from "@nestjs/swagger";
import type { SchemaObject } from "@nestjs/swagger/dist/interfaces/open-api-spec.interface";
import { AuthenticatedUser } from "../../common/auth/authenticated-user";
import { CurrentUser } from "../../common/auth/current-user.decorator";
import { RequirePermissions } from "../../common/authorization/require-permissions.decorator";
import { CurrentTenant } from "../../common/tenant/current-tenant.decorator";
import { TenantRequestContext } from "../../common/tenant/tenant-context";
import { CreatePayableDto, CreatePaymentDto, OccurrenceQueryDto, PayablePreviewDto, PayableQueryDto, PayableReasonDto, PayableStateDto, PaymentQueryDto, UpdatePayableDto } from "./payables.dto";
import { PayablesService } from "./payables.service";

const payableProperties: NonNullable<SchemaObject["properties"]> = {
  description: { type: "string", maxLength: 500 }, categoryId: { type: "string", format: "uuid" },
  amount: { type: "string", nullable: true, example: "315.50" }, type: { type: "string", enum: ["MONTHLY", "ONCE"] },
  dueDay: { type: "integer", minimum: 1, maximum: 31, nullable: true },
  dueDate: { type: "string", format: "date", nullable: true }, startDate: { type: "string", format: "date" },
  endDate: { type: "string", format: "date", nullable: true }, notes: { type: "string", maxLength: 2000, nullable: true },
  attachmentIds: { type: "array", maxItems: 20, items: { type: "string", format: "uuid" } },
};
const reasonBody: SchemaObject = { type: "object", required: ["reason"], additionalProperties: false,
  properties: { reason: { type: "string", minLength: 5, maxLength: 2000 } } };

@ApiTags("payables")
@ApiBearerAuth()
@ApiHeader({ name: "x-tenant-id", required: true })
@Controller("payables")
export class PayablesController {
  constructor(private readonly service: PayablesService) {}
  @Get("config")
  @RequirePermissions("payables:read")
  settings(@CurrentUser() user: AuthenticatedUser, @CurrentTenant() tenant: TenantRequestContext) {
    return this.service.settings(tenant.tenantId!, user.userId);
  }
  @Post("preview")
  @HttpCode(200)
  @RequirePermissions("payables:write")
  @ApiBody({ schema: { type: "object", required: ["dueDay", "startDate"], additionalProperties: false, properties: {
    dueDay: { type: "integer", minimum: 1, maximum: 31 }, startDate: { type: "string", format: "date" },
    endDate: { type: "string", format: "date", nullable: true },
  } } })
  preview(@CurrentUser() user: AuthenticatedUser, @CurrentTenant() tenant: TenantRequestContext, @Body() body: PayablePreviewDto) {
    return this.service.preview(tenant.tenantId!, user.userId, body);
  }
  @Get()
  @RequirePermissions("payables:read")
  @ApiOperation({ summary: "Lista contas a pagar" })
  @ApiQuery({ name: "q", required: false, type: String })
  @ApiQuery({ name: "active", required: false, enum: ["true", "false", "all"] })
  @ApiQuery({ name: "page", required: false, type: Number })
  @ApiQuery({ name: "pageSize", required: false, type: Number })
  list(@CurrentUser() user: AuthenticatedUser, @CurrentTenant() tenant: TenantRequestContext, @Query() query: PayableQueryDto) {
    return this.service.list(tenant.tenantId!, user.userId, query);
  }
  @Get(":id")
  @RequirePermissions("payables:read")
  get(@CurrentUser() user: AuthenticatedUser, @CurrentTenant() tenant: TenantRequestContext, @Param("id", ParseUUIDPipe) id: string) {
    return this.service.get(tenant.tenantId!, user.userId, id);
  }
  @Post()
  @RequirePermissions("payables:write")
  @ApiHeader({ name: "Idempotency-Key", required: true })
  @ApiBody({ schema: { type: "object", required: ["description", "categoryId", "type", "startDate"],
    properties: payableProperties, additionalProperties: false } })
  create(@CurrentUser() user: AuthenticatedUser, @CurrentTenant() tenant: TenantRequestContext,
    @Headers("idempotency-key") key: string | undefined, @Body() body: CreatePayableDto) {
    return this.service.create(tenant.tenantId!, user.userId, key, body);
  }
  @Put(":id")
  @RequirePermissions("payables:write")
  @ApiBody({ schema: { type: "object", required: ["description", "categoryId", "type", "startDate", "version"],
    properties: { ...payableProperties, version: { type: "integer", minimum: 1 } }, additionalProperties: false } })
  update(@CurrentUser() user: AuthenticatedUser, @CurrentTenant() tenant: TenantRequestContext,
    @Param("id", ParseUUIDPipe) id: string, @Body() body: UpdatePayableDto) {
    return this.service.update(tenant.tenantId!, user.userId, id, body);
  }
  @Post(":id/deactivate")
  @HttpCode(200)
  @RequirePermissions("payables:write")
  @ApiBody({ schema: { type: "object", required: ["version"], properties: { version: { type: "integer", minimum: 1 } }, additionalProperties: false } })
  deactivate(@CurrentUser() user: AuthenticatedUser, @CurrentTenant() tenant: TenantRequestContext,
    @Param("id", ParseUUIDPipe) id: string, @Body() body: PayableStateDto) {
    return this.service.setActive(tenant.tenantId!, user.userId, id, body, false);
  }
  @Post(":id/reactivate")
  @HttpCode(200)
  @RequirePermissions("payables:write")
  @ApiBody({ schema: { type: "object", required: ["version"], properties: { version: { type: "integer", minimum: 1 } }, additionalProperties: false } })
  reactivate(@CurrentUser() user: AuthenticatedUser, @CurrentTenant() tenant: TenantRequestContext,
    @Param("id", ParseUUIDPipe) id: string, @Body() body: PayableStateDto) {
    return this.service.setActive(tenant.tenantId!, user.userId, id, body, true);
  }
}

@ApiTags("payable-occurrences")
@ApiBearerAuth()
@ApiHeader({ name: "x-tenant-id", required: true })
@Controller("payable-occurrences")
export class PayableOccurrencesController {
  constructor(private readonly service: PayablesService) {}
  @Get()
  @RequirePermissions("payables:read")
  @ApiQuery({ name: "from", required: false, type: String })
  @ApiQuery({ name: "to", required: false, type: String })
  @ApiQuery({ name: "payableId", required: false, type: String })
  @ApiQuery({ name: "status", required: false, enum: ["OPEN", "PAID", "CANCELED", "ALL"] })
  @ApiQuery({ name: "page", required: false, type: Number })
  @ApiQuery({ name: "pageSize", required: false, type: Number })
  list(@CurrentUser() user: AuthenticatedUser, @CurrentTenant() tenant: TenantRequestContext, @Query() query: OccurrenceQueryDto) {
    return this.service.listOccurrences(tenant.tenantId!, user.userId, query);
  }
  @Get(":id")
  @RequirePermissions("payables:read")
  get(@CurrentUser() user: AuthenticatedUser, @CurrentTenant() tenant: TenantRequestContext, @Param("id", ParseUUIDPipe) id: string) {
    return this.service.getOccurrence(tenant.tenantId!, user.userId, id);
  }
  @Post(":id/cancel")
  @HttpCode(200)
  @RequirePermissions("payables:write")
  @ApiBody({ schema: reasonBody })
  cancel(@CurrentUser() user: AuthenticatedUser, @CurrentTenant() tenant: TenantRequestContext,
    @Param("id", ParseUUIDPipe) id: string, @Body() body: PayableReasonDto) {
    return this.service.cancelOccurrence(tenant.tenantId!, user.userId, id, body);
  }
  @Post(":id/payments")
  @RequirePermissions("payables:write")
  @ApiHeader({ name: "Idempotency-Key", required: true })
  @ApiBody({ schema: { type: "object", required: ["paidAt", "amount", "categoryId"], additionalProperties: false, properties: {
    paidAt: { type: "string", format: "date" }, amount: { type: "string", example: "315.50" },
    categoryId: { type: "string", format: "uuid" }, notes: { type: "string", maxLength: 2000, nullable: true },
    attachmentIds: { type: "array", maxItems: 20, items: { type: "string", format: "uuid" } },
  } } })
  pay(@CurrentUser() user: AuthenticatedUser, @CurrentTenant() tenant: TenantRequestContext,
    @Param("id", ParseUUIDPipe) id: string, @Headers("idempotency-key") key: string | undefined, @Body() body: CreatePaymentDto) {
    return this.service.pay(tenant.tenantId!, user.userId, id, key, body);
  }
}

@ApiTags("payments")
@ApiBearerAuth()
@ApiHeader({ name: "x-tenant-id", required: true })
@Controller("payments")
export class PaymentsController {
  constructor(private readonly service: PayablesService) {}
  @Get()
  @RequirePermissions("payables:read")
  @ApiQuery({ name: "from", required: false, type: String })
  @ApiQuery({ name: "to", required: false, type: String })
  @ApiQuery({ name: "payableId", required: false, type: String })
  @ApiQuery({ name: "occurrenceId", required: false, type: String })
  @ApiQuery({ name: "status", required: false, enum: ["ACTIVE", "REVERSED", "ALL"] })
  @ApiQuery({ name: "page", required: false, type: Number })
  @ApiQuery({ name: "pageSize", required: false, type: Number })
  list(@CurrentUser() user: AuthenticatedUser, @CurrentTenant() tenant: TenantRequestContext, @Query() query: PaymentQueryDto) {
    return this.service.listPayments(tenant.tenantId!, user.userId, query);
  }
  @Get(":id")
  @RequirePermissions("payables:read")
  get(@CurrentUser() user: AuthenticatedUser, @CurrentTenant() tenant: TenantRequestContext, @Param("id", ParseUUIDPipe) id: string) {
    return this.service.getPayment(tenant.tenantId!, user.userId, id);
  }
  @Post(":id/reverse")
  @HttpCode(200)
  @RequirePermissions("payables:write")
  @ApiBody({ schema: reasonBody })
  reverse(@CurrentUser() user: AuthenticatedUser, @CurrentTenant() tenant: TenantRequestContext,
    @Param("id", ParseUUIDPipe) id: string, @Body() body: PayableReasonDto) {
    return this.service.reverse(tenant.tenantId!, user.userId, id, body);
  }
}
