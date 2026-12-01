import { Module } from "@nestjs/common";
import { DashboardController } from "./dashboard.controller";
import { DashboardService } from "./dashboard.service";
import { PayablesModule } from "../payables/payables.module";

@Module({
  imports: [PayablesModule],
  controllers: [DashboardController],
  providers: [DashboardService],
})
export class DashboardModule {}
