import { Module } from "@nestjs/common";
import { SettingsModule } from "../settings/settings.module";
import { RegularServicesController, ScheduleController } from "./schedule.controller";
import { ScheduleReportService } from "./schedule-report.service";
import { ScheduleService } from "./schedule.service";

@Module({
  imports: [SettingsModule],
  controllers: [ScheduleController, RegularServicesController],
  providers: [ScheduleService, ScheduleReportService],
})
export class ScheduleModule {}
