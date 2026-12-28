import { canonicalPlatformKey, newSocialAccountId } from "../utils/social-account.util";
import { formatIstDate } from "../utils/ist-date.util";
import { endOfIstDay } from "../campaigns/campaign-deadlines.util";
import {
  BadRequestException,
  ForbiddenException,
  HttpException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from "@nestjs/common";
import { MetaAutoVerifyService } from "./meta-auto-verify.service";
import { InjectModel } from "@nestjs/mongoose";
import { Model, Types } from "mongoose";
import * as jwt from "jsonwebtoken";
import { getJwtSecret } from "../auth/jwt-secret";
import { RazorpayService } from "../payment/razorpay.service";
import { MetaOAuthService } from "../meta-oauth/meta-oauth.service";
import {
  MetaConnectError,
  MetaConnectErrorCode,
  MetaConnectErrorDetails,
  pickMetaAccount,
} from "../meta-oauth/meta-account-picker";
import { purgeMetaPlatformData } from "../meta-oauth/meta-data-purge";
import { ProfileVerificationService } from "../profile-verification/profile-verification.service";
import { CollaborationScoreRulesService } from "./collaboration-score-rules.service";
import { profileFingerprint } from "./profile-fingerprint.util";
import { followerEngagement } from "./follower-engagement.util";
import { CollaborationScoreAiService } from "./collaboration-score-ai.service";
import { CollaborationScoreSettingsService } from "./collaboration-score-settings.service";
import { YoutubeCollectorService } from "./collectors/youtube-collector.service";
import { InstagramCollectorService } from "./collectors/instagram-collector.service";
import { FacebookCollectorService } from "./collectors/facebook-collector.service";
import { LinkedinCollectorService } from "./collectors/linkedin-collector.service";
import { CurrentYoutube, LiveMetaConnection, platformSources } from "./platform-sources.util";
import { CreatorInsightsService, metaInsightsEnabled } from "./creator-insights.service";
import { SocialAccountVerificationService, toSocialProfileType } from "../social-account-verification/social-account-verification.service";
import {
  CollaborationScorePlatform,
  CollectedPlatformData,
  ProfileCollector,
} from "./collectors/collector.interface";
import {
  buildSyncSnapshot,
  hashSnapshot,
} from "./collaboration-score-sync.util";
import { COLLABORATION_AUDIT_PLATFORMS } from "../database/schemas/collaboration-audit.schema";
import { paymentAmountRupees } from "../payment/payment-amount.util";
import { canOpenProfile } from "../utils/profile-eligibility.util";

type CollaborationScoreUserType = "Influencer" | "Brand" | "Photographer";
type AuditTrigger = "USER" | "ADMIN" | "SYSTEM_NIGHTLY" | "SYSTEM_CONNECT";

export interface SyncPlatformStatus {
  platform: CollaborationScorePlatform;
  lastSyncedAt: Date | null;
  hasChanges: boolean;
}

export interface SocialConnectionDetail {
  handle: string | null;
  followersCount: number | null;
  connectedAt: Date;
}

// Fields a brand-role caller is allowed to see, per spec: "Never show AI
// prompts. Never show internal calculations." Enforced server-side here,
// not just hidden in the UI.
const BRAND_SAFE_FIELDS = [
  "userId",
  "userType",
  "collaborationScore",
  "campaignReadiness",
  "trendstarzRecommended",
  // pricingSuggestion is intentionally excluded — it's guidance for the
  // creator only (self/admin see the full audit), never shown to other users.
  "categoryMatch",
  "portfolioScore",
  "createdAt",
] as const;

function toObjectId(value: string) {
  return new Types.ObjectId(value);
}


const META_CONNECT_STATE_PURPOSE = "meta_connect_state";

@Injectable()
export class CollaborationScoreService {
  private readonly logger = new Logger(CollaborationScoreService.name);
  private readonly collectors: Record<
    CollaborationScorePlatform,
    ProfileCollector
  >;

  constructor(
    @InjectModel("CollaborationAudit") private readonly auditModel: Model<any>,
    @InjectModel("Influencer") private readonly influencerModel: Model<any>,
    @InjectModel("Brand") private readonly brandModel: Model<any>,
    @InjectModel("Photographer") private readonly photographerModel: Model<any>,
    @InjectModel("Payment") private readonly paymentModel: Model<any>,
    @InjectModel("Transaction") private readonly transactionModel: Model<any>,
    @InjectModel("SocialOAuthConnection")
    private readonly connectionModel: Model<any>,
    @InjectModel("CollaborationSyncStatus")
    private readonly syncStatusModel: Model<any>,
    private readonly profileVerificationService: ProfileVerificationService,
    private readonly rulesService: CollaborationScoreRulesService,
    private readonly aiService: CollaborationScoreAiService,
    private readonly settingsService: CollaborationScoreSettingsService,
    private readonly razorpayService: RazorpayService,
    private readonly metaOAuthService: MetaOAuthService,
    private readonly socialVerification: SocialAccountVerificationService,
    private readonly creatorInsights: CreatorInsightsService,
    youtubeCollector: YoutubeCollectorService,
    instagramCollector: InstagramCollectorService,
    facebookCollector: FacebookCollectorService,
    linkedinCollector: LinkedinCollectorService,
    @Optional() private readonly metaAutoVerify?: MetaAutoVerifyService,
  ) {
    this.collectors = {
      YouTube: youtubeCollector,
      Instagram: instagramCollector,
      Facebook: facebookCollector,
      LinkedIn: linkedinCollector,
    };
  }

  private assertAdmin(actor: any) {
    if (String(actor?.role || "").toLowerCase() !== "admin") {
      throw new ForbiddenException("Admin access required");
    }
  }

  private modelForUserType(userType: CollaborationScoreUserType): Model<any> {
    if (userType === "Brand") return this.brandModel;
    if (userType === "Photographer") return this.photographerModel;
    return this.influencerModel;
  }

  private matchPlatform(
    platformName: string,
  ): CollaborationScorePlatform | null {
    const normalized = String(platformName || "")
      .trim()
      .toLowerCase();
    if (normalized === "youtube") return "YouTube";
    if (normalized === "instagram") return "Instagram";
    if (normalized === "facebook") return "Facebook";
    if (normalized === "linkedin") return "LinkedIn";
    return null;
  }

  private async collectPlatforms(
    profile: any,
    platformsEnabled: Record<string, boolean>,
    userId: string,
  ): Promise<CollectedPlatformData[]> {
    const entries: any[] = Array.isArray(profile?.socialMedia)
      ? profile.socialMedia
      : [];
    const results: CollectedPlatformData[] = [];
    for (const entry of entries) {
      const platform = this.matchPlatform(entry?.platform);
      if (!platform) continue;
      if (platformsEnabled[platform.toLowerCase()] === false) continue;
      const collected = await this.collectors[platform].collect(entry, userId);
      if (collected) results.push(collected);
    }
    return results;
  }

  private bioTextFor(profile: any): string {
    return String(
      profile?.description ||
        profile?.expertiseArea ||
        profile?.professionalStatus ||
        "",
    ).trim();
  }

  private categoriesFor(
    profile: any,
    userType: CollaborationScoreUserType,
  ): string[] {
    if (userType === "Photographer") return profile?.skills || [];
    const categories: string[] = Array.isArray(profile?.categories)
      ? profile.categories
      : [];
    const primary = profile?.influencerCategory
      ? [profile.influencerCategory]
      : [];
    return Array.from(new Set([...primary, ...categories]));
  }

  /**
   * Anonymous, pre-registration teaser — no userId, nothing persisted. Only
   * YouTube is supported: Instagram/Facebook/LinkedIn collectors read
   * self-reported data off an existing profile, so there's no honest score
   * to give a visitor who hasn't registered yet.
   */
  async previewFromYoutubeUrl(youtubeUrl: string): Promise<{
    platform: "YouTube";
    handle: string;
    previewScore: number;
    confidence: number;
    confidenceReason: string;
  }> {
    const handle = String(youtubeUrl || "").trim();
    if (!handle)
      throw new BadRequestException("A YouTube channel URL is required");

    const settings = await this.settingsService.getSettings();
    if (!settings.anonymousPreviewEnabled) {
      throw new BadRequestException(
        "The free score preview is currently unavailable. Please register to check your score.",
      );
    }

    const collected = await this.collectors.YouTube.collect({ handle });
    if (!collected) {
      throw new BadRequestException(
        "Could not find a public YouTube channel at that URL. Please check the link and try again.",
      );
    }

    const { previewScore } = this.rulesService.computePreviewScores(
      [collected],
      settings,
    );

    return {
      platform: "YouTube",
      handle: collected.handle,
      previewScore,
      confidence: collected.confidence,
      confidenceReason: collected.confidenceReason,
    };
  }

  /**
   * Whether the creator's next self-check is free. The first check is free
   * (freeAuditCount), then one free re-check every reanalysisCooldownDays,
   * counted from their last free self-check; 0 days = only the first is free.
   * A paid re-check (any time, after a change) doesn't move the free date.
   */
  private async freeCheckStatus(
    userId: string,
    settings: { freeAuditCount: number; reanalysisCooldownDays: number },
  ): Promise<{ free: boolean; nextFreeAt: Date | null }> {
    const priorCount = await this.auditModel.countDocuments({ userId: String(userId) });
    if (priorCount < (settings.freeAuditCount ?? 0)) return { free: true, nextFreeAt: null };
    const days = Number(settings.reanalysisCooldownDays) || 0;
    if (days <= 0) return { free: false, nextFreeAt: null };
    const lastFree: any = await this.auditModel
      .findOne({ userId: String(userId), triggeredBy: "USER", isPaid: { $ne: true } })
      .sort({ createdAt: -1 })
      .select("createdAt")
      .lean();
    if (!lastFree?.createdAt) return { free: true, nextFreeAt: null };
    const nextFreeAt = new Date(new Date(lastFree.createdAt).getTime() + days * 24 * 60 * 60 * 1000);
    return Date.now() >= nextFreeAt.getTime() ? { free: true, nextFreeAt: null } : { free: false, nextFreeAt };
  }

  /**
   * Has the creator changed anything the score reads since `audit`: their
   * profile (see profileFingerprint) or, after a Sync, their connected
   * accounts? An audit saved before fingerprints existed counts as changed, so
   * nobody is locked out by the upgrade.
   */
  private async changesSince(
    audit: any,
    userId: string,
    role: any,
  ): Promise<{ profileChanged: boolean; platformChanges: boolean }> {
    const syncStatus = await this.getSyncStatus(userId);
    let profileChanged = true;
    if (audit?.profileFingerprint) {
      try {
        profileChanged = (await this.currentProfileFingerprint(userId, role || audit.userType)) !== audit.profileFingerprint;
      } catch {
        profileChanged = false;
      }
    }
    return { profileChanged, platformChanges: syncStatus.hasChanges };
  }

  private async currentProfileFingerprint(userId: string, role: any): Promise<string> {
    const snapshot = await this.profileVerificationService.getCompletionSnapshot(userId, role);
    if (snapshot.userType === "User") throw new NotFoundException("No profile");
    const profile = await this.modelForUserType(snapshot.userType as CollaborationScoreUserType)
      .findById(userId)
      .lean();
    if (!profile) throw new NotFoundException("Profile not found");
    const eligibility = this.profileVerificationService.buildEligibility(
      profile,
      snapshot.flags,
      snapshot.userType as CollaborationScoreUserType,
    );
    return profileFingerprint({ profile, completion: snapshot.completion, flags: snapshot.flags, eligibility });
  }

  /** Re-Analyze needs a change first (admin switch "requireSyncBeforeReanalysis"). */
  private async assertChangedSince(audit: any, userId: string, role: any, settings: any): Promise<void> {
    if (!settings.requireSyncBeforeReanalysis) return;
    const { profileChanged, platformChanges } = await this.changesSince(audit, userId, role);
    if (!profileChanged && !platformChanges) {
      throw new BadRequestException(
        "Nothing has changed since your last score. Make one of the suggested improvements, or sync your accounts, then try again.",
      );
    }
  }

  /**
   * Runs one audit end-to-end and persists it. Read-only against the
   * Influencer/Brand/Photographer collections — never writes
   * profileQualityScore/profileQualityLabel/profileTier/verifiedByTrendStarz/
   * verificationStatus. Those stay owned exclusively by
   * ProfileVerificationService.
   */
  async runAudit(
    userId: string,
    role: any,
    trigger: AuditTrigger = "USER",
    opts: {
      skipFreeGate?: boolean;
      isPaid?: boolean;
      /** SYSTEM_CONNECT only: the platform whose first connection earned this free score. */
      connectPlatform?: "instagram" | "facebook";
    } = {},
  ) {
    const startedAt = Date.now();
    const settings = await this.settingsService.getSettings();

    // Self-checks: free when due (first check, then monthly), and a re-check
    // only after a change. A paid re-check passed both when it was ordered.
    if (trigger === "USER" && !opts.skipFreeGate) {
      const free = await this.freeCheckStatus(userId, settings);
      if (!free.free) {
        throw new HttpException(
          {
            code: "PAYMENT_REQUIRED",
            message: free.nextFreeAt
              ? `Your free check is used. Your next free check is on ${formatIstDate(free.nextFreeAt)}, or re-check now for ₹${settings.reanalysisFeeRupees}.`
              : `Your free check is used. Re-check for ₹${settings.reanalysisFeeRupees}.`,
          },
          402,
        );
      }
      const previous: any = await this.auditModel
        .findOne({ userId: String(userId), isCurrent: true })
        .select("profileFingerprint userType")
        .lean();
      if (previous) await this.assertChangedSince(previous, userId, role, settings);
    }

    const snapshot =
      await this.profileVerificationService.getCompletionSnapshot(userId, role);
    if (snapshot.userType === "User") {
      throw new NotFoundException(
        "TrendScore is not available for this account type",
      );
    }
    const userType = snapshot.userType as CollaborationScoreUserType;
    const { completion, flags } = snapshot;
    const profile = await this.modelForUserType(userType)
      .findById(userId)
      .lean();
    if (!profile) throw new NotFoundException("Profile not found");

    const eligibility = this.profileVerificationService.buildEligibility(
      profile,
      flags,
      userType,
    );
    const collectedPlatforms = await this.collectPlatforms(
      profile,
      settings.platformsEnabled as unknown as Record<string, boolean>,
      String(userId),
    );

    let aiResult = null;
    let aiUsed = false;
    let aiInputTokens = 0;
    let aiOutputTokens = 0;
    let aiCostUsd = 0;

    // Free checks never call AI, whatever the switch says: only a paid
    // re-check does, and only while admin has AI on. Admin re-runs, the
    // nightly re-score and the score on connecting are always standard.
    const useAi = settings.aiEnabled === true && trigger === "USER" && opts.isPaid === true;
    if (useAi) {
      try {
        const aiCall = await this.aiService.analyzeContentSync({
          userId: String(userId),
          bioText: this.bioTextFor(profile),
          categories: this.categoriesFor(profile, userType),
          platforms: collectedPlatforms,
        });
        aiResult = aiCall.result;
        aiUsed = true;
        aiInputTokens = aiCall.inputTokens;
        aiOutputTokens = aiCall.outputTokens;
        aiCostUsd = aiCall.costUsd;
      } catch {
        // AI failure never blocks the rules-only score from being produced.
        aiResult = null;
        aiUsed = false;
      }
    }

    // The number is always the standard score, so paying never changes a
    // creator's ranking. An AI review is kept beside it (aiAnalysis) as advice.
    const scores = this.rulesService.computeScores({
      profile,
      userType,
      completion,
      flags,
      eligibility,
      collectedPlatforms,
      settings,
      aiResult: null,
    });

    const previousCurrent: any = await this.auditModel
      .findOne({ userId: String(userId), isCurrent: true })
      .lean();
    const nextVersion = (previousCurrent?.version || 0) + 1;

    let created: any;
    try {
      created = await this.auditModel.create({
        userId: String(userId),
        userType,
        version: nextVersion,
        isCurrent: true,
        platformsCollected: collectedPlatforms.map((p) => ({
          platform: p.platform,
          method: p.method,
          handle: p.handle,
          collectedAt: p.collectedAt,
          // Read by us only (never typed-in): the figure brands see as verified.
          followers: p.method === "API" && Number.isFinite(Number(p.followersOrSubscribers)) ? Number(p.followersOrSubscribers) : null,
          raw: p.raw,
          confidence: p.confidence,
          confidenceReason: p.confidenceReason,
          engagementNote: followerEngagement(p)?.note ?? "",
          miniScore: this.rulesService.platformMiniScore(p, settings),
        })),
        profileCompletenessScore: scores.profileCompletenessScore,
        contentQualityScore: scores.contentQualityScore,
        postingConsistencyScore: scores.postingConsistencyScore,
        professionalBrandingScore: scores.professionalBrandingScore,
        campaignReadinessScore: scores.campaignReadinessScore,
        collaborationScore: scores.collaborationScore,
        portfolioScore: scores.portfolioScore,
        campaignReadiness: scores.campaignReadiness,
        trendstarzRecommended: scores.trendstarzRecommended,
        trendstarzRecommendedMinScore: scores.trendstarzRecommendedMinScore,
        scoreWeights: { ...settings.scoreWeights },
        pricingSuggestion: scores.pricingSuggestion,
        connectPlatform: trigger === "SYSTEM_CONNECT" ? opts.connectPlatform || "" : "",
        profileFingerprint: profileFingerprint({ profile, completion, flags, eligibility }),
        categoryMatch: scores.categoryMatch,
        aiAnalysis: aiResult,
        aiUsed,
        scoringMethod: aiUsed ? "standard+ai" : "standard",
        aiModel: aiUsed ? settings.aiModel : null,
        aiCallType: aiUsed ? "sync" : null,
        aiInputTokens,
        aiOutputTokens,
        aiCostUsd,
        strengths: scores.strengths,
        improvements: scores.improvements,
        recommendations: scores.recommendations,
        nextSteps: scores.nextSteps,
        status: "completed",
        triggeredBy: trigger,
        isPaid: !!opts.isPaid,
        durationMs: Date.now() - startedAt,
      });
    } catch (err: any) {
      // Unique index on {userId, version} — a concurrent request (double
      // click, refresh-and-retry, two open tabs) already created this same
      // next version first. Fail fast with a clear message instead of a
      // raw duplicate-key error.
      if (err?.code === 11000) {
        throw new BadRequestException(
          "An audit is already being generated for this account. Please wait a moment and try again.",
        );
      }
      throw err;
    }

    // Retire the older version only once the new one is saved: retiring it
    // first left the user with no current score whenever the save failed.
    await this.retireOlderAudits(String(userId), created._id);

    await this.recordSyncBaseline(String(userId), collectedPlatforms);

    return created.toObject();
  }

  /**
   * Leaves only the highest version current — not "the one this call made":
   * when two runs overlap, the one that finishes last may hold the older version.
   */
  async retireOlderAudits(userId: string, fallbackId: unknown): Promise<void> {
    const newest: any = await this.auditModel
      .findOne({ userId, isCurrent: true }, "_id", { sort: { version: -1 } })
      .lean();
    await this.auditModel.updateMany(
      { userId, isCurrent: true, _id: { $ne: newest?._id ?? fallbackId } },
      { $set: { isCurrent: false } },
    );
  }

  /**
   * Re-establishes the Sync baseline after every successful audit (free,
   * paid, nightly, admin, or connect-triggered) — a Sync click's fresh
   * snapshot is always compared against what the *current* score is based
   * on, never against a stale prior sync. Never touches auditModel; purely
   * bookkeeping for the free Sync/paid Re-analyze gate.
   */
  private async recordSyncBaseline(
    userId: string,
    collectedPlatforms: CollectedPlatformData[],
  ): Promise<void> {
    if (!collectedPlatforms.length) return;
    const set: Record<string, unknown> = { userId };
    for (const collected of collectedPlatforms) {
      const hash = hashSnapshot(buildSyncSnapshot(collected));
      set[`platforms.${collected.platform}.lastAuditHash`] = hash;
      set[`platforms.${collected.platform}.hasChanges`] = false;
    }
    await this.syncStatusModel.updateOne(
      { userId },
      { $set: set },
      { upsert: true },
    );
  }

  /**
   * Per-platform Sync state (Instagram/Facebook/YouTube/LinkedIn) — read-only,
   * used both by the Score Center's "Platform Status" section and to fold
   * `hasChanges` into `canReanalyze` in getAuditForUser below.
   */
  async getSyncStatus(
    userId: string,
  ): Promise<{ platforms: SyncPlatformStatus[]; hasChanges: boolean }> {
    const doc: any = await this.syncStatusModel
      .findOne({ userId: String(userId) })
      .lean();
    const platformsMap: Record<string, any> = doc?.platforms || {};
    const platforms: SyncPlatformStatus[] = COLLABORATION_AUDIT_PLATFORMS.map(
      (platform) => {
        const entry = platformsMap[platform];
        return {
          platform,
          lastSyncedAt: entry?.lastSyncedAt || null,
          hasChanges: !!entry?.hasChanges,
        };
      },
    );    return { platforms, hasChanges: platforms.some((p) => p.hasChanges) };
  }

  /**
   * Free, explicit "Sync Latest Profile" — fetches fresh data from every
   * connected platform and compares it against the snapshot captured at the
   * last real audit (see recordSyncBaseline). Never scores anything, never
   * calls AI, never creates a CollaborationAudit, never charges — purely
   * updates CollaborationSyncStatus so the Re-analyze button knows whether
   * paying for a re-analysis is actually worth it.
   */
  async syncLatestProfile(
    userId: string,
    role: any,
  ): Promise<{ platforms: SyncPlatformStatus[]; hasChanges: boolean }> {
    const settings = await this.settingsService.getSettings();
    if (!settings.syncEnabled || !settings.allowManualSync) {
      throw new BadRequestException("Manual sync is currently unavailable.");
    }

    if (settings.syncCooldownMinutes > 0) {
      const existing: any = await this.syncStatusModel
        .findOne({ userId: String(userId) })
        .lean();
      const lastSyncedTimes: number[] = Object.values(existing?.platforms || {})
        .map((p: any) =>
          p?.lastSyncedAt ? new Date(p.lastSyncedAt).getTime() : 0,
        )
        .filter((t: number) => t > 0);
      const mostRecent = lastSyncedTimes.length
        ? Math.max(...lastSyncedTimes)
        : 0;
      if (
        mostRecent &&
        Date.now() - mostRecent < settings.syncCooldownMinutes * 60 * 1000
      ) {
        throw new BadRequestException(
          "Please wait a bit before syncing again.",
        );
      }
    }

    const currentAudit = await this.auditModel
      .findOne({ userId: String(userId), isCurrent: true })
      .select("_id")
      .lean();
    if (!currentAudit) {
      throw new BadRequestException(
        "Generate your free TrendScore first.",
      );
    }

    const snapshot =
      await this.profileVerificationService.getCompletionSnapshot(userId, role);
    if (snapshot.userType === "User") {
      throw new NotFoundException(
        "TrendScore is not available for this account type",
      );
    }
    const userType = snapshot.userType as CollaborationScoreUserType;
    const profile = await this.modelForUserType(userType)
      .findById(userId)
      .lean();
    if (!profile) throw new NotFoundException("Profile not found");

    const collectedPlatforms = await this.collectPlatforms(
      profile,
      settings.platformsEnabled as unknown as Record<string, boolean>,
      String(userId),
    );

    const existing: any = await this.syncStatusModel
      .findOne({ userId: String(userId) })
      .lean();
    const existingPlatforms: Record<string, any> = existing?.platforms || {};

    const set: Record<string, unknown> = { userId: String(userId) };
    const now = new Date();
    // Keyed by platform so the final response reflects what was just
    // computed, not a re-read of the mocked/eventually-consistent doc.
    const freshByPlatform: Record<
      string,
      { lastSyncedAt: Date; hasChanges: boolean }
    > = {};
    for (const collected of collectedPlatforms) {
      const snap = buildSyncSnapshot(collected);
      const hash = hashSnapshot(snap);
      const lastAuditHash =
        existingPlatforms[collected.platform]?.lastAuditHash ?? null;
      // No baseline yet (e.g. an audit that predates this feature) — treat
      // as "nothing to compare," not as a false-positive change.
      const hasChanges = lastAuditHash != null && hash !== lastAuditHash;
      freshByPlatform[collected.platform] = { lastSyncedAt: now, hasChanges };
      set[`platforms.${collected.platform}.lastSyncedAt`] = now;
      set[`platforms.${collected.platform}.hasChanges`] = hasChanges;
      set[`platforms.${collected.platform}.snapshotHash`] = hash;
      set[`platforms.${collected.platform}.latestSnapshot`] = snap;
    }
    if (collectedPlatforms.length) {
      await this.syncStatusModel.updateOne(
        { userId: String(userId) },
        { $set: set },
        { upsert: true },
      );
    }

    const platforms: SyncPlatformStatus[] = COLLABORATION_AUDIT_PLATFORMS.map(
      (platform) => {
        const fresh = freshByPlatform[platform];
        if (fresh)
          return {
            platform,
            lastSyncedAt: fresh.lastSyncedAt,
            hasChanges: fresh.hasChanges,
          };
        const entry = existingPlatforms[platform];
        return {
          platform,
          lastSyncedAt: entry?.lastSyncedAt || null,
          hasChanges: !!entry?.hasChanges,
        };
      },
    );
    // Sync also refreshes the creator's weekly insights (not awaited; never throws).
    void this.creatorInsights.refreshUser(userId);
    return { platforms, hasChanges: platforms.some((p) => p.hasChanges) };
  }

  /**
   * Source labels plus admin ownership checks: a platform whose account an admin
   * verified (and whose handle has not changed since) is marked ownershipVerified.
   * Never fails the score answer — on error the labels go out without it.
   */
  private async platformSourcesFor(audit: any) {
    const verified = new Set<string>();
    let youtube: CurrentYoutube | undefined;
    try {
      const userId = String(audit?.userId || "");
      const model = audit?.userType === "Photographer" ? this.photographerModel : audit?.userType === "Brand" ? this.brandModel : this.influencerModel;
      const profile: any = Types.ObjectId.isValid(userId)
        ? await model.findById(userId).select("socialMedia.platform socialMedia.handle socialMedia.tier socialMedia.socialAccountId").lean()
        : null;
      if (profile) {
        const statuses = await this.socialVerification.statusesForProfiles(toSocialProfileType(audit.userType), [profile]);
        const perAccount = statuses.get(String(profile._id));
        for (const entry of profile.socialMedia || []) {
          const label = this.matchPlatform(entry?.platform);
          if (label && perAccount?.get(String(entry?.socialAccountId))?.ownership === "verified") verified.add(label);
        }
        youtube = await this.currentYoutube(userId, profile.socialMedia);
      }
    } catch (err: any) {
      this.logger.warn(`Ownership labels skipped: ${err?.message || err}`);
    }
    return platformSources(audit, new Date(), verified, await this.liveMetaConnections(String(audit?.userId || "")), youtube);
  }

  /**
   * The YouTube channel on the profile now and the latest nightly check of it, so a
   * score that read an older channel doesn't show that channel's count. Undefined on
   * a lookup error (labels then follow the score, as before).
   */
  private async currentYoutube(userId: string, socialMedia: any[]): Promise<CurrentYoutube | undefined> {
    try {
      const entry = (socialMedia || []).find((e: any) => this.matchPlatform(e?.platform) === "YouTube");
      if (!entry?.handle) return { profileHandle: null };
      const obs: any = entry.socialAccountId
        ? await this.connectionModel.db
            .collection("social_account_observations")
            .findOne(
              { profileId: userId, socialAccountId: String(entry.socialAccountId), source: "youtube" },
              { projection: { observedHandle: 1, observedFollowersCount: 1, capturedAt: 1 } },
            )
        : null;
      return {
        profileHandle: String(entry.handle),
        observation: obs
          ? { handle: String(obs.observedHandle ?? ""), followers: obs.observedFollowersCount ?? null, capturedAt: obs.capturedAt ?? null }
          : null,
      };
    } catch {
      return undefined;
    }
  }

  /**
   * The creator's current Instagram/Facebook connections, for the source labels.
   * Followers come from the latest weekly refresh when there is one, otherwise
   * from connect time. On a lookup error: undefined, so the labels fall back to
   * what the stored score says.
   */
  private async liveMetaConnections(userId: string): Promise<LiveMetaConnection[] | undefined> {
    if (!userId) return undefined;
    try {
      const [connections, weekly] = await Promise.all([
        this.connectionModel.find({ userId, revokedAt: null }).select("platform followersCount connectedAt").lean(),
        this.creatorInsights.latestMetaFollowers(userId),
      ]);
      const out: LiveMetaConnection[] = [];
      for (const c of (connections as any[]) || []) {
        const platform = c?.platform === "instagram" ? "Instagram" : c?.platform === "facebook" ? "Facebook" : null;
        if (!platform) continue;
        const fresh = weekly.get(c.platform);
        const atConnect = Number(c?.followersCount);
        const connectedAt = c?.connectedAt ? new Date(c.connectedAt) : null;
        const useWeekly = !!fresh && (!connectedAt || fresh.checkedAt.getTime() >= connectedAt.getTime());
        out.push({
          platform,
          followers: useWeekly ? fresh!.followers : c?.followersCount != null && Number.isFinite(atConnect) && atConnect >= 0 ? atConnect : null,
          checkedAt: useWeekly ? fresh!.checkedAt : connectedAt,
        });
      }
      return out;
    } catch (err: any) {
      this.logger.warn(`Live connection labels skipped: ${err?.message || err}`);
      return undefined;
    }
  }

  /** The fields canOpenProfile needs, from whichever account kind owns this id. */
  private async profileForVisibility(userId: string): Promise<any> {
    if (!Types.ObjectId.isValid(String(userId))) return null;
    const select = "status isDeleted accountStatus profileVisibility";
    for (const model of [this.influencerModel, this.photographerModel, this.brandModel]) {
      const found = await model.findById(userId).select(select).lean();
      if (found) return found;
    }
    return null;
  }

  async getAuditForUser(targetUserId: string, requester: any) {
    const audit: any = await this.auditModel
      .findOne({ userId: String(targetUserId), isCurrent: true })
      .lean();
    if (!audit)
      throw new NotFoundException(
        "No TrendScore audit found for this user",
      );

    const requesterId = String(
      requester?.userId || requester?.sub || requester?.id || "",
    ).trim();
    const isSelf = requesterId && requesterId === String(targetUserId);
    const isAdmin = String(requester?.role || "").toLowerCase() === "admin";
    const isBrand = String(requester?.role || "").toLowerCase() === "brand";

    if (isSelf || isAdmin) {
      const settings = await this.settingsService.getSettings();
      const role = isSelf ? requester?.role : audit.userType;
      const [free, changes] = await Promise.all([
        this.freeCheckStatus(targetUserId, settings),
        this.changesSince(audit, targetUserId, role),
      ]);
      const hasChanges = changes.profileChanged || changes.platformChanges;
      const { profileFingerprint: _fingerprint, ...rest } = audit;
      return {
        ...rest,
        // Free monthly or paid early: either way only after a change (when required).
        canReanalyze: !settings.requireSyncBeforeReanalysis || hasChanges,
        reanalysisAvailableAt: null,
        reanalysisFree: free.free,
        nextFreeCheckAt: free.nextFreeAt,
        reanalysisFeeRupees: settings.reanalysisFeeRupees,
        hasChanges,
        profileChanged: changes.profileChanged,
        platformChanges: changes.platformChanges,
        platformSources: await this.platformSourcesFor(audit),
      };
    }
    // Others see a score only where they could open the profile itself
    // (not Private, not pending/deleted/suspended) — same answer as "none".
    const profile = await this.profileForVisibility(targetUserId);
    if (!canOpenProfile(profile, { userId: requesterId, role: String(requester?.role || "").toLowerCase() })) {
      throw new NotFoundException("No TrendScore audit found for this user");
    }
    if (isBrand) {
      const filtered: any = {};
      for (const field of BRAND_SAFE_FIELDS)
        filtered[field] = (audit as any)[field];
      filtered.platformSources = await this.platformSourcesFor(audit);
      return filtered;
    }
    // Any other role gets the same brand-safe projection by default —
    // conservative default, never leak AI prompts/internal calculations.
    const filtered: any = {};
    for (const field of BRAND_SAFE_FIELDS)
      filtered[field] = (audit as any)[field];
    filtered.platformSources = await this.platformSourcesFor(audit);
    return filtered;
  }

  /**
   * The score card for visitors who aren't logged in (public profile pages):
   * the same brand-safe fields and source labels logged-in viewers get, and
   * only where a guest could open the profile itself (approved, not deleted or
   * suspended, visibility open to guests). Anything else reads as "none".
   */
  async getPublicAudit(targetUserId: string) {
    const id = String(targetUserId || "").trim();
    const notFound = () => new NotFoundException("No TrendScore audit found for this user");
    if (!Types.ObjectId.isValid(id)) throw notFound();
    const profile = await this.profileForVisibility(id);
    if (!canOpenProfile(profile, null)) throw notFound();
    const audit: any = await this.auditModel.findOne({ userId: id, isCurrent: true }).lean();
    if (!audit) throw notFound();
    const filtered: any = {};
    for (const field of BRAND_SAFE_FIELDS) filtered[field] = (audit as any)[field];
    filtered.platformSources = await this.platformSourcesFor(audit);
    return filtered;
  }

  private paymentUserType(role: any): CollaborationScoreUserType {
    const normalized = String(role || "").toLowerCase();
    if (normalized === "brand") return "Brand";
    if (normalized === "photographer") return "Photographer";
    return "Influencer";
  }

  /**
   * Paid early re-check: only when the free check isn't due (no paying for
   * something free) and, when required, after a change. Dedupes any stale pending order first
   * (invite_unlock doesn't do this; closing that gap here).
   */
  async createReanalysisOrder(userId: string, role: any) {
    const settings = await this.settingsService.getSettings();
    const current: any = await this.auditModel
      .findOne({ userId: String(userId), isCurrent: true })
      .select("profileFingerprint userType")
      .lean();
    if (!current) throw new BadRequestException("Get your free TrendScore first.");
    if ((await this.freeCheckStatus(userId, settings)).free) {
      throw new BadRequestException("Your free check is available, so there's nothing to pay. Use Re-Analyze for free.");
    }
    await this.assertChangedSince(current, userId, role, settings);

    // Earlier unpaid orders are kept so one paid late still delivers the audit
    // (deleting them left captured money with nothing to complete).

    const amountPaise = Math.round(settings.reanalysisFeeRupees * 100);
    const order = await this.razorpayService.createOrder(amountPaise, {
      userId: String(userId),
      premiumDuration: "1m",
    });

    const userType = this.paymentUserType(role);
    await this.paymentModel.create({
      userId: toObjectId(userId),
      userType,
      transactionId: `rzp_reanalysis_${Date.now()}`,
      amount: amountPaise,
      amountPaise,
      premiumDuration: "1m",
      status: "pending",
      paymentMethod: "razorpay",
      gatewayProvider: "razorpay",
      purpose: "collab_score_reanalysis",
      orderId: order.orderId,
      paymentStatus: "created",
    });

    await this.transactionModel.create({
      userId: toObjectId(userId),
      userRole: String(role || "influencer").toLowerCase(),
      type: "collab_score_reanalysis_payment",
      amount: settings.reanalysisFeeRupees,
      paymentProvider: "razorpay",
      orderId: order.orderId,
      paymentStatus: "created",
      logs: [{ event: "order_created" }],
    });

    return { order };
  }

  /**
   * Idempotent on repeat verify (e.g. a page refresh after payment) — only
   * runs the actual audit once per captured payment.
   */
  async verifyReanalysisPayment(
    userId: string,
    role: any,
    input: { orderId: string; paymentId: string; signature: string },
  ) {
    const valid = this.razorpayService.verifySignature(
      input.orderId,
      input.paymentId,
      input.signature,
    );
    if (!valid) {
      throw new BadRequestException("Invalid payment signature");
    }

    await this.completeReanalysisOrder({
      orderId: input.orderId,
      paymentId: input.paymentId,
      signature: input.signature,
      userId,
    });
    return this.getAuditForUser(userId, { userId, role });
  }

  /**
   * A paid re-analysis order → run the paid audit, once per order. Called by the
   * checkout callback and by the Razorpay webhook (browser never came back).
   */
  async completeReanalysisOrder(input: {
    orderId: string;
    paymentId: string;
    signature?: string | null;
    userId?: string;
  }): Promise<boolean> {
    const filter: Record<string, unknown> = {
      orderId: input.orderId,
      purpose: "collab_score_reanalysis",
      ...(input.userId ? { userId: toObjectId(input.userId) } : {}),
    };
    // Claim once: a second verify (callback + refresh, or webhook) is a no-op.
    const claimed: any = await this.paymentModel
      .findOneAndUpdate(
        { ...filter, status: { $ne: "approved" } },
        {
          $set: {
            paymentId: input.paymentId,
            paymentStatus: "captured",
            status: "approved",
            gatewayVerifiedAt: new Date(),
            ...(input.signature ? { gatewaySignature: input.signature } : {}),
          },
        },
        { new: true },
      )
      .lean();
    if (claimed) {
      await this.transactionModel.updateMany(
        { orderId: input.orderId },
        {
          $set: { paymentId: input.paymentId, paymentStatus: "captured" },
          $push: { logs: { at: new Date(), event: "payment_captured" } },
        },
      );
    }
    const payment: any = claimed || (await this.paymentModel.findOne(filter).lean());
    if (!payment) throw new NotFoundException("Payment order not found");
    // Already paid: still produce the audit if an earlier attempt failed
    // after the payment was recorded (restart, DB error) — the next verify or
    // the Razorpay webhook retries it.
    return this.deliverPaidReanalysis(payment);
  }

  /** Runs the paid audit for an approved re-analysis payment, exactly once. */
  private async deliverPaidReanalysis(payment: any): Promise<boolean> {
    if (payment.status !== "approved" || payment.reanalysisDeliveredAt) return false;
    const userId = String(payment.userId);
    const now = new Date();
    // Payments approved before delivery was tracked: a paid audit after the
    // payment means it was delivered.
    const verifiedAt = payment.gatewayVerifiedAt ? new Date(payment.gatewayVerifiedAt) : null;
    if (verifiedAt && verifiedAt.getTime() < now.getTime() - 60_000) {
      const delivered: any = await this.auditModel
        .findOne({ userId, isPaid: true, createdAt: { $gte: new Date(verifiedAt.getTime() - 60_000) } })
        .select("version")
        .lean();
      if (delivered) {
        await this.paymentModel.updateOne(
          { _id: payment._id, reanalysisDeliveredAt: null },
          { $set: { reanalysisDeliveredAt: now, reanalysisAuditVersion: delivered.version } },
        );
        return false;
      }
    }
    // Lease: only one caller runs it; a crashed attempt is retried after 10 min.
    const lease = await this.paymentModel.findOneAndUpdate(
      {
        _id: payment._id,
        reanalysisDeliveredAt: null,
        $or: [
          { reanalysisDeliveryStartedAt: null },
          { reanalysisDeliveryStartedAt: { $lt: new Date(now.getTime() - 10 * 60_000) } },
        ],
      },
      { $set: { reanalysisDeliveryStartedAt: now } },
      { new: true },
    );
    if (!lease) return false;
    const role = String(payment.userType || "Influencer").toLowerCase();
    try {
      const audit: any = await this.runAudit(userId, role as any, "USER", {
        skipFreeGate: true,
        isPaid: true,
      });
      await this.paymentModel.updateOne(
        { _id: payment._id },
        { $set: { reanalysisDeliveredAt: new Date(), reanalysisAuditVersion: audit?.version ?? null } },
      );
      return true;
    } catch (err) {
      await this.paymentModel.updateOne(
        { _id: payment._id, reanalysisDeliveryStartedAt: now },
        { $set: { reanalysisDeliveryStartedAt: null } },
      );
      throw err;
    }
  }

  /**
   * Every audit run is preserved (version + isCurrent, never overwritten —
   * see collaboration-audit.schema.ts), so history is a read query, not new
   * storage. Self/admin only — brands don't need a creator's score history.
   */
  async getAuditHistory(targetUserId: string, requester: any, limit = 10) {
    const requesterId = String(
      requester?.userId || requester?.sub || requester?.id || "",
    ).trim();
    const isSelf = requesterId && requesterId === String(targetUserId);
    const isAdmin = String(requester?.role || "").toLowerCase() === "admin";
    if (!isSelf && !isAdmin) {
      throw new ForbiddenException("Not authorized to view this history");
    }

    const versions = await this.auditModel
      .find({ userId: String(targetUserId) })
      .sort({ version: -1 })
      .limit(Math.min(50, Math.max(1, limit)))
      .select(
        "version collaborationScore campaignReadiness trendstarzRecommended isPaid scoringMethod aiUsed createdAt",
      )
      .lean();

    const withDeltas = versions.map((entry: any, i: number) => ({
      version: entry.version,
      collaborationScore: entry.collaborationScore,
      campaignReadiness: entry.campaignReadiness,
      trendstarzRecommended: entry.trendstarzRecommended,
      isPaid: !!entry.isPaid,
      // Older scores predate the field: AI blended in, if it ran at all.
      scoringMethod: entry.scoringMethod || (entry.aiUsed ? "standard+ai" : "standard"),
      createdAt: entry.createdAt,
      scoreDelta:
        i + 1 < versions.length
          ? entry.collaborationScore - versions[i + 1].collaborationScore
          : null,
    }));

    return { history: withDeltas };
  }

  /**
   * A specific past audit version's full data — old versions are never
   * deleted (just superseded via isCurrent, see runAudit), so the Score
   * Center's history "View" can show the real historical snapshot rather
   * than just the summary line getAuditHistory returns. Self/admin only,
   * same guard as getAuditHistory.
   */
  async getAuditVersion(targetUserId: string, version: number, requester: any) {
    const requesterId = String(
      requester?.userId || requester?.sub || requester?.id || "",
    ).trim();
    const isSelf = requesterId && requesterId === String(targetUserId);
    const isAdmin = String(requester?.role || "").toLowerCase() === "admin";
    if (!isSelf && !isAdmin) {
      throw new ForbiddenException("Not authorized to view this audit");
    }

    const audit: any = await this.auditModel
      .findOne({ userId: String(targetUserId), version })
      .lean();
    if (!audit) throw new NotFoundException("No audit found for that version");

    return audit;
  }

  /**
   * Public — see CollaborationScoreController.getPlatformFlags for why only
   * these fields are exposed unauthenticated. `connectAvailable` lets every
   * Connect button (Edit Profile, Score Center) show a "Coming Soon" state
   * instead of attempting an OAuth redirect that MetaOAuthService.getCredentials()
   * would only reject deep inside the connect/callback round-trip.
   */
  async getPlatformFlags() {
    const settings = await this.settingsService.getSettings();
    return {
      platformsEnabled: settings.platformsEnabled,
      connectAvailable: {
        instagram: this.metaOAuthService.isConfigured("instagram"),
        facebook: this.metaOAuthService.isConfigured("facebook"),
      },
      // Pages opened before connectAvailable existed have one switch for both.
      metaConfigured: this.metaOAuthService.isConfigured("instagram") && this.metaOAuthService.isConfigured("facebook"),
      // How the five components add up to the overall score — shown on the
      // public TrendScore page so its "% weight" labels match what's computed.
      scoreWeights: settings.scoreWeights,
      // Badge cut-offs, so every public "score level" matches what's awarded.
      scoreThresholds: {
        trendstarzRecommendedMinScore: settings.thresholds?.trendstarzRecommendedMinScore,
        campaignReadyMinScore: settings.thresholds?.campaignReadyMinScore,
        partiallyReadyMinScore: settings.thresholds?.partiallyReadyMinScore,
      },
      // The public TrendScore page says "not AI" only while this is false.
      aiInUse: settings.aiEnabled === true,
    };
  }

  /** Admin-only — every re-analysis payment for one creator, for the admin detail page. */
  async getReanalysisPayments(targetUserId: string, actor: any) {
    this.assertAdmin(actor);
    const payments = await this.paymentModel
      .find({
        userId: toObjectId(targetUserId),
        purpose: "collab_score_reanalysis",
      })
      .sort({ createdAt: -1 })
      .select("amount amountPaise gatewayProvider paymentMethod paymentStatus status createdAt archivedAt")
      .lean();
    return {
      payments: payments.map((p: any) => ({
        amountRupees: Math.round(paymentAmountRupees(p)),
        paymentStatus: p.paymentStatus,
        status: p.status,
        createdAt: p.createdAt,
        archived: !!p.archivedAt,
      })),
    };
  }

  async adminList(actor: any, query: any) {
    this.assertAdmin(actor);
    const page = Math.max(1, Number(query?.page || 1));
    const limit = Math.min(100, Math.max(1, Number(query?.limit || 20)));
    const filter: any = { isCurrent: true };
    if (query?.userType) filter.userType = query.userType;
    if (query?.trendstarzRecommended !== undefined) {
      filter.trendstarzRecommended = query.trendstarzRecommended === "true";
    }
    if (query?.campaignReadiness)
      filter.campaignReadiness = query.campaignReadiness;
    if (query?.dateFrom || query?.dateTo) {
      filter.createdAt = {};
      if (query.dateFrom) filter.createdAt.$gte = new Date(query.dateFrom);
      if (query.dateTo) filter.createdAt.$lte = new Date(query.dateTo);
    }

    const [items, total] = await Promise.all([
      this.auditModel
        .find(filter)
        .sort({ createdAt: -1 })
        .skip((page - 1) * limit)
        .limit(limit)
        .lean(),
      this.auditModel.countDocuments(filter),
    ]);

    const result: any = { items, total, page, limit };

    if (String(query?.summary) === "true") {
      const settings = await this.settingsService.getSettings();
      const trackAuditCost = settings.analytics.trackAuditCost;
      const summaryAgg = await this.auditModel.aggregate([
        { $match: { isCurrent: true } },
        {
          $group: {
            _id: null,
            totalAiCostUsd: { $sum: "$aiCostUsd" },
            totalAiInputTokens: { $sum: "$aiInputTokens" },
            totalAiOutputTokens: { $sum: "$aiOutputTokens" },
            aiAuditCount: { $sum: { $cond: ["$aiUsed", 1, 0] } },
            avgScore: { $avg: "$collaborationScore" },
            recommendedCount: {
              $sum: { $cond: ["$trendstarzRecommended", 1, 0] },
            },
          },
        },
      ]);
      result.summary = summaryAgg[0] || {
        totalAiCostUsd: 0,
        totalAiInputTokens: 0,
        totalAiOutputTokens: 0,
        aiAuditCount: 0,
        avgScore: 0,
        recommendedCount: 0,
      };
      if (!trackAuditCost) {
        result.summary.totalAiCostUsd = null;
        result.summary.totalAiInputTokens = null;
        result.summary.totalAiOutputTokens = null;
      }

      // Midnight India time (the server clock is UTC).
      const startOfToday = new Date(endOfIstDay(new Date()).getTime() + 1 - 24 * 60 * 60 * 1000);
      // Every run created today, not just each user's current one — this is
      // a cost/volume counter, not a per-user snapshot.
      const todayAgg = await this.auditModel.aggregate([
        { $match: { createdAt: { $gte: startOfToday } } },
        {
          $group: {
            _id: null,
            audits: { $sum: 1 },
            aiCalls: { $sum: { $cond: ["$aiUsed", 1, 0] } },
            estimatedCostUsd: { $sum: "$aiCostUsd" },
            successCount: {
              $sum: { $cond: [{ $eq: ["$status", "completed"] }, 1, 0] },
            },
            failureCount: {
              $sum: { $cond: [{ $eq: ["$status", "failed"] }, 1, 0] },
            },
          },
        },
      ]);
      const today = todayAgg[0] || {
        audits: 0,
        aiCalls: 0,
        estimatedCostUsd: 0,
        successCount: 0,
        failureCount: 0,
      };

      // Same window as todayAgg above, just unwound per collected platform
      // instead of a flat count — one audit can (and usually does) contribute
      // to more than one platform's count. aiUsed/isPaid live on the audit
      // itself (not per platform), so they're just carried along on each
      // duplicated row the $unwind produces — correct either way, since
      // "this audit used AI" is true for every platform it collected.
      const platformAgg = await this.auditModel.aggregate([
        { $match: { createdAt: { $gte: startOfToday } } },
        { $unwind: "$platformsCollected" },
        {
          $group: {
            _id: "$platformsCollected.platform",
            count: { $sum: 1 },
            aiCount: { $sum: { $cond: ["$aiUsed", 1, 0] } },
            paidCount: { $sum: { $cond: ["$isPaid", 1, 0] } },
          },
        },
        { $sort: { count: -1 } },
      ]);

      result.todaySummary = {
        ...today,
        averageCostUsd:
          today.aiCalls > 0 ? today.estimatedCostUsd / today.aiCalls : 0,
        platformBreakdown: platformAgg.map((p: any) => ({
          platform: p._id,
          count: p.count,
          aiCount: p.aiCount,
          paidCount: p.paidCount,
        })),
      };
      if (!trackAuditCost) {
        result.todaySummary.estimatedCostUsd = null;
        result.todaySummary.averageCostUsd = null;
      }
    }

    return result;
  }

  private oauthScopesFor(platform: "instagram" | "facebook"): string[] {
    if (platform === "instagram") {
      // Through Facebook login: the Page list finds the Instagram account linked to a Page;
      // instagram_basic reads username, followers and likes/comments/dates of posts (all the
      // score reads), plus reach/views for the creator's weekly insights (never scored).
      return [
        "instagram_basic",
        "pages_show_list",
        "pages_read_engagement",
        ...(metaInsightsEnabled() ? ["instagram_manage_insights"] : []),
      ];
    }
    return [
      "pages_show_list",
      "pages_read_engagement",
      "pages_read_user_content",
      ...(metaInsightsEnabled() ? ["read_insights"] : []),
    ];
  }

  /** The score page, which shows whether connecting worked (the dashboards don't). Creators only. */
  private connectReturnPath(role: any): string {
    return String(role || "").toLowerCase() === "brand" ? "/brand-dashboard" : "/dashboard/trendstarz-score";
  }

  /**
   * Signs a short-lived state param so the bare-browser callback (Meta
   * redirects with no Authorization header) still knows which user/role/
   * platform this connection is for — reuses the app's existing JWT secret
   * rather than standing up a session store.
   */
  getConnectAuthorizationUrl(
    userId: string,
    role: any,
    platform: "instagram" | "facebook",
  ) {
    if (platform !== "instagram" && platform !== "facebook") {
      throw new BadRequestException("Unsupported platform");
    }
    const state = jwt.sign(
      { userId: String(userId), role, platform, purpose: META_CONNECT_STATE_PURPOSE },
      getJwtSecret(),
      { expiresIn: "10m" },
    );
    const authorizationUrl = this.metaOAuthService.getAuthorizationUrl(
      platform,
      state,
      this.oauthScopesFor(platform),
    );
    return { authorizationUrl };
  }

  /**
   * Exchanges the OAuth code, checks it is the Instagram account (or Facebook
   * Page) declared on the profile, and upserts
   * the SocialOAuthConnection. Returns a URL for the controller to redirect
   * the browser back to. The first time an account ever connects a given
   * platform, fires one free automatic rescore (SYSTEM_CONNECT) afterward so
   * the newly connected data shows up immediately. Once per platform per
   * account: neither a reconnect nor disconnecting and connecting again
   * re-triggers it (see freeConnectScoreUsed).
   */
  async handleOAuthCallback(code: string, state: string): Promise<string> {
    let decoded: {
      userId: string;
      role: any;
      platform: "instagram" | "facebook";
    };
    try {
      decoded = jwt.verify(state, getJwtSecret()) as any;
      // A login token is not a connect request (and vice versa, see JwtAuthGuard).
      if ((decoded as any)?.purpose !== META_CONNECT_STATE_PURPOSE) throw new Error("wrong purpose");
    } catch {
      throw new MetaConnectError(
        "expired",
        "Invalid or expired connect request. Please try again.",
      );
    }

    const existingConnection = await this.connectionModel
      .findOne({ userId: decoded.userId, platform: decoded.platform })
      .lean();

    const shortLived = await this.metaOAuthService.exchangeCodeForToken(decoded.platform, code);
    const longLived = await this.metaOAuthService.exchangeForLongLivedToken(
      decoded.platform,
      shortLived.accessToken,
    );
    // Only the account declared on the profile is accepted, and nothing is saved
    // unless Meta returned it — never "connected" to the wrong or no account.
    const profile: any = await this.modelForUserType(this.paymentUserType(decoded.role))
      .findById(decoded.userId)
      .lean();
    const declaredHandles = (Array.isArray(profile?.socialMedia) ? profile.socialMedia : [])
      .filter((e: any) => String(e?.platform || "").trim().toLowerCase() === decoded.platform)
      .map((e: any) => e?.handle);
    const account = await pickMetaAccount(
      this.metaOAuthService,
      decoded.platform,
      longLived.accessToken,
      declaredHandles,
    );

    const expiresAt = longLived.expiresInSeconds
      ? new Date(Date.now() + longLived.expiresInSeconds * 1000)
      : null;

    await this.connectionModel.findOneAndUpdate(
      { userId: decoded.userId, platform: decoded.platform },
      {
        $set: {
          userId: decoded.userId,
          userType: this.paymentUserType(decoded.role),
          platform: decoded.platform,
          accessToken: longLived.accessToken,
          longLivedTokenExpiresAt: expiresAt,
          metaUserId: account.metaUserId,
          facebookPageId: account.facebookPageId,
          instagramBusinessAccountId: account.instagramBusinessAccountId,
          // Display cache for the profile-edit/registration UI — never used for scoring.
          handle: account.handle,
          followersCount: account.followersCount,
          scopes: this.oauthScopesFor(decoded.platform),
          connectedAt: new Date(),
          revokedAt: null,
        },
      },
      { upsert: true },
    );

    // Connected but not on the profile: add it, so the score, insights and profile
    // all see it without the creator having to save the form. Before the free score.
    await this.addConnectedPlatformToProfile(decoded, profile, account);
    // Logging in proves ownership; a matching tier is verified too (mismatches wait for admin).
    await this.metaAutoVerify?.verifyUser(decoded.userId, decoded.platform);

    if (!existingConnection && !(await this.freeConnectScoreUsed
(decoded.userId, decoded.platform))) {
      // Best-effort — a failed free rescore must never break the OAuth
      // redirect the creator is mid-flow on. They'll still pick this up via
      // Sync/Re-analyze on their next visit either way.
      await this.runAudit(decoded.userId, decoded.role, "SYSTEM_CONNECT", {
        isPaid: false,
        connectPlatform: decoded.platform,
      }).catch(() => {});
    }

    // Creator-only weekly insights: fetch straight away rather than waiting for Friday.
    // Not awaited, so the redirect stays quick; refreshUser never throws.
    void this.creatorInsights.refreshUser(decoded.userId, [decoded.platform]);

    const returnPath = this.connectReturnPath(decoded.role);
    return `${process.env.FRONTEND_URL || "https://trendstarz.in"}${returnPath}?connected=${decoded.platform}`;
  }

  /**
   * Adds a just-connected Instagram/Facebook to profile.socialMedia when the profile
   * doesn't list it. An existing entry only gets its verified follower count. The filter
   * keeps two connects at once from adding it twice. Tier is left for the creator
   * (the profile form suggests one from these followers).
   */
  private async addConnectedPlatformToProfile(
    decoded: { userId: string; role: string; platform: "instagram" | "facebook" },
    profile: any,
    account: { profileHandle: string | null; followersCount: number | null },
  ): Promise<void> {
    const label = decoded.platform === "instagram" ? "Instagram" : "Facebook";
    const listed = (Array.isArray(profile?.socialMedia) ? profile.socialMedia : []).some(
      (e: any) => String(e?.platform || "").trim().toLowerCase() === decoded.platform,
    );
    if (!profile) return;
    if (listed) {
      await this.refreshListedFollowers(decoded, label, account.followersCount);
      return;
    }
    if (!account.profileHandle) return;
    const socialAccountId = newSocialAccountId();
    try {
      await this.modelForUserType(this.paymentUserType(decoded.role)).updateOne(
        { _id: decoded.userId, "socialMedia.platform": { $not: new RegExp(`^\\s*${label}\\s*$`, "i") } },
        {
          $push: {
            socialMedia: {
              socialAccountId,
              platformKey: canonicalPlatformKey(label),
              platform: label,
              handle: account.profileHandle,
              followersCount: account.followersCount ?? undefined,
              contentTypes: [],
            },
            socialMediaEditLog: {
              socialAccountId,
              platform: label,
              oldHandle: "",
              newHandle: account.profileHandle,
              changedBy: "system:meta-connect",
              changedByName: "Connected through Meta",
              changedAt: new Date(),
            },
          },
        },
      );
    } catch (err: any) {
      // Best-effort: the connection itself is saved; the creator can still add it on the form.
      this.logger.warn(`Could not add connected ${label} to profile ${decoded.userId}: ${err?.message || err}`);
    }
  }

  /**
   * The profile already lists this platform: store the verified follower count
   * on that entry, so totals such as "combined followers" on the profile use it.
   * Changes nothing else on the entry. Best-effort.
   */
  private async refreshListedFollowers(
    decoded: { userId: string; role: string },
    label: "Instagram" | "Facebook",
    followersCount: number | null,
  ): Promise<void> {
    const n = Number(followersCount);
    if (followersCount == null || !Number.isFinite(n) || n < 0) return;
    try {
      await this.modelForUserType(this.paymentUserType(decoded.role)).updateOne(
        { _id: decoded.userId, "socialMedia.platform": new RegExp(`^\\s*${label}\\s*$`, "i") },
        { $set: { "socialMedia.$.followersCount": n } },
      );
    } catch (err: any) {
      this.logger.warn(`Could not update ${label} followers on profile ${decoded.userId}: ${err?.message || err}`);
    }
  }

  /** Where a failed or cancelled connect goes back to: the score page, which shows why. */
  connectErrorUrl(state: unknown, code: MetaConnectErrorCode, details: MetaConnectErrorDetails = {}): string {
    let path = "/";
    try {
      const decoded: any = jwt.verify(String(state || ""), getJwtSecret(), { ignoreExpiration: true });
      if (decoded?.purpose === META_CONNECT_STATE_PURPOSE) path = this.connectReturnPath(decoded.role);
    } catch {
      // Not our state: the homepage.
    }
    const params = new URLSearchParams({ connectError: code });
    if (details.found?.length) params.set("found", details.found.join(","));
    if (details.expected) params.set("expected", details.expected);
    return `${process.env.FRONTEND_URL || "https://trendstarz.in"}${path}?${params.toString()}`;
  }

  /** True once this account has had its free score for connecting this platform. */
  private async freeConnectScoreUsed(userId: string, platform: "instagram" | "facebook"): Promise<boolean> {
    const used = await this.auditModel.exists({
      userId: String(userId),
      triggeredBy: "SYSTEM_CONNECT",
      connectPlatform: platform,
    });
    return !!used;
  }

  /** Which platforms would still give this account a free score on connecting (the dashboard offer). */
  async getFreeConnectScore(userId: string): Promise<{ instagram: boolean; facebook: boolean }> {
    const [instagram, facebook] = await Promise.all([
      this.freeConnectScoreUsed(userId, "instagram"),
      this.freeConnectScoreUsed(userId, "facebook"),
    ]);
    return { instagram: !instagram, facebook: !facebook };
  }

  async disconnectPlatform(
    userId: string,
    platform: "instagram" | "facebook",
  ): Promise<{ success: boolean; metaAccessRemoved?: boolean }> {
    const connection: any = await this.connectionModel
      .findOne({ userId: String(userId), platform })
      .select("+accessToken");
    if (!connection) return { success: true };

    // One Facebook login serves both: while Instagram stays connected, removing the whole
    // app on Facebook would cut Instagram off too (it needs the Page permissions).
    const keepForInstagram =
      platform === "facebook" &&
      !!(await this.connectionModel.exists({ userId: String(userId), platform: "instagram", revokedAt: null }));
    const metaAccessRemoved = keepForInstagram
      ? false
      : await this.metaOAuthService.revokePermissions(platform, connection.accessToken);
    await purgeMetaPlatformData(this.connectionModel.db, String(userId), [platform]);
    await this.metaAutoVerify?.withdraw(String(userId), String(connection.userType || ""), [platform]);
    await this.connectionModel.deleteOne({ _id: connection._id });
    return { success: true, metaAccessRemoved };
  }

  async getConnections(userId: string): Promise<{
    instagram: SocialConnectionDetail | null;
    facebook: SocialConnectionDetail | null;
  }> {
    const connections = await this.connectionModel
      .find({ userId: String(userId), revokedAt: null })
      .select("platform handle followersCount connectedAt")
      .lean();
    const byPlatform = new Map(connections.map((c: any) => [c.platform, c]));
    const toDetail = (platform: string): SocialConnectionDetail | null => {
      const c: any = byPlatform.get(platform);
      if (!c) return null;
      return {
        handle: c.handle || null,
        followersCount: c.followersCount ?? null,
        connectedAt: c.connectedAt,
      };
    };
    return { instagram: toDetail("instagram"), facebook: toDetail("facebook") };
  }
}
