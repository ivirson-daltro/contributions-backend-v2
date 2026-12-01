import { Body, Controller, Get, Header, Headers, HttpCode, Param, ParseUUIDPipe, Post, Put, Query, StreamableFile } from "@nestjs/common";
import {
  ApiBearerAuth, ApiBody, ApiHeader, ApiOkResponse, ApiOperation, ApiProduces, ApiQuery, ApiTags,
} from "@nestjs/swagger";
import { AuthenticatedUser } from "../../common/auth/authenticated-user";
import { CurrentUser } from "../../common/auth/current-user.decorator";
import { RequirePermissions } from "../../common/authorization/require-permissions.decorator";
import { CurrentTenant } from "../../common/tenant/current-tenant.decorator";
import { TenantRequestContext } from "../../common/tenant/tenant-context";
import {
  CreateExpenseDto, ExpenseQueryDto, MonthlyExpenseReportQueryDto, UpdateExpenseDto, VoidExpenseDto,
} from "./expenses.dto";
import { ExpensesReportService } from "./expenses-report.service";
import { ExpensesService } from "./expenses.service";

@ApiTags("expenses")
@ApiBearerAuth()
@ApiHeader({ name: "x-tenant-id", required: true })
@Controller("expenses")
export class ExpensesController {
  constructor(private readonly service: ExpensesService, private readonly reports: ExpensesReportService) {}

  @Get("monthly-report")
  @RequirePermissions("expenses-report:generate")
  @Header("Cache-Control", "no-store")
  @ApiOperation({ summary: "Gera relatório financeiro mensal em PDF" })
  @ApiQuery({ name: "year", type: Number, required: true })
  @ApiQuery({ name: "month", type: Number, required: true })
  @ApiProduces("application/pdf")
  @ApiOkResponse({ description: "PDF do mês selecionado.", schema: { type: "string", format: "binary" } })
  async report(
    @CurrentUser() user: AuthenticatedUser, @CurrentTenant() tenant: TenantRequestContext,
    @Query() query: MonthlyExpenseReportQueryDto,
  ): Promise<StreamableFile> {
    const pdf = await this.reports.generate(tenant.tenantId!, user, query);
    return new StreamableFile(pdf, {
      type: "application/pdf",
      disposition: `attachment; filename="despesas-${query.year}-${String(query.month).padStart(2, "0")}.pdf"`,
    });
  }

  @Get()
  @RequirePermissions("expenses:read")
  @ApiOperation({ summary: "Lista despesas e totais ativos de todo o filtro" })
  @ApiQuery({ name: "q", required: false, type: String })
  @ApiQuery({ name: "categoryId", required: false, type: String })
  @ApiQuery({ name: "origin", required: false, enum: ["MANUAL", "PAYABLE"] })
  @ApiQuery({ name: "from", required: false, type: String })
  @ApiQuery({ name: "to", required: false, type: String })
  @ApiQuery({ name: "status", required: false, enum: ["ACTIVE", "VOIDED", "ALL"] })
  @ApiQuery({ name: "page", required: false, type: Number })
  @ApiQuery({ name: "pageSize", required: false, type: Number })
  @ApiQuery({ name: "sort", required: false, enum: ["date", "amount", "description", "category"] })
  @ApiQuery({ name: "order", required: false, enum: ["asc", "desc"] })
  list(@CurrentUser() user: AuthenticatedUser, @CurrentTenant() tenant: TenantRequestContext, @Query() query: ExpenseQueryDto) {
    return this.service.list(tenant.tenantId!, user.userId, query);
  }

  @Get(":id")
  @RequirePermissions("expenses:read")
  @ApiOperation({ summary: "Consulta despesa, comprovantes e origem do pagamento" })
  get(@CurrentUser() user: AuthenticatedUser, @CurrentTenant() tenant: TenantRequestContext, @Param("id", ParseUUIDPipe) id: string) {
    return this.service.get(tenant.tenantId!, user.userId, id);
  }

  @Post()
  @RequirePermissions("expenses:write")
  @ApiHeader({ name: "Idempotency-Key", required: true })
  @ApiOperation({ summary: "Cria despesa manual e confirma comprovantes enviados" })
  @ApiBody({ schema: { type: "object", required: ["description", "amount", "occurredOn", "categoryId"], properties: {
    description: { type: "string", maxLength: 500 },
    amount: { type: "string", example: "315.50" },
    occurredOn: { type: "string", format: "date" },
    categoryId: { type: "string", format: "uuid" },
    notes: { type: "string", nullable: true, maxLength: 2000 },
    attachmentIds: { type: "array", items: { type: "string", format: "uuid" } },
  }, additionalProperties: false } })
  create(
    @CurrentUser() user: AuthenticatedUser, @CurrentTenant() tenant: TenantRequestContext,
    @Headers("idempotency-key") key: string | undefined, @Body() body: CreateExpenseDto,
  ) {
    return this.service.create(tenant.tenantId!, user.userId, key, body);
  }

  @Put(":id")
  @RequirePermissions("expenses:write")
  @ApiOperation({ summary: "Edita despesa manual ativa; exige versão atual" })
  @ApiBody({ schema: { type: "object", required: ["version"], properties: {
    version: { type: "integer", minimum: 1 },
    description: { type: "string", maxLength: 500 },
    amount: { type: "string", example: "315.50" },
    occurredOn: { type: "string", format: "date" },
    categoryId: { type: "string", format: "uuid" },
    notes: { type: "string", nullable: true, maxLength: 2000 },
    attachmentIds: { type: "array", items: { type: "string", format: "uuid" }, description: "Novos uploads pendentes." },
  }, additionalProperties: false } })
  update(
    @CurrentUser() user: AuthenticatedUser, @CurrentTenant() tenant: TenantRequestContext,
    @Param("id", ParseUUIDPipe) id: string, @Body() body: UpdateExpenseDto,
  ) {
    return this.service.update(tenant.tenantId!, user.userId, id, body);
  }

  @Post(":id/void")
  @HttpCode(200)
  @RequirePermissions("expenses:write")
  @ApiOperation({ summary: "Cancela despesa manual, preservando histórico e comprovantes" })
  @ApiBody({ schema: { type: "object", required: ["reason", "version"], properties: {
    reason: { type: "string", minLength: 5, maxLength: 2000 },
    version: { type: "integer", minimum: 1 },
  }, additionalProperties: false } })
  void(
    @CurrentUser() user: AuthenticatedUser, @CurrentTenant() tenant: TenantRequestContext,
    @Param("id", ParseUUIDPipe) id: string, @Body() body: VoidExpenseDto,
  ) {
    return this.service.void(tenant.tenantId!, user.userId, id, body);
  }
}
