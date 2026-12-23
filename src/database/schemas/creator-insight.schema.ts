import { Schema } from "mongoose";

/**
 * Weekly Meta insights for one connected Instagram account or Facebook Page —
 * shown to the creator only, never to brands, never used in the score, no AI.
 * One document per user + platform, replaced each refresh (Friday night, on
 * connect, on Sync). followerHistory keeps at most 6 weekly points so the
 * page can show follower change without a daily store.
 * Deleted with the connection (meta-data-purge) and with the account
 * (PERSONAL_TRACES).
 */
export const CreatorInsightSchema = new Schema(
  {
    userId: { type: String, required: true },
    platform: { type: String, enum: ["instagram", "facebook", "youtube"], required: true },
    // YouTube only: videos published in the last 30 days.
    recentUploads: { type: Number, default: null },
    // ok: figures below are current. unavailable: Meta gave none (see reason).
    status: { type: String, enum: ["ok", "unavailable"], default: "ok" },
    // no_permission | expired | failed — kept short; never Meta's own message.
    reason: { type: String, default: "" },
    checkedAt: { type: Date, default: null },
    followers: { type: Number, default: null },
    followerHistory: {
      type: [{ _id: false, at: { type: Date, required: true }, followers: { type: Number, required: true } }],
      default: [],
    },
    avgReachPerPost: { type: Number, default: null },
    postsMeasured: { type: Number, default: 0 },
    reach30d: { type: Number, default: null },
    views30d: { type: Number, default: null },
    bestPost: {
      type: new Schema(
        {
          kind: { type: String, default: "" },
          postedAt: { type: Date, default: null },
          reach: { type: Number, default: null },
          permalink: { type: String, default: null },
          // YouTube only (public metadata, refreshed weekly, deleted after 30 days).
          title: { type: String, default: "" },
        },
        { _id: false },
      ),
      default: null,
    },
  },
  { collection: "creator_insights", timestamps: true },
);
CreatorInsightSchema.index({ userId: 1, platform: 1 }, { unique: true });
