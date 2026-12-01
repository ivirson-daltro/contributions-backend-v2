import { Module } from "@nestjs/common";
import { AttachmentsController } from "./attachments.controller";
import { AttachmentsService } from "./attachments.service";
import { AttachmentsCleanupService } from "./attachments-cleanup.service";
import { PayableAttachmentsController } from "./payable-attachments.controller";

@Module({
  controllers: [AttachmentsController, PayableAttachmentsController],
  providers: [AttachmentsService, AttachmentsCleanupService],
  exports: [AttachmentsService],
})
export class AttachmentsModule {}
