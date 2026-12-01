import { createZodDto } from "nestjs-zod";
import { z } from "zod";

export const attachmentUploadSchema = z.object({
  purpose: z.literal("EXPENSE"),
  fileName: z.string().trim().min(1).max(200),
  mimeType: z.enum(["application/pdf", "image/png", "image/jpeg", "image/heic", "image/webp"]),
  sizeBytes: z.number().int().positive().max(25 * 1024 * 1024),
}).strict();

export class AttachmentUploadDto extends createZodDto(attachmentUploadSchema) {}

export const payableAttachmentUploadSchema = attachmentUploadSchema.extend({ purpose: z.enum(["PAYABLE", "PAYMENT"]) });
export class PayableAttachmentUploadDto extends createZodDto(payableAttachmentUploadSchema) {}

