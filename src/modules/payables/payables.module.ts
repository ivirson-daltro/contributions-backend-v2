import { Module } from "@nestjs/common";
import { AttachmentsModule } from "../attachments/attachments.module";
import { OccurrencesService } from "./occurrences.service";
import { PayableOccurrencesController, PayablesController, PaymentsController } from "./payables.controller";
import { PayablesService } from "./payables.service";

@Module({
  imports: [AttachmentsModule],
  controllers: [PayablesController, PayableOccurrencesController, PaymentsController],
  providers: [PayablesService, OccurrencesService],
  exports: [OccurrencesService],
})
export class PayablesModule {}
