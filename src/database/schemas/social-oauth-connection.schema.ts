import { Schema } from "mongoose";
import { sealSocialToken } from "../../utils/social-token-crypto.util";

export const SOCIAL_OAUTH_PLATFORMS = ["instagram", "facebook"] as const;

// One doc per user+platform — stores the Meta Graph API OAuth connection
// used by InstagramCollectorService/FacebookCollectorService to pull real
// data instead of the self-reported fallback. accessToken is select:false
// and encrypted by the setter on every save and update; MetaOAuthService opens
// it when calling Meta.
export const SocialOAuthConnectionSchema = new Schema(
  {
    userId: { type: String, required: true, index: true }, // type locked 2026-10-17 to the stored shape (prod gap-check)
    userType: {
      type: String,
      enum: ["Influencer", "Brand", "Photographer"],
      required: true,
    },
    platform: { type: String, enum: SOCIAL_OAUTH_PLATFORMS, required: true },
    accessToken: { type: String, required: true, select: false, set: sealSocialToken },
    // App-scoped Meta user id — Meta names it in deauthorize/data-deletion calls.
    metaUserId: { type: String, default: null },
    longLivedTokenExpiresAt: { type: Date, default: null },
    facebookPageId: { type: String, default: null },
    instagramBusinessAccountId: { type: String, default: null },
    // Display cache only — populated at connect time and refreshed on every
    // real collector run (see InstagramCollectorService/FacebookCollectorService),
    // never used for scoring itself (that always re-fetches live).
    handle: { type: String, default: null },
    followersCount: { type: Number, default: null },
    scopes: { type: [String], default: [] },
    connectedAt: { type: Date, default: Date.now },
    revokedAt: { type: Date, default: null },
    lastRefreshedAt: { type: Date, default: null },
  },
  { collection: "social_oauth_connections", timestamps: true },
);

SocialOAuthConnectionSchema.index({ userId: 1, platform: 1 }, { unique: true });
SocialOAuthConnectionSchema.index({ metaUserId: 1 });
SocialOAuthConnectionSchema.index({ instagramBusinessAccountId: 1 });
