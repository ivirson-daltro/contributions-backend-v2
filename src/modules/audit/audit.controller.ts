import { Controller, Get, Header, Param, Query } from "@nestjs/common";
import { ApiBearerAuth, ApiHeader, ApiOperation, ApiParam, ApiProduces, ApiQuery, ApiTags } from "@nestjs/swagger";
import { AuthenticatedUser } from "../../common/auth/authenticated-user";
import { CurrentUser } from "../../common/auth/current-user.decorator";
import { RequirePermissions } from "../../common/authorization/require-permissions.decorator";
import { CurrentTenant } from "../../common/tenant/current-tenant.decorator";
import { TenantRequestContext } from "../../common/tenant/tenant-context";
import { AuditIdDto, AuditQueryDto } from "./audit.dto";
import { AuditLogService, EXPORT_LIMIT } from "./audit-log.service";

const filterQueries = [
  { name: "from", description: "Início do período (YYYY-MM-DD, fuso da igreja)" },
  { name: "to", description: "Fim do período, inclusivo (YYYY-MM-DD)" },
  { name: "actor", description: "Id do usuário responsável, SYSTEM ou V1" },
  { name: "entity", description: "Entidade (ex.: contribution, expense, monthly_balance)" },
  { name: "action", description: "Ação exata (ex.: CONTRIBUTION_UPDATED)" },
  { name: "q", description: "Id ou referência do registro, id da solicitação, motivo ou conteúdo" },
];

function ApiAuditFilters(): MethodDecorator {
  return (target, key, descriptor) => {
    for (const query of filterQueries) ApiQuery({ ...query, required: false })(target, key, descriptor);
  };
}

@ApiTags("audit")
@ApiBearerAuth()
@ApiHeader({ name: "x-tenant-id", required: true })
@Controller("audit")
export class AuditController {
  constructor(private readonly service: AuditLogService) {}

  @Get()
  @RequirePermissions("audit:read")
  @ApiOperation({ summary: "Histórico imutável da igreja, mais recente primeiro (paginação por cursor)" })
  @ApiAuditFilters()
  @ApiQuery({ name: "cursor", required: false })
  @ApiQuery({ name: "limit", required: false, description: "1 a 100 (padrão 25)" })
  list(@CurrentUser() user: AuthenticatedUser, @CurrentTenant() tenant: TenantRequestContext, @Query() query: AuditQueryDto) {
    return this.service.list(tenant.tenantId!, user.userId, query);
  }

  @Get("filters")
  @RequirePermissions("audit:read")
  @ApiOperation({ summary: "Responsáveis, entidades e ações presentes na auditoria da igreja" })
  filters(@CurrentUser() user: AuthenticatedUser, @CurrentTenant() tenant: TenantRequestContext) {
    return this.service.filters(tenant.tenantId!, user.userId);
  }

  @Get("export")
  @RequirePermissions("audit:read")
  @Header("Content-Type", "text/csv; charset=utf-8")
  @Header("Content-Disposition", 'attachment; filename="auditoria.csv"')
  @Header("Cache-Control", "no-store")
  @ApiProduces("text/csv")
  @ApiOperation({ summary: `Exporta em CSV (separador ;) até ${EXPORT_LIMIT} registros com os mesmos filtros` })
  @ApiAuditFilters()
  exportCsv(@CurrentUser() user: AuthenticatedUser, @CurrentTenant() tenant: TenantRequestContext, @Query() query: AuditQueryDto) {
    return this.service.exportCsv(tenant.tenantId!, user.userId, query);
  }

  @Get(":id")
  @RequirePermissions("audit:read")
  @ApiOperation({ summary: "Registro completo com os valores antes e depois" })
  @ApiParam({ name: "id", format: "uuid" })
  detail(@CurrentUser() user: AuthenticatedUser, @CurrentTenant() tenant: TenantRequestContext, @Param() params: AuditIdDto) {
    return this.service.detail(tenant.tenantId!, user.userId, params.id);
  }
}
