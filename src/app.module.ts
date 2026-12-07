import { Module } from "@nestjs/common";
import { APP_GUARD } from "@nestjs/core";
import { ThrottlerGuard, ThrottlerModule } from "@nestjs/throttler";
import { AuthModule } from "./common/auth/auth.module";
import { DatabaseModule } from "./common/database/database.module";
import { HttpModule } from "./common/http/http.module";
import { TenantModule } from "./common/tenant/tenant.module";
import { AuthModule as AuthFeatureModule } from "./modules/auth/auth.module";
import { HealthModule } from "./modules/health/health.module";
import { DashboardModule } from "./modules/dashboard/dashboard.module";
import { ContributionsModule } from "./modules/contributions/contributions.module";
import { PlatformModule } from "./modules/platform/platform.module";
import { MembersModule } from "./modules/members/members.module";
import { SettingsModule } from "./modules/settings/settings.module";
import { ExpensesModule } from "./modules/expenses/expenses.module";
import { AttachmentsModule } from "./modules/attachments/attachments.module";
import { PayablesModule } from "./modules/payables/payables.module";
import { ClosingsModule } from "./modules/closings/closings.module";
import { TeamModule } from "./modules/team/team.module";
import { ProfileModule } from "./modules/profile/profile.module";
import { AuditLogModule } from "./modules/audit/audit.module";
import { DocumentsModule } from "./modules/documents/documents.module";
import { EbdModule } from "./modules/ebd/ebd.module";
import { ScheduleModule } from "./modules/schedule/schedule.module";

@Module({
  imports: [
    AuthModule,
    DatabaseModule,
    TenantModule,
    HttpModule,
    AuthFeatureModule,
    PlatformModule,
    DashboardModule,
    ContributionsModule,
    MembersModule,
    SettingsModule,
    ExpensesModule,
    AttachmentsModule,
    PayablesModule,
    ClosingsModule,
    TeamModule,
    ProfileModule,
    AuditLogModule,
    DocumentsModule,
    EbdModule,
    ScheduleModule,
    HealthModule,
    ThrottlerModule.forRoot([{ ttl: 60_000, limit: 100 }]),
  ],
  providers: [
    {
      provide: APP_GUARD,
      useClass: ThrottlerGuard,
    },
  ],
})
export class AppModule {}
