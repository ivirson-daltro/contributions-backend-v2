import { Module } from "@nestjs/common";
import { createClient } from "@supabase/supabase-js";
import { environment } from "../../config/env";
import { DocumentsCleanupService } from "./documents-cleanup.service";
import { DocumentsController } from "./documents.controller";
import { DOCUMENT_STORAGE, DocumentsService } from "./documents.service";

@Module({
  controllers: [DocumentsController],
  providers: [
    DocumentsService,
    DocumentsCleanupService,
    {
      provide: DOCUMENT_STORAGE,
      useFactory: () => createClient(environment.SUPABASE_URL, environment.SUPABASE_SERVICE_KEY, {
        auth: { autoRefreshToken: false, persistSession: false },
      }).storage.from("documents"),
    },
  ],
})
export class DocumentsModule {}
