import { Module } from "@nestjs/common";
import { AttachmentsModule } from "../attachments/attachments.module";
import { SettingsModule } from "../settings/settings.module";
import { ExpensesController } from "./expenses.controller";
import { ExpensesReportService } from "./expenses-report.service";
import { ExpensesService } from "./expenses.service";

@Module({
  imports: [AttachmentsModule, SettingsModule],
  controllers: [ExpensesController],
  providers: [ExpensesService, ExpensesReportService],
})
export class ExpensesModule {}
