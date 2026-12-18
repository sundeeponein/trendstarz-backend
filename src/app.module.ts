import { PriceChangesModule } from "./price-changes/price-changes.module";
import { Module } from "@nestjs/common";
import { APP_GUARD } from "@nestjs/core";
import { ThrottlerModule, ThrottlerGuard } from "@nestjs/throttler";
import { ScheduleModule } from "@nestjs/schedule";
import { DashboardController } from "./dashboard.controller";
import { DashboardService } from "./dashboard.service";
import { OtpModule } from "./otp/otp.module";
import { AppController } from "./app.controller";
import { AppService } from "./app.service";
import { AdminListsController } from "./admin-lists.controller";
import {
  CategoriesController,
  StatesController,
  DistrictsController,
  SocialMediaController,
  TiersController,
  LanguagesController,
  PublicWhatsAppCommunityController,
  PublicSupportContactController,
  PublicCampaignTypeConfigsController,
  EquipmentOptionsController,
  PricingOptionsController,
  UserTagOptionsController,
  CollaborationAvailabilityOptionsController,
  CreatorTypeOptionsController,
} from "./public-lists.controller";
import { MongooseModule } from "@nestjs/mongoose";
import { ConfigModule } from "@nestjs/config";
import { MongoLogger } from "./database/mongo-logger";

import {
  CategorySchema,
  StateSchema,
  DistrictSchema,
  SocialMediaSchema,
  LanguageSchema,
  UserSchema,
  InfluencerSchema,
  BrandSchema,
  PhotographerSchema,
  TierSchema,
  AppSettingsSchema,
  CampaignSchema,
  WhatsAppCommunitySchema,
  CounterSchema,
} from "./database/schemas/profile.schemas";
import { PaymentSchema } from "./database/schemas/payment.schema";
import { CampaignInviteSchema } from "./database/schemas/campaign-invite.schema";
import { CampaignSubmissionSchema } from "./database/schemas/campaign-submission.schema";
import { CampaignTransactionSchema } from "./database/schemas/campaign-transaction.schema";
import { ProfileFlagSchema } from "./database/schemas/profile-flag.schema";
import { TrackingLinkSchema } from "./database/schemas/tracking-link.schema";
import { LinkConversionSchema } from "./database/schemas/link-conversion.schema";

import { AuthService } from "./auth/auth.service";
import { AuthController } from "./auth/auth.controller";
import { FirebaseAdminService } from "./utils/firebase-admin.service";
import { AdminUserTableController } from "./admin/admin-user-table.controller";
import { EarlyAccessAssignmentService } from "./admin/early-access-assignment.service";
import { PendingUserCleanupService } from "./admin/pending-user-cleanup.service";
import { PendingUploadCleanupService } from "./admin/pending-upload-cleanup.service";
import { ProfileMediaCleanupService } from "./admin/profile-media-cleanup.service";
import { AssetFolderBackfillService } from "./admin/asset-folder-backfill.service";
import { PaymentModule } from "./payment/payment.module";
import { UsersModule } from "./users/users.module";
import { CampaignsModule } from "./campaigns/campaigns.module";
import { CloudinaryService } from "./cloudinary.service";
import { HealthController } from "./health.controller";
import { SitemapController } from "./sitemap.controller";
import { PlansModule } from "./plans/plans.module";
import { ReviewsModule } from "./reviews/reviews.module";
import { PaymentsPayoutsModule } from "./payments-payouts/payments-payouts.module";
import { PushModule } from "./push/push.module";
import { NotificationsModule } from "./notifications/notifications.module";
import { PhotographersModule } from "./photographers/photographers.module";
import { MonetizationModule } from "./monetization/monetization.module";
import { ProfileVerificationModule } from "./profile-verification/profile-verification.module";
import { MetaOAuthModule } from "./meta-oauth/meta-oauth.module";
import { WhatsAppModule } from "./whatsapp/whatsapp.module";
import { CollaborationScoreModule } from "./collaboration-score/collaboration-score.module";
import { PlatformEventsModule } from "./platform-events/platform-events.module";
import { SocialAccountVerificationModule } from "./social-account-verification/social-account-verification.module";
import { SocialAccountObservationModule } from "./social-account-observation/social-account-observation.module";
import { SocialAccountComparisonModule } from "./social-account-comparison/social-account-comparison.module";
import { MarketplaceIntelligenceModule } from "./marketplace-intelligence/marketplace-intelligence.module";
import { MatchingInputsModule } from "./matching-inputs/matching-inputs.module";
import { MatchingEligibilityModule } from "./matching-eligibility/matching-eligibility.module";
import { MatchingEvidenceModule } from "./matching-evidence/matching-evidence.module";
import { TierReviewModule } from "./tier-review/tier-review.module";
import { AvailabilityModule } from "./availability/availability.module";
import { PlatformDataQualityModule } from "./platform-data-quality/platform-data-quality.module";
import { PlatformMetricsModule } from "./platform-metrics/platform-metrics.module";
import { DataIntegrityModule } from "./data-integrity/data-integrity.module";
import { RazorpayWebhookModule } from "./razorpay-webhook/razorpay-webhook.module";
import { CronLockInitializer } from "./utils/single-instance";
import { RequestLockInitializer } from "./utils/request-lock.util";

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
    }),
    ThrottlerModule.forRoot([
      {
        name: "default",
        ttl: 60000, // 1 minute window
        limit: 60,  // 60 requests per minute (general)
      },
    ]),
    ScheduleModule.forRoot(),
    MongooseModule.forRoot(process.env.MONGODB_URI as string, {
      serverSelectionTimeoutMS: 8000,
      connectTimeoutMS: 8000,
      socketTimeoutMS: 20000,
    }),
    MongooseModule.forFeature([
      { name: "Category", schema: CategorySchema, collection: "categories" },
      { name: "State", schema: StateSchema, collection: "states" },
      { name: "District", schema: DistrictSchema, collection: "districts" },
      {
        name: "SocialMedia",
        schema: SocialMediaSchema,
        collection: "socialmedias",
      },
      { name: "Language", schema: LanguageSchema, collection: "languages" },
      { name: "User", schema: UserSchema, collection: "users" },
      { name: "Counter", schema: CounterSchema, collection: "counters" },
      {
        name: "Influencer",
        schema: InfluencerSchema,
        collection: "influencers",
      },
      { name: "Brand", schema: BrandSchema, collection: "brands" },
      {
        name: "Photographer",
        schema: PhotographerSchema,
        collection: "photographers",
      },
      { name: "Tier", schema: TierSchema, collection: "tiers" },
      {
        name: "AppSettings",
        schema: AppSettingsSchema,
        collection: "appsettings",
      },
      { name: "Payment", schema: PaymentSchema, collection: "payments" },
      {
        name: "CampaignInvite",
        schema: CampaignInviteSchema,
        collection: "campaigninvites",
      },
      {
        name: "CampaignSubmission",
        schema: CampaignSubmissionSchema,
        collection: "campaignsubmissions",
      },
      {
        name: "Campaign",
        schema: CampaignSchema,
        collection: "campaigns",
      },
      {
        name: "CampaignTransaction",
        schema: CampaignTransactionSchema,
        collection: "campaigntransactions",
      },
      {
        name: "WhatsAppCommunity",
        schema: WhatsAppCommunitySchema,
        collection: "whatsappcommunities",
      },
      {
        name: "ProfileFlag",
        schema: ProfileFlagSchema,
        collection: "profile_flags",
      },
      {
        name: "TrackingLink",
        schema: TrackingLinkSchema,
        collection: "trackinglinks",
      },
      {
        name: "LinkConversion",
        schema: LinkConversionSchema,
        collection: "linkconversions",
      },
    ]),
    UsersModule,
    CampaignsModule,
    OtpModule,
    PaymentModule,
    PlansModule,
    ReviewsModule,
    PaymentsPayoutsModule,
    PushModule,
    NotificationsModule,
    PhotographersModule,
    MonetizationModule,
    ProfileVerificationModule,
    WhatsAppModule,
    MetaOAuthModule,
    CollaborationScoreModule,
    PlatformEventsModule,
    PlatformDataQualityModule,
    PlatformMetricsModule,
    DataIntegrityModule,
    RazorpayWebhookModule,
    SocialAccountVerificationModule,
    SocialAccountObservationModule,
    SocialAccountComparisonModule,
    MarketplaceIntelligenceModule,
    MatchingInputsModule,
    MatchingEligibilityModule,
    MatchingEvidenceModule,
    TierReviewModule,
    PriceChangesModule,
    AvailabilityModule,
  ],
  controllers: [
    AppController,
    AdminListsController,
    CategoriesController,
    StatesController,
    DistrictsController,
    SocialMediaController,
    TiersController,
    LanguagesController,
    PublicWhatsAppCommunityController,
    PublicSupportContactController,
    PublicCampaignTypeConfigsController,
    EquipmentOptionsController,
    PricingOptionsController,
    UserTagOptionsController,
    CollaborationAvailabilityOptionsController,
    CreatorTypeOptionsController,
    AuthController,
    HealthController,
    AdminUserTableController,
    DashboardController,
    SitemapController,
  ],
  providers: [
    AppService,
    AuthService,
    // Connects @SingleInstance() job locks to the database before any job fires.
    CronLockInitializer,
    // Connects withRequestLocks() (limit checks one request at a time) to the database.
    RequestLockInitializer,
    EarlyAccessAssignmentService,
    PendingUserCleanupService,
    PendingUploadCleanupService,
    ProfileMediaCleanupService,
    AssetFolderBackfillService,
    MongoLogger,
    CloudinaryService,
    FirebaseAdminService,
    DashboardService,
    {
      provide: APP_GUARD,
      useClass: ThrottlerGuard,
    },
  ],
})
export class AppModule {}
