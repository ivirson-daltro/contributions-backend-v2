import { Module } from "@nestjs/common";
import { createClient } from "@supabase/supabase-js";
import { environment } from "../../config/env";
import { SUPABASE_ADMIN } from "../auth/auth.tokens";
import { PlatformController } from "./platform.controller";
import { PlatformService } from "./platform.service";

@Module({
  controllers: [PlatformController],
  providers: [
    PlatformService,
    {
      provide: SUPABASE_ADMIN,
      useFactory: () =>
        createClient(environment.SUPABASE_URL, environment.SUPABASE_SERVICE_KEY, {
          auth: { autoRefreshToken: false, persistSession: false },
        }),
    },
  ],
  exports: [PlatformService],
})
export class PlatformModule {}
