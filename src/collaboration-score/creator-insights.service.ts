import { Injectable, Logger } from "@nestjs/common";
import { InjectModel } from "@nestjs/mongoose";
import { Cron } from "@nestjs/schedule";
import { Model } from "mongoose";
import { MetaGraphError, MetaOAuthService } from "../meta-oauth/meta-oauth.service";
import { SingleInstance } from "../utils/single-instance";
import { followerChange, nextFollowerHistory, summarizeInsights, summarizeYoutube, YOUTUBE_KEEP_MS } from "./creator-insights.util";
import { YoutubeCollectorService } from "./collectors/youtube-collector.service";
import { CollaborationScoreSettingsService } from "./collaboration-score-settings.service";

/** Off with META_INSIGHTS_ENABLED=false (e.g. if Meta declines the insights permissions). */
export function metaInsightsEnabled(): boolean {
  return String(process.env.META_INSIGHTS_ENABLED ?? "").toLowerCase() !== "false";
}

/**
 * Weekly Meta insights (reach, views, follower change, best post) for
 * connected Instagram accounts and Facebook Pages. Creator-only: there is no
 * brand-facing read. Never scores, never calls AI, never charges.
 * Runs Friday 22:00 IST, and for one creator when they connect or press Sync.
 * A failed read keeps last week's figures (retried next run) unless Meta says
 * the permission is missing or the token is dead.
 */
@Injectable()
export class CreatorInsightsService {
  private readonly logger = new Logger(CreatorInsightsService.name);

  constructor(
    @InjectModel("CreatorInsight") private readonly insightModel: Model<any>,
    @InjectModel("SocialOAuthConnection") private readonly connectionModel: Model<any>,
    private readonly metaOAuthService: MetaOAuthService,
    @InjectModel("Influencer") private readonly influencerModel: Model<any>,
    @InjectModel("Photographer") private readonly photographerModel: Model<any>,
    private readonly youtubeCollector: YoutubeCollectorService,
    private readonly settingsService: CollaborationScoreSettingsService,
  ) {}

  @Cron("0 22 * * 5", { timeZone: "Asia/Kolkata" })
  @SingleInstance({ ttlMs: 3 * 60 * 60 * 1000 })
  async weeklyCron(): Promise<void> {
    try {
      const summary = await this.refreshAll();
      this.logger.log(`Weekly Meta insights: ${JSON.stringify(summary)}`);
    } catch (err: any) {
      this.logger.error(`Weekly Meta insights failed: ${err?.message || err}`);
    }
  }

  async refreshAll(): Promise<{ updated: number; unavailable: number; failed: number }> {
    const summary = { updated: 0, unavailable: 0, failed: 0 };
    if (metaInsightsEnabled()) {
      const connections = await this.connectionModel.find({ revokedAt: null }).select("+accessToken").lean();
      for (const conn of connections as any[]) {
        const outcome = await this.refreshConnection(conn);
        summary[outcome]++;
      }
    }
    if (await this.youtubeEnabled()) {
      for (const model of [this.influencerModel, this.photographerModel]) {
        const profiles = await model
          .find({ "socialMedia.platform": { $regex: /^youtube$/i }, isDeleted: { $ne: true } })
          .select("_id socialMedia")
          .lean();
        for (const profile of profiles as any[]) {
          const outcome = await this.refreshYoutube(String(profile._id), profile);
          if (outcome !== "skipped") summary[outcome]++;
        }
      }
    }
    return summary;
  }

  private async youtubeEnabled(): Promise<boolean> {
    try {
      const settings: any = await this.settingsService.getSettings();
      return settings?.platformsEnabled?.youtube !== false;
    } catch {
      return false;
    }
  }

  /**
   * YouTube from the public channel link (no login): average views per video,
   * uploads in the last 30 days, subscribers, best recent video. Public API
   * data, so the subscriber history keeps only the last 30 days and the record
   * is deleted after 30 days without a refresh (youtube-audit-retention).
   */
  private async refreshYoutube(userId: string, profile: any): Promise<"updated" | "failed" | "skipped"> {
    const entry = (profile?.socialMedia || []).find((s: any) => String(s?.platform || "").toLowerCase() === "youtube");
    if (!entry?.handle) {
      await this.insightModel.deleteOne({ userId, platform: "youtube" });
      return "skipped";
    }
    const now = new Date();
    try {
      const collected = await this.youtubeCollector.collect(entry);
      if (!collected) return "failed";
      const existing: any = await this.insightModel.findOne({ userId, platform: "youtube" }).select("followerHistory").lean();
      const followers = Number.isFinite(Number(collected.followersOrSubscribers)) ? Number(collected.followersOrSubscribers) : null;
      const history = nextFollowerHistory(existing?.followerHistory || [], followers, now).filter(
        (p) => now.getTime() - new Date(p.at).getTime() <= YOUTUBE_KEEP_MS,
      );
      await this.insightModel.updateOne(
        { userId, platform: "youtube" },
        { $set: { status: "ok", reason: "", checkedAt: now, followers, followerHistory: history, ...summarizeYoutube(collected.recentPosts as any, now) } },
        { upsert: true },
      );
      return "updated";
    } catch (err: any) {
      this.logger.warn(`YouTube insights for ${userId} failed, will retry: ${err?.message || err}`);
      return "failed";
    }
  }

  /** For one creator (connect, Sync). Never throws. */
  async refreshUser(userId: string, platforms?: Array<"instagram" | "facebook" | "youtube">): Promise<void> {
    try {
      const metaPlatforms = (platforms || ["instagram", "facebook"]).filter((p) => p !== "youtube");
      if (metaInsightsEnabled() && metaPlatforms.length) {
        const connections = await this.connectionModel
          .find({ userId: String(userId), revokedAt: null, platform: { $in: metaPlatforms } })
          .select("+accessToken")
          .lean();
        for (const conn of connections as any[]) await this.refreshConnection(conn);
      }
      if ((!platforms || platforms.includes("youtube")) && (await this.youtubeEnabled())) {
        for (const model of [this.influencerModel, this.photographerModel]) {
          const profile: any = await model.findById(String(userId)).select("_id socialMedia").lean().catch(() => null);
          if (profile) {
            await this.refreshYoutube(String(userId), profile);
            break;
          }
        }
      }
    } catch (err: any) {
      this.logger.warn(`Meta insights refresh skipped: ${err?.message || err}`);
    }
  }

  private async refreshConnection(conn: any): Promise<"updated" | "unavailable" | "failed"> {
    const userId = String(conn.userId);
    const platform = conn.platform as "instagram" | "facebook";
    const now = new Date();
    try {
      let raw;
      let followers: number | null = null;
      if (platform === "instagram") {
        if (!conn.instagramBusinessAccountId) return this.markUnavailable(userId, platform, "failed", now);
        const account = await this.metaOAuthService.fetchInstagramAccount(conn.accessToken, conn.instagramBusinessAccountId);
        followers = account.followersCount;
        raw = await this.metaOAuthService.getInstagramInsights(conn.instagramBusinessAccountId, conn.accessToken, now);
      } else {
        if (!conn.facebookPageId) return this.markUnavailable(userId, platform, "failed", now);
        const pages = await this.metaOAuthService.fetchFacebookPages(conn.accessToken);
        followers = pages.find((p) => p.id === String(conn.facebookPageId))?.followersCount ?? null;
        raw = await this.metaOAuthService.getFacebookPageInsights(conn.facebookPageId, conn.accessToken);
      }
      const existing: any = await this.insightModel.findOne({ userId, platform }).select("followerHistory").lean();
      const summary = summarizeInsights(raw, now);
      await this.insightModel.updateOne(
        { userId, platform },
        {
          $set: {
            status: "ok",
            reason: "",
            checkedAt: now,
            followers,
            followerHistory: nextFollowerHistory(existing?.followerHistory || [], followers, now),
            ...summary,
          },
        },
        { upsert: true },
      );
      return "updated";
    } catch (err) {
      const code = err instanceof MetaGraphError ? err.graphCode : undefined;
      if (code === 190) return this.markUnavailable(userId, platform, "expired", now);
      if (code === 10 || code === 200 || (code != null && code >= 200 && code < 300)) {
        return this.markUnavailable(userId, platform, "no_permission", now);
      }
      // Meta down, rate limit, network: keep last week's figures, try again next run.
      this.logger.warn(`Meta insights for ${platform} connection ${conn._id} failed, will retry: ${(err as any)?.message || err}`);
      return "failed";
    }
  }

  private async markUnavailable(
    userId: string,
    platform: string,
    reason: "no_permission" | "expired" | "failed",
    now: Date,
  ): Promise<"unavailable"> {
    await this.insightModel.updateOne(
      { userId, platform },
      { $set: { status: "unavailable", reason, checkedAt: now } },
      { upsert: true },
    );
    return "unavailable";
  }

  /**
   * Latest weekly Meta follower counts per platform ("instagram" / "facebook"),
   * for the live "Verified via login" labels. Only successful refreshes count.
   */
  async latestMetaFollowers(userId: string): Promise<Map<string, { followers: number; checkedAt: Date }>> {
    const docs: any[] = await this.insightModel
      .find({ userId: String(userId), platform: { $in: ["instagram", "facebook"] }, status: "ok" })
      .select("platform followers checkedAt")
      .lean();
    const out = new Map<string, { followers: number; checkedAt: Date }>();
    for (const d of docs) {
      const n = Number(d?.followers);
      if (d?.followers != null && Number.isFinite(n) && n >= 0 && d?.checkedAt) out.set(d.platform, { followers: n, checkedAt: new Date(d.checkedAt) });
    }
    return out;
  }

  /** The creator's own insights, for their score page. Never offered to anyone else. */
  async getForUser(userId: string) {
    const [docs, connections] = await Promise.all([
      this.insightModel.find({ userId: String(userId) }).lean(),
      this.connectionModel.find({ userId: String(userId), revokedAt: null }).select("platform").lean(),
    ]);
    const connected = new Set((connections as any[]).map((c) => c.platform));
    const meta = metaInsightsEnabled();
    const now = Date.now();
    const order: Record<string, number> = { youtube: 0, instagram: 1, facebook: 2 };
    return {
      enabled: true,
      platforms: (docs as any[])
        .filter((d) =>
          d.platform === "youtube"
            ? d.checkedAt && now - new Date(d.checkedAt).getTime() <= YOUTUBE_KEEP_MS
            : meta && connected.has(d.platform),
        )
        .sort((a, b) => (order[a.platform] ?? 9) - (order[b.platform] ?? 9))
        .map((d) => ({
          platform: d.platform,
          status: d.status,
          reason: d.reason || "",
          checkedAt: d.checkedAt,
          followers: d.followers,
          followerChange: followerChange(d.followerHistory || []),
          avgReachPerPost: d.avgReachPerPost,
          postsMeasured: d.postsMeasured || 0,
          recentUploads: d.recentUploads ?? null,
          reach30d: d.reach30d,
          views30d: d.views30d,
          bestPost: d.bestPost || null,
        })),
    };
  }
}
