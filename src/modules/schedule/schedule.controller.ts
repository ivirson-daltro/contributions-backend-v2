import { Body, Controller, Get, Header, Param, ParseIntPipe, Put, StreamableFile } from "@nestjs/common";
import { ApiBearerAuth, ApiHeader, ApiOkResponse, ApiOperation, ApiProduces, ApiTags } from "@nestjs/swagger";
import { AuthenticatedUser } from "../../common/auth/authenticated-user";
import { CurrentUser } from "../../common/auth/current-user.decorator";
import { RequirePermissions } from "../../common/authorization/require-permissions.decorator";
import { CurrentTenant } from "../../common/tenant/current-tenant.decorator";
import { TenantRequestContext } from "../../common/tenant/tenant-context";
import { RegularServicesDto, ScheduleMonthDto } from "./schedule.dto";
import { ScheduleReportService } from "./schedule-report.service";
import { ScheduleService } from "./schedule.service";

const context = (user: AuthenticatedUser, tenant: TenantRequestContext) => ({ tenantId: tenant.tenantId!, userId: user.userId });

/** F25 — Escala do mês: cultos regulares (gerados pelas datas) e programações com ministério responsável */
@ApiTags("schedule")
@ApiBearerAuth()
@ApiHeader({ name: "x-tenant-id", required: true })
@Controller("schedule")
export class ScheduleController {
  constructor(private readonly service: ScheduleService, private readonly reports: ScheduleReportService) {}

  @Get(":year/:month/report")
  @RequirePermissions("schedule:read")
  @Header("Cache-Control", "no-store")
  @ApiOperation({ summary: "Calendário de atividades do mês em PDF" })
  @ApiProduces("application/pdf")
  @ApiOkResponse({ description: "PDF do mês.", schema: { type: "string", format: "binary" } })
  async report(
    @CurrentUser() user: AuthenticatedUser, @CurrentTenant() tenant: TenantRequestContext,
    @Param("year", ParseIntPipe) year: number, @Param("month", ParseIntPipe) month: number,
  ): Promise<StreamableFile> {
    const data = await this.service.getMonth(context(user, tenant), year, month);
    const { pdf, fileName } = await this.reports.generate(tenant.tenantId!, user, data);
    // nome com acento e travessão em filename*; filename simples para clientes antigos
    const ascii = fileName.normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/–/g, "-").replace(/[^\x20-\x7e]/g, "_");
    return new StreamableFile(pdf, {
      type: "application/pdf",
      disposition: `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(fileName)}`,
    });
  }

  @Get(":year/:month")
  @RequirePermissions("schedule:read")
  @ApiOperation({ summary: "Escala do mês: datas dos cultos regulares, programações, ministérios e sugestões de nomes" })
  get(
    @CurrentUser() user: AuthenticatedUser, @CurrentTenant() tenant: TenantRequestContext,
    @Param("year", ParseIntPipe) year: number, @Param("month", ParseIntPipe) month: number,
  ) {
    return this.service.getMonth(context(user, tenant), year, month);
  }

  @Put(":year/:month")
  @RequirePermissions("schedule:write")
  @ApiOperation({ summary: "Grava a escala do mês inteira (versão do mês; 0 quando ainda não existe)" })
  save(
    @CurrentUser() user: AuthenticatedUser, @CurrentTenant() tenant: TenantRequestContext,
    @Param("year", ParseIntPipe) year: number, @Param("month", ParseIntPipe) month: number, @Body() body: ScheduleMonthDto,
  ) {
    return this.service.saveMonth(context(user, tenant), year, month, body);
  }
}

/** Parâmetro da igreja: cultos regulares (nome, dia da semana e horário) */
@ApiTags("settings")
@ApiBearerAuth()
@ApiHeader({ name: "x-tenant-id", required: true })
@Controller("settings/regular-services")
export class RegularServicesController {
  constructor(private readonly service: ScheduleService) {}

  @Get()
  @RequirePermissions("tenant-settings:write")
  @ApiOperation({ summary: "Cultos regulares da igreja" })
  list(@CurrentUser() user: AuthenticatedUser, @CurrentTenant() tenant: TenantRequestContext) {
    return this.service.listRegularServices(context(user, tenant));
  }

  @Put()
  @RequirePermissions("tenant-settings:write")
  @ApiOperation({ summary: "Substitui a lista de cultos regulares (a ordem da lista é a de exibição)" })
  replace(@CurrentUser() user: AuthenticatedUser, @CurrentTenant() tenant: TenantRequestContext, @Body() body: RegularServicesDto) {
    return this.service.replaceRegularServices(context(user, tenant), body);
  }
}
