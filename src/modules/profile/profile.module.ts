import { Module } from "@nestjs/common";
import { createClient } from "@supabase/supabase-js";
import { environment } from "../../config/env";
import { AVATAR_STORAGE, AvatarService } from "./avatar.service";
import { ProfileController } from "./profile.controller";
import { ProfileService } from "./profile.service";

@Module({
  controllers: [ProfileController],
  providers: [
    ProfileService,
    AvatarService,
    {
      provide: AVATAR_STORAGE,
      useFactory: () => createClient(environment.SUPABASE_URL, environment.SUPABASE_SERVICE_KEY, {
        auth: { autoRefreshToken: false, persistSession: false },
      }).storage.from("user-avatars"),
    },
  ],
})
export class ProfileModule {}
