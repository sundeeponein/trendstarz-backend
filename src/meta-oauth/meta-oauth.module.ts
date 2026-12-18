import { Module } from "@nestjs/common";
import { MetaCallbacksController } from "./meta-callbacks.controller";
import { MetaOAuthService } from "./meta-oauth.service";

@Module({
  controllers: [MetaCallbacksController],
  providers: [MetaOAuthService],
  exports: [MetaOAuthService],
})
export class MetaOAuthModule {}
