import { Injectable, Logger, Optional } from "@nestjs/common";
import { InjectModel } from "@nestjs/mongoose";
import { Cron } from "@nestjs/schedule";
import { Model } from "mongoose";
import { PriceChangesService } from "../price-changes/price-changes.service";
import { SocialAccountVerificationService } from "../social-account-verification/social-account-verification.service";
import { SingleInstance } from "../utils/single-instance";
import { CreatorInsightsService } from "./creator-insights.service";
import {
  META_AUTO,
  MetaPlatform,
  entryForConnection,
  metaTierDecision,
} from "./meta-auto-verify";

type ProfileType = "Influencer" | "Photographer";
const PLATFORMS: MetaPlatform[] = ["instagram", "facebook"];
const LABEL: Record<MetaPlatform, string> = { instagram: "Instagram", facebook: "Facebook Page" };

/**
 * Verifies Instagram/Facebook accounts the creator connected through Meta login
 * (rules in meta-auto-verify.ts): on connect, and nightly at 03:20 IST for
 * accounts already connected. Withdraws those automatic decisions when the
 * account is no longer connected. Mismatched tiers are left for admin.
 */
@Injectable()
export class MetaAutoVerifyService {
  private readonly logger = new Logger(MetaAutoVerifyService.name);

  constructor(
    @InjectModel("SocialOAuthConnection") private readonly connectionModel: Model<any>,
    @InjectModel("Influencer") private readonly influencerModel: Model<any>,
    @InjectModel("Photographer") private readonly photographerModel: Model<any>,
    private readonly verification: SocialAccountVerificationService,
    private readonly creatorInsights: CreatorInsightsService,
    @Optional() private readonly priceChanges?: PriceChangesService,
  ) {}

  private modelFor(type: ProfileType): Model<any> {
    return type === "Photographer" ? this.photographerModel : this.influencerModel;
  }

  /**
   * Verifies one creator's connected Meta accounts. `justConnected` names the
   * platform connected a moment ago (the connect step already matched the profile).
   * Never throws.
   */
  async verifyUser(
    userId: string,
    justConnected?: MetaPlatform,
  ): Promise<{ ownership: number; tier: number }> {
    const done = { ownership: 0, tier: 0 };
    try {
      const connections: any[] = await this.connectionModel
        .find({ userId: String(userId), revokedAt: null, platform: { $in: PLATFORMS } })
        .select("userType platform handle facebookPageId followersCount connectedAt")
        .lean();
      const creators = connections.filter(
        (c) => c.userType === "Influencer" || c.userType === "Photographer",
      );
      if (!creators.length) return done;
      const profileType = creators[0].userType as ProfileType;
      const profile: any = await this.modelFor(profileType)
        .findById(userId)
        .select("socialMedia")
        .lean();
      if (!profile) return done;
      const weekly = await this.creatorInsights.latestMetaFollowers(userId).catch(() => new Map());
      const statuses = await this.verification
        .statusesForProfiles(profileType, [{ _id: userId, socialMedia: profile.socialMedia }])
        .then((m) => m.get(String(userId)))
        .catch(() => undefined);
      const now = new Date();

      for (const conn of creators) {
        const entry = entryForConnection(profile.socialMedia, conn, conn.platform === justConnected);
        if (!entry) continue;
        if (
          await this.verification.recordAutomaticOwnershipDecision({
            profileType,
            profileId: String(userId),
            entry,
            decidedByName: META_AUTO.decidedByName,
            note: `Creator logged in to this ${LABEL[conn.platform as MetaPlatform]} through Meta.`,
            now,
          })
        ) {
          done.ownership++;
        }

        const w = weekly.get(conn.platform);
        const followers =
          w && conn.connectedAt && w.checkedAt >= new Date(conn.connectedAt)
            ? w.followers
            : conn.followersCount;
        const tierStatus = statuses?.get(String(entry.socialAccountId))?.tier;
        const outcome = metaTierDecision(entry, tierStatus, followers);
        if (outcome.action !== "verify") continue;
        await this.verification.recordAutomaticTierDecision({
          profileType,
          profileId: String(userId),
          entry,
          decidedByName: META_AUTO.decidedByName,
          note: `${Number(followers).toLocaleString("en-IN")} followers verified through Meta login match ${outcome.tier}.`,
          now,
          markAutoApplied: false,
        });
        done.tier++;
        if (profileType === "Influencer" && this.priceChanges && entry.socialAccountId && entry.tier) {
          await this.priceChanges
            .approveWithinVerifiedTier(String(userId), String(entry.socialAccountId), String(entry.tier), "system")
            .catch(() => {});
        }
      }
    } catch (err: any) {
      this.logger.warn(`Meta auto-verify failed for ${userId}: ${err?.message || err}`);
    }
    return done;
  }

  /** Back to pending when the creator disconnects. Never throws. */
  async withdraw(userId: string, profileType: string, platforms: MetaPlatform[]): Promise<number> {
    if (profileType !== "Influencer" && profileType !== "Photographer") return 0;
    try {
      return await this.verification.withdrawAutomaticDecisions({
        profileType,
        profileId: String(userId),
        platformKeys: platforms,
        decidedByName: META_AUTO.decidedByName,
        reason: "meta_disconnected",
        note: "Meta connection removed, so the automatic verification was withdrawn.",
      });
    } catch (err: any) {
      this.logger.warn(`Meta auto-verify withdraw failed for ${userId}: ${err?.message || err}`);
      return 0;
    }
  }

  @Cron("20 3 * * *", { timeZone: "Asia/Kolkata", name: "metaAutoVerify" })
  @SingleInstance()
  async nightly(): Promise<void> {
    try {
      const result = await this.run();
      if (result.ownership || result.tier || result.withdrawn) {
        this.logger.log(
          `Meta auto-verify: ${result.ownership} ownership, ${result.tier} tier verified; ${result.withdrawn} withdrawn`,
        );
      }
    } catch (err: any) {
      this.logger.error(`Meta auto-verify nightly failed: ${err?.message || err}`);
    }
  }

  /** Every connected creator, then withdraws automatic decisions with no connection left. */
  async run(): Promise<{ ownership: number; tier: number; withdrawn: number }> {
    const total = { ownership: 0, tier: 0, withdrawn: 0 };
    const connections: any[] = await this.connectionModel
      .find({ revokedAt: null, platform: { $in: PLATFORMS }, userType: { $in: ["Influencer", "Photographer"] } })
      .select("userId platform")
      .lean();
    const active = new Set(connections.map((c) => `${c.userId}:${c.platform}`));
    for (const userId of new Set(connections.map((c) => String(c.userId)))) {
      const r = await this.verifyUser(userId);
      total.ownership += r.ownership;
      total.tier += r.tier;
    }
    // Disconnected some other way (e.g. removed on Facebook): withdraw.
    const autoStates: any[] = await this.verification.automaticStates(META_AUTO.decidedByName, PLATFORMS);
    for (const s of autoStates) {
      if (active.has(`${s.profileId}:${s.platformKey}`)) continue;
      total.withdrawn += await this.withdraw(String(s.profileId), String(s.profileType), [s.platformKey]);
    }
    return total;
  }
}
