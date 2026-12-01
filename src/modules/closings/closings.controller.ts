import { Body, Controller, Delete, Get, HttpCode, Param, Post, Put } from "@nestjs/common";
import { ApiBearerAuth, ApiBody, ApiHeader, ApiOperation, ApiParam, ApiTags } from "@nestjs/swagger";
import { AuthenticatedUser } from "../../common/auth/authenticated-user";
import { CurrentUser } from "../../common/auth/current-user.decorator";
import { RequirePermissions } from "../../common/authorization/require-permissions.decorator";
import { CurrentTenant } from "../../common/tenant/current-tenant.decorator";
import { TenantRequestContext } from "../../common/tenant/tenant-context";
import {
  CashTransferDto, PeriodParamsDto, ReopenMonthDto, SetCashOnHandDto, SetOpeningBalanceDto, TransferParamsDto, WeekParamsDto,
} from "./closings.dto";
import { ClosingsService } from "./closings.service";

const CASH_TRANSFER_BODY = {
  type: "object", required: ["direction", "occurredOn", "amount"], additionalProperties: false,
  properties: {
    direction: { type: "string", enum: ["DEPOSIT", "WITHDRAWAL"] },
    occurredOn: { type: "string", format: "date", example: "2026-11-09" },
    amount: { type: "string", example: "350.00" },
    notes: { type: "string", nullable: true, maxLength: 500 },
  },
};

@ApiTags("monthly-closings")
@ApiBearerAuth()
@ApiHeader({ name: "x-tenant-id", required: true })
@Controller("monthly-closings")
export class ClosingsController {
  constructor(private readonly service: ClosingsService) {}

  @Get("current")
  @RequirePermissions("month:read")
  @ApiOperation({ summary: "Situação do fechamento do mês corrente (fuso da igreja)" })
  current(@CurrentUser() user: AuthenticatedUser, @CurrentTenant() tenant: TenantRequestContext) {
    return this.service.overview(tenant.tenantId!, user.userId);
  }

  @Get(":year/:month")
  @RequirePermissions("month:read")
  @ApiOperation({ summary: "Situação do fechamento, conferências e histórico do mês" })
  @ApiParam({ name: "year", type: Number })
  @ApiParam({ name: "month", type: Number })
  get(
    @CurrentUser() user: AuthenticatedUser, @CurrentTenant() tenant: TenantRequestContext,
    @Param() period: PeriodParamsDto,
  ) {
    return this.service.overview(tenant.tenantId!, user.userId, period);
  }

  @Put(":year/:month/opening-balance")
  @RequirePermissions("month:set-opening-balance")
  @ApiOperation({ summary: "Define ou ajusta o saldo de abertura; ajuste exige motivo" })
  @ApiParam({ name: "year", type: Number })
  @ApiParam({ name: "month", type: Number })
  @ApiBody({ schema: { type: "object", required: ["amount"], properties: {
    amount: { type: "string", example: "42350.00" },
    cash: { type: "string", example: "350.00", description: "Parte da abertura que estava em mãos; omitida, mantém a atual" },
    reason: { type: "string", nullable: true, minLength: 5, maxLength: 2000 },
  }, additionalProperties: false } })
  setOpening(
    @CurrentUser() user: AuthenticatedUser, @CurrentTenant() tenant: TenantRequestContext,
    @Param() period: PeriodParamsDto, @Body() body: SetOpeningBalanceDto,
  ) {
    return this.service.setOpening(tenant.tenantId!, user.userId, period, body);
  }

  @Put(":year/:month/cash-on-hand/:weekStart")
  @RequirePermissions("month:set-cash-on-hand")
  @ApiOperation({ summary: "Informa o saldo em mãos de uma semana; o total do mês é a soma das semanas" })
  @ApiParam({ name: "year", type: Number })
  @ApiParam({ name: "month", type: Number })
  @ApiParam({ name: "weekStart", type: String, example: "2026-11-02" })
  @ApiBody({ schema: { type: "object", required: ["amount"], properties: {
    amount: { type: "string", example: "350.00" },
    notes: { type: "string", nullable: true, maxLength: 500 },
  }, additionalProperties: false } })
  setCashOnHand(
    @CurrentUser() user: AuthenticatedUser, @CurrentTenant() tenant: TenantRequestContext,
    @Param() params: WeekParamsDto, @Body() body: SetCashOnHandDto,
  ) {
    return this.service.setCashOnHand(tenant.tenantId!, user.userId, params, body);
  }

  @Delete(":year/:month/cash-on-hand/:weekStart")
  @RequirePermissions("month:set-cash-on-hand")
  @ApiOperation({ summary: "Remove o saldo em mãos informado para a semana" })
  @ApiParam({ name: "year", type: Number })
  @ApiParam({ name: "month", type: Number })
  @ApiParam({ name: "weekStart", type: String, example: "2026-11-02" })
  removeCashOnHand(
    @CurrentUser() user: AuthenticatedUser, @CurrentTenant() tenant: TenantRequestContext,
    @Param() params: WeekParamsDto,
  ) {
    return this.service.removeCashOnHand(tenant.tenantId!, user.userId, params);
  }

  @Post(":year/:month/cash-transfers")
  @RequirePermissions("month:set-cash-on-hand")
  @ApiOperation({ summary: "Registra um depósito (em mãos → banco) ou saque (banco → em mãos); não é entrada nem saída" })
  @ApiParam({ name: "year", type: Number })
  @ApiParam({ name: "month", type: Number })
  @ApiBody({ schema: CASH_TRANSFER_BODY })
  createTransfer(
    @CurrentUser() user: AuthenticatedUser, @CurrentTenant() tenant: TenantRequestContext,
    @Param() period: PeriodParamsDto, @Body() body: CashTransferDto,
  ) {
    return this.service.createTransfer(tenant.tenantId!, user.userId, period, body);
  }

  @Put(":year/:month/cash-transfers/:id")
  @RequirePermissions("month:set-cash-on-hand")
  @ApiOperation({ summary: "Corrige um depósito ou saque do mês" })
  @ApiParam({ name: "year", type: Number })
  @ApiParam({ name: "month", type: Number })
  @ApiParam({ name: "id", type: String })
  @ApiBody({ schema: CASH_TRANSFER_BODY })
  updateTransfer(
    @CurrentUser() user: AuthenticatedUser, @CurrentTenant() tenant: TenantRequestContext,
    @Param() params: TransferParamsDto, @Body() body: CashTransferDto,
  ) {
    return this.service.updateTransfer(tenant.tenantId!, user.userId, params, body);
  }

  @Delete(":year/:month/cash-transfers/:id")
  @RequirePermissions("month:set-cash-on-hand")
  @ApiOperation({ summary: "Remove um depósito ou saque lançado por engano" })
  @ApiParam({ name: "year", type: Number })
  @ApiParam({ name: "month", type: Number })
  @ApiParam({ name: "id", type: String })
  removeTransfer(
    @CurrentUser() user: AuthenticatedUser, @CurrentTenant() tenant: TenantRequestContext,
    @Param() params: TransferParamsDto,
  ) {
    return this.service.removeTransfer(tenant.tenantId!, user.userId, params);
  }

  @Post(":year/:month/close")
  @HttpCode(200)
  @RequirePermissions("month:close")
  @ApiOperation({ summary: "Fecha o mês, preserva os valores e encadeia a abertura do mês seguinte" })
  @ApiParam({ name: "year", type: Number })
  @ApiParam({ name: "month", type: Number })
  close(
    @CurrentUser() user: AuthenticatedUser, @CurrentTenant() tenant: TenantRequestContext,
    @Param() period: PeriodParamsDto,
  ) {
    return this.service.close(tenant.tenantId!, user.userId, period);
  }

  @Post(":year/:month/reopen")
  @HttpCode(200)
  @RequirePermissions("month:reopen")
  @ApiOperation({ summary: "Reabre o mês com motivo; cascata reabre meses posteriores fechados" })
  @ApiParam({ name: "year", type: Number })
  @ApiParam({ name: "month", type: Number })
  @ApiBody({ schema: { type: "object", required: ["reason"], properties: {
    reason: { type: "string", minLength: 5, maxLength: 2000 },
    cascade: { type: "boolean" },
  }, additionalProperties: false } })
  reopen(
    @CurrentUser() user: AuthenticatedUser, @CurrentTenant() tenant: TenantRequestContext,
    @Param() period: PeriodParamsDto, @Body() body: ReopenMonthDto,
  ) {
    return this.service.reopen(tenant.tenantId!, user.userId, period, body);
  }
}
