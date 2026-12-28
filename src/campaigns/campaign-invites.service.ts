import { recordInviteWhatsApp } from "../whatsapp/invite-whatsapp-log";
import { productOptionAnswer } from "./product-option.util";
import {
  Injectable,
  BadRequestException,
  NotFoundException,
  ForbiddenException,
  Logger,
} from "@nestjs/common";
import {
  PRODUCT_TIMELINE_DEFAULTS,
  istDay,
  postDateOnDelivery,
  postingDaysAfterDelivery,
  productTimelineSettings,
  releaseAvailableAt,
} from "./product-timeline.util";
import {
  graceHoursFromSettings,
  submissionWindow,
  postDateAfterDelivery,
} from "./campaign-deadlines.util";
import { meetsMinimumTier, resolveTier } from "../utils/tier-ranges.util";
import { Cron, CronExpression } from "@nestjs/schedule";
import { InjectModel } from "@nestjs/mongoose";
import { Model, Types } from "mongoose";
import { normalizeExternalUrl } from "../utils/external-url.util";
import { receivedInvitesPerMonthFrom } from "../plans/invite-limits.util";
import {
  awaitingPlatformFee,
  barterLimitsFrom,
  isBarterOrLocationCampaign,
  platformFeeFor,
} from "./barter-limits.util";
import {
  isActivePremium,
  recipientFeePercentFromSettings,
  creatorFeeGstPercentFromSettings,
  hostCommissionPercentFromSettings,
  applyCommissionOverride,
} from "../payments-payouts/fee-rates.util";
import {
  countUsedMonthlySlots,
  fullyBookedCreatorIds,
} from "./creator-monthly-slots.util";
import {
  campaignInvitesLockKey,
  creatorSlotLockKey,
  hostInvitesLockKey,
  withRequestLocks,
} from "../utils/request-lock.util";

/** Campaign statuses an owner can send invites in (pending review included). */
const INVITE_SENDABLE_CAMPAIGN_STATUSES = new Set([
  "active",
  "pending",
  "pending_review",
  "needs_changes",
]);
import { sendAppEmail } from "../utils/app-email.service";
import { inviteReminderTemplate } from "../email/templates/campaign.templates";
import { PlansService } from "../plans/plans.service";
import { PushService } from "../push/push.service";
import { NotificationsService } from "../notifications/notifications.service";
import { WhatsAppService } from "../whatsapp/whatsapp.service";
import {
  CampaignWhatsAppDeps,
  sendCampaignCompletedHostWhatsApp,
} from "../whatsapp/campaign-completion-whatsapp";
import { creatorInviteLink, inviteReceivedParams, productShippedParams } from "../whatsapp/whatsapp-templates";
import {
  ENABLE_CAMPAIGN_WHATSAPP,
  AWAITING_POST_STATUSES,
  campaignRespondBeforeLabel,
  formatCampaignDateLabel,
  inviteAcceptedOwnerTemplateParams,
  inviteLocationLabel,
  postSubmittedOwnerTemplateParams,
  postingReminderTemplateParams,
} from "./campaign-alert-messages";
import { openCampaignProfileRefusal } from "./campaign-eligibility-history.util";
import { ProfileVerificationService } from "../profile-verification/profile-verification.service";
import { TrackingLinksService } from "./tracking-links.service";
import {
  PlatformEventsService,
  RecordPlatformEventInput,
} from "../platform-events/platform-events.service";
import {
  InviteWithdrawnReason,
  PlatformEventActorRole,
} from "../platform-events/platform-event-types";
import { inviteWithdrawnEvent } from "../platform-events/invite-withdrawn.event";
import { settingHours } from "../utils/workflow-timing.util";
import { idIn } from "../utils/id-match.util";
import { reinviteBlockReason } from "./reinvite-rule.util";
import { tierChangesSinceInvite } from "./tier-change-since-invite.util";
import {
  RefundActor,
  formatRupees,
  holdRefunds,
  markRefundsOwed,
  notifyPayer,
  refundOnHoldNotice,
  releaseToCreator,
  anyId,
  latePostWindowsByInvite,
} from "../payments-payouts/campaign-refund.util";
import {
  OFFPLATFORM_REPORT_LABEL,
  currentTermsVersion,
  termsV2EffectiveAt,
} from "./paid-collab-terms";
import { normalizeUpiId, upiIdError } from "../utils/upi.util";
import { reverseIssuedCredit } from "../payments-payouts/platform-credit.util";
import { SingleInstance } from "../utils/single-instance";
import {
  DEFAULT_FILE_SHARE_REVIEW_EMAIL,
  FILE_SHARE_EDITED,
  FILE_SHARE_POST_PLATFORM,
  FILE_SHARE_RAW,
  fileShareOfferRupees,
  isFileShareCombined,
  isFileShareLink,
  isFileSharePlatform,
  normalizeShareEmail,
} from "../utils/file-share-video.util";

function detectPlatform(url: string): string {
  if (!url) return "other";
  if (/instagram\.com/i.test(url)) return "instagram";
  if (/youtube\.com|youtu\.be/i.test(url)) return "youtube";
  if (/twitter\.com|x\.com/i.test(url)) return "twitter";
  if (/tiktok\.com/i.test(url)) return "tiktok";
  if (/facebook\.com/i.test(url)) return "facebook";
  return "other";
}

function computeEngagementRate(data: any): number {
  const reach = data.reachCount || data.viewsCount || 0;
  if (!reach) return 0;
  const interactions =
    (data.likesCount || 0) +
    (data.commentsCount || 0) +
    (data.sharesCount || 0);
  return Math.round((interactions / reach) * 10000) / 100; // percentage with 2 decimal places
}

@Injectable()
export class CampaignInvitesService {
  private readonly logger = new Logger(CampaignInvitesService.name);
  /** TTL cache for attention-count endpoints. Key → {value, expiresAt}. */
  private readonly attentionCache = new Map<
    string,
    { value: any; expiresAt: number }
  >();
  private readonly ATTENTION_CACHE_TTL_MS = 60 * 1000;

  private getCachedAttention<T>(key: string): T | null {
    const hit = this.attentionCache.get(key);
    if (!hit) return null;
    if (hit.expiresAt < Date.now()) {
      this.attentionCache.delete(key);
      return null;
    }
    return hit.value as T;
  }

  private setCachedAttention(key: string, value: any) {
    this.attentionCache.set(key, {
      value,
      expiresAt: Date.now() + this.ATTENTION_CACHE_TTL_MS,
    });
  }

  /** Invalidate all cached attention counts (call on writes that affect them). */
  private invalidateAttentionCache() {
    this.attentionCache.clear();
  }

  /** Matches "has an unresolved brand-reported issue" — covers both a plain report and a
   *  genuine submission-dispute (both mirror onto reportedIssue the same way). */
  private openReportFilter(): Record<string, any> {
    return {
      "reportedIssue.reportedAt": { $ne: null },
      "reportedIssue.resolvedAt": { $in: [null, undefined] },
    };
  }

  /** Admin queue: open reports, plus disputed invites still waiting for an outcome. */
  private adminOpenDisputeFilter(): Record<string, any> {
    return { $or: [this.openReportFilter(), { status: "disputed" }] };
  }

  /** The host's payment for this invite was collected and is neither paid out nor refunded. */
  private async hasHeldMoney(inviteId: any): Promise<boolean> {
    const held = await this.campaignTransactionModel.exists({
      inviteId: idIn(String(inviteId)),
      transactionType: { $ne: "platform_fee" },
      collectionStatus: "verified",
      payoutStatus: { $nin: ["paid", "skipped"] },
      refundStatus: { $ne: "sent" },
    });
    return !!held;
  }

  constructor(
    @InjectModel("CampaignInvite")
    private readonly inviteModel: Model<any>,
    @InjectModel("CampaignSubmission")
    private readonly submissionModel: Model<any>,
    @InjectModel("Campaign") private readonly campaignModel: Model<any>,
    @InjectModel("Brand") private readonly brandModel: Model<any>,
    @InjectModel("Photographer") private readonly photographerModel: Model<any>,
    @InjectModel("Influencer") private readonly influencerModel: Model<any>,
    @InjectModel("CampaignTransaction")
    private readonly campaignTransactionModel: Model<any>,
    @InjectModel("AppSettings") private readonly appSettingsModel: Model<any>,
    @InjectModel("PlatformCredit") private readonly creditModel: Model<any>,
    private readonly plansService: PlansService,
    private readonly pushService: PushService,
    private readonly notificationsService: NotificationsService,
    private readonly whatsAppService: WhatsAppService,
    private readonly profileVerificationService: ProfileVerificationService,
    private readonly trackingLinksService: TrackingLinksService,
    private readonly platformEvents: PlatformEventsService,
  ) {}

  /** The invite-scoped references every invite/submission PlatformEvent carries. */
  /** Owner accounts are brands or photographers; the id alone tells which. */
  private async ownerRoleFor(ownerId: string): Promise<PlatformEventActorRole> {
    return (await this.safeFindById(this.photographerModel, ownerId, "_id"))
      ? "photographer"
      : "brand";
  }

  private recordInviteWithdrawn(
    invite: any,
    reason: InviteWithdrawnReason,
    actor: { userId?: unknown; userRole: PlatformEventActorRole },
    previousStatus: string,
    at: Date,
  ) {
    return this.platformEvents.record(
      inviteWithdrawnEvent(invite, reason, actor, previousStatus, at),
    );
  }

  private inviteEventRefs(
    invite: any,
  ): Pick<
    RecordPlatformEventInput,
    "brandId" | "campaignId" | "influencerId" | "inviteId" | "recipientRole"
  > {
    return {
      brandId: invite?.brandId,
      campaignId: invite?.campaignId,
      influencerId: invite?.influencerId,
      inviteId: invite?._id,
      recipientRole: this.normalizeRecipientRole(invite?.recipientRole),
    };
  }

  /** content_approved / content_rejected — one per invite (one submission per invite; approval/rejection is final). */
  private async recordContentReviewed(
    outcome: "approved" | "rejected",
    invite: any,
    submission: any,
    actor: { userId?: unknown; userRole: PlatformEventActorRole },
    via: string,
    reviewedAt: Date,
  ): Promise<void> {
    const eventType =
      outcome === "approved" ? "content_approved" : "content_rejected";
    await this.platformEvents.record({
      eventType,
      timestamp: reviewedAt,
      userId: actor.userId,
      userRole: actor.userRole,
      ...this.inviteEventRefs(invite),
      platform: submission?.postPlatform || invite?.selectedPlatform || null,
      metadata: {
        via,
        submissionId: submission?._id ? String(submission._id) : null,
        postType: submission?.postType || null,
        resubmissionCount: Number(submission?.resubmissionCount || 0),
        isLate: !!submission?.isLate,
      },
      dedupeKey: `${eventType}:${String(invite?._id)}`,
    });
  }

  /** Invite statuses where the recipient still has to respond — the only ones an "invite viewed" is meaningful for. */
  private static readonly AWAITING_RESPONSE_STATUSES = [
    "pending",
    "invited",
    "counter_sent",
  ];

  /**
   * invite_viewed — first time each still-open invite is delivered to the recipient's
   * invite feed. Deduped per invite (one event ever): the feed is re-fetched on every
   * dashboard load/refresh, and time-to-first-view is the signal worth keeping.
   * Fire-and-forget so the feed response is never slowed or failed by it.
   */
  private recordInviteViews(
    invites: any[],
    viewerId: string,
    viewerRole: "influencer" | "photographer",
  ) {
    const inputs: RecordPlatformEventInput[] = (invites || [])
      .filter((inv: any) =>
        CampaignInvitesService.AWAITING_RESPONSE_STATUSES.includes(
          String(inv?.status || "").toLowerCase(),
        ),
      )
      .map((inv: any) => ({
        eventType: "invite_viewed",
        userId: viewerId,
        userRole: viewerRole,
        ...this.inviteEventRefs(inv),
        // brandId is populated against Brand, so it's null for photographer-owned
        // collaborations — fall back to the populated campaign's owner id.
        brandId: inv?.brandId ?? inv?.campaignId?.brandId,
        platform: inv?.selectedPlatform || null,
        metadata: { inviteStatus: String(inv?.status || "") },
        dedupeKey: `invite_viewed:${String(inv?._id)}`,
      }));
    if (!inputs.length) return;
    this.platformEvents.recordOnce(inputs).catch((err: any) => {
      this.logger.error(
        `invite_viewed recording failed: ${err?.message || err}`,
      );
    });
  }

  /** Admin grace period (hours): a creator paid late still gets this long to submit; 0 = none. */
  async getPaidSubmitGraceHours(): Promise<number> {
    const settings: any = await this.appSettingsModel.findOne({}).lean();
    return graceHoursFromSettings(settings);
  }

  private async getSubmissionApprovalWaitHours(): Promise<number> {
    const settings: any = await this.appSettingsModel.findOne({}).lean();
    return settingHours(settings, "submissionApprovalWaitHours");
  }

  private async getDisputeResponseWaitHours(): Promise<number> {
    const settings: any = await this.appSettingsModel.findOne({}).lean();
    return settingHours(settings, "disputeResponseWaitHours");
  }

  private async getSubmissionAutoCompleteGraceHours(): Promise<number> {
    const settings: any = await this.appSettingsModel.findOne({}).lean();
    return settingHours(settings, "submissionAutoCompleteGraceHours");
  }

  private getHostAutoCompleteAt(submission: any, waitHours = 24): Date | null {
    const submittedAtRaw =
      submission?.submittedAt || submission?.updatedAt || submission?.createdAt;
    if (!submittedAtRaw) return null;
    const submittedAt = new Date(submittedAtRaw);
    if (Number.isNaN(submittedAt.getTime())) return null;
    return new Date(submittedAt.getTime() + waitHours * 60 * 60 * 1000);
  }

  /** Completes a post under review; false when the host acted meanwhile (dispute/approve). */
  private async autoCompleteSubmission(
    submission: any,
    invite: any,
    now = new Date(),
    actor: { userId?: unknown; userRole: PlatformEventActorRole } = {
      userRole: "system",
    },
  ): Promise<boolean> {
    submission.status = "approved";
    submission.brandFeedback =
      submission.brandFeedback ||
      "Auto-completed after the host review window expired without response.";
    submission.reviewedAt = now;
    submission.autoCompletedAt = now;
    // Guarded: a dispute saved at the same moment wins, and this does nothing.
    submission.$where = { status: "submitted" };
    try {
      await submission.save();
    } catch (err: any) {
      if (err?.name === "DocumentNotFoundError") return false;
      throw err;
    }

    invite.status = "completed";
    invite.completedAt = now;
    await invite.save();
    void sendCampaignCompletedHostWhatsApp(this.campaignWhatsAppDeps(), invite._id);

    await this.recordContentReviewed(
      "approved",
      invite,
      submission,
      actor,
      "auto_complete",
      now,
    );

    const inviteId = String(invite._id || submission.inviteId || "");
    const txQuery: any = {
      $or: [{ inviteId }],
    };
    if (Types.ObjectId.isValid(inviteId)) {
      txQuery.$or.push({ inviteId: new Types.ObjectId(inviteId) });
    }
    const txs = await this.campaignTransactionModel.find(txQuery);
    for (const tx of txs) {
      tx.workStatus = "approved";
      tx.payoutStatus =
        tx.collectionStatus === "verified" ? "processing" : "pending";
      await tx.save();
    }
    return true;
  }

  /** Models + sender for the end-of-campaign WhatsApp messages. */
  private campaignWhatsAppDeps(): CampaignWhatsAppDeps {
    return {
      whatsAppService: this.whatsAppService,
      inviteModel: this.inviteModel,
      campaignModel: this.campaignModel,
      brandModel: this.brandModel,
      influencerModel: this.influencerModel,
      photographerModel: this.photographerModel,
    };
  }

  private normalizeRecipientRole(role: any): "influencer" | "photographer" {
    return String(role || "influencer")
      .trim()
      .toLowerCase() === "photographer"
      ? "photographer"
      : "influencer";
  }

  private getAcceptedSlotStatuses(): string[] {
    return [
      "accepted",
      "payment_confirmed",
      "working",
      "submitted",
      "completed",
      "approved",
    ];
  }

  // Withdrawn/declined invites don't hold a slot — the cap represents
  // active/consumed invitations, not historical attempts. Documents are
  // kept for audit/history but excluded from the count.
  private getNonConsumingInviteStatuses(): string[] {
    return ["withdrawn", "declined"];
  }

  private getRoleAcceptanceCloseAt(
    campaign: any,
    role: "influencer" | "photographer",
  ): number {
    const slots = Array.isArray(campaign?.inviteSlots)
      ? campaign.inviteSlots
      : [];
    const slotTotal = slots.reduce((sum: number, slot: any) => {
      const slotRole = this.normalizeRecipientRole(slot?.role);
      const count = Number(slot?.count || 0);
      return slotRole === role && Number.isFinite(count) && count > 0
        ? sum + Math.round(count)
        : sum;
    }, 0);
    if (slotTotal > 0) return slotTotal;

    const legacyLimit = Number(campaign?.maxInfluencers || 0);
    return Number.isFinite(legacyLimit) && legacyLimit > 0
      ? Math.round(legacyLimit)
      : 0;
  }

  private async countAcceptedForRole(
    campaignId: any,
    role: "influencer" | "photographer",
  ): Promise<number> {
    return this.inviteModel.countDocuments({
      campaignId,
      status: { $in: this.getAcceptedSlotStatuses() },
      $or: this.getRoleInviteQuery(role),
    });
  }

  private getRoleInviteQuery(role: "influencer" | "photographer"): any[] {
    return role === "photographer"
      ? [
          { recipientRole: "photographer" },
        ]
      : [
          // Missing = an influencer invite from before recipientRole was stored.
          // (Not "has an influencerId": every invite has one — photographers too.)
          { recipientRole: "influencer" },
          { recipientRole: { $exists: false } },
          { recipientRole: null },
          { recipientRole: "" },
        ];
  }

  private async withdrawRemainingPendingInvitesForClosedRole(
    campaignId: any,
    acceptedInviteId: any,
    role: "influencer" | "photographer",
    closeAt: number,
  ): Promise<void> {
    if (!closeAt || closeAt <= 0) return;
    const acceptedCount = await this.countAcceptedForRole(campaignId, role);
    if (acceptedCount < closeAt) return;

    const closeFilter = {
      _id: { $ne: acceptedInviteId },
      campaignId,
      status: { $in: ["pending", "invited", "counter_sent"] },
      $or: this.getRoleInviteQuery(role),
    };
    // Snapshot what's about to close (with its prior status) so each gets an invite_withdrawn.
    // Best-effort: this runs after the acceptance is saved, so a failed lookup must never fail it.
    let closing: any[] = [];
    try {
      closing = await this.inviteModel
        .find(closeFilter)
        .select(
          "_id status brandId campaignId influencerId recipientRole selectedPlatform",
        )
        .lean();
    } catch (err: any) {
      this.logger.error(
        `invite_withdrawn(auto_close) snapshot failed for campaign ${String(campaignId)}: ${err?.message || err}`,
      );
    }
    const now = new Date();

    await this.inviteModel.updateMany(closeFilter, {
      $set: {
        status: "withdrawn",
        withdrawnAt: now,
        withdrawnReason: `Auto-closed after ${closeAt} ${role} acceptance${closeAt === 1 ? "" : "s"}.`,
        updatedAt: new Date(),
      },
    });

    if (!closing.length) return;
    // Only the ones this update actually closed (one may have been accepted in between).
    let closed: any[] = [];
    try {
      closed = await this.inviteModel
        .find({
          _id: { $in: closing.map((inv) => inv._id) },
          status: "withdrawn",
          withdrawnAt: now,
        })
        .select("_id")
        .lean();
    } catch (err: any) {
      this.logger.error(
        `invite_withdrawn(auto_close) confirm lookup failed for campaign ${String(campaignId)} ` +
          `(${closing.length} invite(s) unrecorded): ${err?.message || err}`,
      );
    }
    const closedIds = new Set((closed || []).map((inv) => String(inv._id)));
    for (const inv of closing) {
      if (!closedIds.has(String(inv._id))) continue;
      await this.recordInviteWithdrawn(
        inv,
        "auto_close",
        { userRole: "system" },
        inv.status,
        now,
      );
    }
  }

  private async safeFindById(
    model: any,
    id: string,
    selectFields: string,
  ): Promise<Record<string, any> | null> {
    try {
      const query = model?.findById?.(id);
      if (!query) return null;
      if (typeof query.select === "function") {
        const selected = query.select(selectFields);
        if (selected && typeof selected.lean === "function") {
          return await selected.lean();
        }
        return await selected;
      }
      if (typeof query.lean === "function") {
        return await query.lean();
      }
      return await query;
    } catch {
      return null;
    }
  }

  private async safeFindOne(
    model: any,
    filter: any,
    selectFields: string,
  ): Promise<Record<string, any> | null> {
    try {
      const query = model?.findOne?.(filter);
      if (!query) return null;
      if (typeof query.select === "function") {
        const selected = query.select(selectFields);
        if (selected && typeof selected.lean === "function") {
          return await selected.lean();
        }
        return await selected;
      }
      if (typeof query.lean === "function") {
        return await query.lean();
      }
      return await query;
    } catch {
      return null;
    }
  }

  private async resolveOwnerIdentifiers(ownerId: string): Promise<string[]> {
    const normalized = String(ownerId || "").trim();
    if (!normalized) return [];

    const docs = await Promise.all([
      this.safeFindOne(
        this.brandModel,
        {
          $or: [
            { _id: normalized },
            { brandUsername: normalized },
            { username: normalized },
          ],
        },
        "_id brandUsername username",
      ),
      this.safeFindOne(
        this.photographerModel,
        {
          $or: [
            { _id: normalized },
            { username: normalized },
            { photographerUsername: normalized },
          ],
        },
        "_id username photographerUsername",
      ),
      this.safeFindOne(
        this.influencerModel,
        {
          $or: [{ _id: normalized }, { username: normalized }],
        },
        "_id username",
      ),
    ]);

    const values = new Set<string>([normalized]);
    for (const doc of docs) {
      if (!doc || typeof doc !== "object") continue;
      const anyDoc: any = doc;
      for (const key of [
        "_id",
        "brandUsername",
        "username",
        "photographerUsername",
      ]) {
        const raw = anyDoc?.[key];
        if (raw !== undefined && raw !== null && String(raw).trim()) {
          values.add(String(raw).trim());
        }
      }
    }
    return Array.from(values);
  }

  private getRecipientModel(role: "influencer" | "photographer") {
    return role === "photographer"
      ? this.photographerModel
      : this.influencerModel;
  }

  /** Locks the paid-collab payout fee % and its GST % on the invite (Free/Premium plan now). */
  private async lockCreatorPayoutFee(
    invite: any,
    role: "influencer" | "photographer",
    recipientId: string,
  ) {
    const [settings, recipient] = await Promise.all([
      this.appSettingsModel
        .findOne({})
        .select(
          "platformFeeEnabled influencerRecipientFeePercent photographerRecipientFeePercent influencerRecipientFeePercentPremium photographerRecipientFeePercentPremium gstPercent creatorFeeGstEnabled",
        )
        .lean(),
      this.loadRecipientProfile(role, recipientId),
    ]);
    invite.recipientFeePercent = recipientFeePercentFromSettings(
      settings,
      role,
      isActivePremium(recipient),
    );
    invite.recipientFeeGstPercent =
      invite.recipientFeePercent > 0 ? creatorFeeGstPercentFromSettings(settings) : 0;
  }

  /**
   * Locks the host's commission (%) for this creator now — the host's role and
   * Free/Premium plan plus any admin override, 0 while commission is off — so
   * changing the rates in Settings later only affects new acceptances.
   * Barter/location pay a flat platform fee instead (platformFeeDue).
   */
  private async lockHostCommission(invite: any) {
    const hostId = String(invite?.brandId || "");
    const fields = "isPremium premiumEnd commissionOverride";
    const [settings, brand, influencer, photographer] = await Promise.all([
      this.appSettingsModel.findOne({}).lean(),
      this.safeFindById(this.brandModel, hostId, fields),
      this.safeFindById(this.influencerModel, hostId, fields),
      this.safeFindById(this.photographerModel, hostId, fields),
    ]);
    const s: any = settings;
    if (!s?.platformFeeEnabled) {
      invite.hostFeePercent = 0;
      return;
    }
    // Same payer role as the payment (resolveHostFeeRole): the owner's account type.
    const role: "brand" | "influencer" | "photographer" = photographer
      ? "photographer"
      : influencer && !brand
        ? "influencer"
        : "brand";
    const host: any = role === "photographer" ? photographer : role === "influencer" ? influencer : brand;
    invite.hostFeePercent = applyCommissionOverride(
      hostCommissionPercentFromSettings(s, role, isActivePremium(host)),
      host?.commissionOverride,
    );
  }

  /**
   * WhatsApp to the creator after the host reviews their post: approved,
   * changes requested (12h to resubmit), or sent to TrendStarz review.
   * Best-effort; each template is off until listed in WHATSAPP_TEMPLATES.
   */
  private async notifySubmissionReviewWhatsApp(
    invite: any,
    campaignTitle: string,
    outcome: "approved" | "changes_requested" | "under_review",
    reason = "",
  ): Promise<void> {
    try {
      const role = this.normalizeRecipientRole(invite.recipientRole);
      const creator: any = await this.loadRecipientProfile(role, String(invite.influencerId));
      if (!creator) return;
      const base = (process.env.FRONTEND_URL || "https://trendstarz.in").replace(/\/+$/, "");
      const link = `${base}${role === "photographer" ? "/photographer-dashboard" : "/influencer-dashboard"}?invite=${String(invite._id)}`;
      const name = creator.name || creator.username || "there";
      const title = campaignTitle || "the campaign";
      const template =
        outcome === "approved"
          ? { name: "campaign_post_approved" as const, bodyParams: [name, title, link] }
          : outcome === "changes_requested"
            ? { name: "campaign_changes_requested" as const, bodyParams: [name, title, reason || "See details in your dashboard", link] }
            : { name: "campaign_submission_under_review" as const, bodyParams: [name, title, link] };
      await this.whatsAppService.sendToUser(String(invite.influencerId), creator.phoneNumber, creator.isMobileVerified, template);
    } catch {
      // non-critical
    }
  }

  private async loadRecipientProfile(
    role: "influencer" | "photographer",
    recipientId: string,
  ) {
    return this.getRecipientModel(role)
      .findById(recipientId)
      .select(
        "name email phoneNumber username profileImages socialMedia location isPremium premiumEnd createdAt premiumStart contact isEmailVerified isMobileVerified",
      )
      .lean();
  }

  private async loadOwnerPlanAnchor(ownerId: string) {
    const [brand, influencer, photographer] = await Promise.all([
      this.brandModel
        .findById(ownerId)
        .select("createdAt premiumStart premiumEnd isPremium")
        .lean(),
      this.influencerModel
        .findById(ownerId)
        .select("createdAt premiumStart premiumEnd isPremium")
        .lean(),
      this.photographerModel
        .findById(ownerId)
        .select("createdAt premiumStart premiumEnd isPremium")
        .lean(),
    ]);
    return brand || influencer || photographer || null;
  }

  private async loadOwnerVerificationProfile(ownerId: string) {
    const select = "isEmailVerified isMobileVerified";
    const [brand, photographer] = await Promise.all([
      this.brandModel.findById(ownerId).select(select).lean(),
      this.photographerModel.findById(ownerId).select(select).lean(),
    ]);
    return brand || photographer || null;
  }

  private assertVerifiedForCampaignAccess(profile: any, label: string) {
    if (
      profile?.isEmailVerified === true &&
      profile?.isMobileVerified === true
    ) {
      return;
    }
    throw new BadRequestException(
      `${label} must verify both email and mobile before sending or receiving campaign invitations.`,
    );
  }

  private async resolveSenderProfile(ownerId: string): Promise<{
    role: "brand" | "influencer" | "photographer";
    name: string;
    email?: string;
    phoneNumber?: string;
    isMobileVerified?: boolean;
  }> {
    const brand: any = await this.safeFindById(
      this.brandModel,
      ownerId,
      "brandName name email phoneNumber isMobileVerified",
    );
    if (brand) {
      return {
        role: "brand",
        name:
          String(brand.brandName || brand.name || "Brand").trim() || "Brand",
        email: brand.email,
        phoneNumber: brand.phoneNumber,
        isMobileVerified: brand.isMobileVerified,
      };
    }

    const influencer: any = await this.safeFindById(
      this.influencerModel,
      ownerId,
      "name email phoneNumber isMobileVerified",
    );
    if (influencer) {
      return {
        role: "influencer",
        name: String(influencer.name || "Influencer").trim() || "Influencer",
        email: influencer.email,
        phoneNumber: influencer.phoneNumber,
        isMobileVerified: influencer.isMobileVerified,
      };
    }

    const photographer: any = await this.safeFindById(
      this.photographerModel,
      ownerId,
      "name email phoneNumber isMobileVerified",
    );
    if (photographer) {
      return {
        role: "photographer",
        name:
          String(photographer.name || "Photographer").trim() || "Photographer",
        email: photographer.email,
        phoneNumber: photographer.phoneNumber,
        isMobileVerified: photographer.isMobileVerified,
      };
    }

    return { role: "brand", name: "Creator" };
  }

  /**
   * What one side may see of an invite: only their own private closure answer, no admin
   * excuse/slot notes, and an off-platform report only if they made it (the other side is
   * never told about it).
   */
  /** Invite statuses in which the host sees the creator's shipping address. */
  static readonly SHIPPING_ADDRESS_VISIBLE_STATUSES = new Set([
    "accepted",
    "payment_confirmed",
    "working",
    "submitted",
    "completed",
    "approved",
    "disputed",
  ]);

  static forParty(invite: any, side: "creator" | "host"): any {
    if (!invite || typeof invite !== "object") return invite;
    const out: any = { ...invite };
    if (out.closureAnswers) {
      out.closureAnswers = out.closureAnswers[side]
        ? { [side]: out.closureAnswers[side] }
        : undefined;
    }
    delete out.missExcused;
    delete out.slotRestored;
    delete out.whatsappLog; // admin-only send log (2026-11-13)
    // The creator's shipping address: the host gets it as soon as the creator
    // accepts (2026-11-10 — product campaigns ship before any payment step), and
    // loses it on a declined/withdrawn invite and with the rest of the contact
    // details after the post-close window.
    if (
      side === "host" &&
      out.shippingAddress &&
      (!CampaignInvitesService.SHIPPING_ADDRESS_VISIBLE_STATUSES.has(
        String(out.status || "").toLowerCase(),
      ) ||
        CampaignInvitesService.contactExpired(out))
    ) {
      delete out.shippingAddress;
    }
    const report = out.reportedIssue;
    if (report?.category === "offplatform" && report?.reportedByRole !== side) {
      delete out.reportedIssue;
    }
    if (out.cancelRequest && out.cancelRequest.requestedByRole !== side) {
      // The other side sees that TrendStarZ is reviewing a request, not its text.
      out.cancelRequest = {
        type: out.cancelRequest.type,
        status: out.cancelRequest.status,
        requestedByRole: out.cancelRequest.requestedByRole,
      };
    }
    return out;
  }

  /** Contact details stay visible for this long after a collaboration closes. */
  static readonly CONTACT_VISIBLE_AFTER_CLOSE_DAYS = 7;

  /**
   * True once a finished collaboration is more than 7 days old and nothing still needs both
   * sides in touch (no open report, refund hold, late post or settlement). The records
   * themselves are kept; admin views are not affected.
   */
  static contactExpired(invite: any, now = Date.now()): boolean {
    const status = String(invite?.status || "").toLowerCase();
    if (!["completed", "approved"].includes(status)) return false;
    if (
      invite?.reportedIssue?.reportedAt &&
      !invite?.reportedIssue?.resolvedAt
    ) {
      return false;
    }
    if (invite?.financialCaseOpen) return false;
    const closedRaw = invite?.completedAt || invite?.updatedAt;
    const closedAt = closedRaw ? new Date(closedRaw).getTime() : NaN;
    if (!Number.isFinite(closedAt)) return false;
    return (
      now - closedAt >
      CampaignInvitesService.CONTACT_VISIBLE_AFTER_CLOSE_DAYS *
        24 *
        60 *
        60 *
        1000
    );
  }

  /**
   * Online-post campaigns (paid_collab) never share phone or email between host and
   * creator — the brief, deliverables and submission all run in TrendStarZ. Product,
   * location and event campaigns keep contact sharing for coordination.
   */
  static contactSharedForCampaignType(campaignType: unknown): boolean {
    const type = typeof campaignType === "string" ? campaignType : "";
    return type.toLowerCase() !== "paid_collab";
  }

  private isInviteContactVisible(invite: any, campaignType?: unknown): boolean {
    const type =
      campaignType ??
      invite?.campaignId?.campaignType ??
      invite?.campaign?.campaignType;
    if (!CampaignInvitesService.contactSharedForCampaignType(type))
      return false;
    if (CampaignInvitesService.contactExpired(invite)) return false;
    const status = String(invite?.status || "")
      .trim()
      .toLowerCase();
    const paymentConfirmedOrLater = new Set([
      "payment_confirmed",
      "working",
      "submitted",
      "completed",
      "approved",
      "disputed",
    ]).has(status);
    if (paymentConfirmedOrLater) return true;

    // Universal rule across all plans/types:
    // accepted + sender-unlocked OR payment_confirmed+
    return (
      !!invite?.unlocked &&
      new Set([
        "accepted",
        "payment_confirmed",
        "working",
        "submitted",
        "completed",
        "approved",
        "disputed",
      ]).has(status)
    );
  }

  private isLocationDetailsPaymentConfirmed(invite: any): boolean {
    const status = String(invite?.status || "")
      .trim()
      .toLowerCase();
    const paymentConfirmedOrLater = new Set([
      "payment_confirmed",
      "working",
      "submitted",
      "completed",
      "approved",
      "disputed",
    ]).has(status);

    if (paymentConfirmedOrLater) return true;

    // Universal rule across all plans/types:
    // accepted + sender-unlocked OR payment_confirmed+
    // to reveal exact venue/map details.
    if (!invite?.unlocked) return false;
    return new Set([
      "accepted",
      "payment_confirmed",
      "working",
      "submitted",
      "completed",
      "approved",
      "disputed",
    ]).has(status);
  }

  private redactExactLocationDetails(campaign: any): any {
    if (!campaign || typeof campaign !== "object") return campaign;
    const redacted = { ...campaign };
    delete redacted.venueName;
    delete redacted.venueAddress;
    delete redacted.venueGoogleMapUrl;
    delete redacted.venueMapUrl;
    delete redacted.shootLocationAddress;
    delete redacted.shootLocationMapUrl;
    delete redacted.shootLocationNotes;
    return redacted;
  }

  private applyRecipientLocationVisibility(invite: any): any {
    if (this.isLocationDetailsPaymentConfirmed(invite)) {
      return invite;
    }

    const campaign = invite?.campaignId;
    if (!campaign || typeof campaign !== "object") {
      return invite;
    }

    const redactedCampaign = this.redactExactLocationDetails(campaign);
    return {
      ...invite,
      campaignId: redactedCampaign,
      ...(invite?.campaign && typeof invite.campaign === "object"
        ? { campaign: redactedCampaign }
        : {}),
    };
  }

  private omitContactFields<T extends Record<string, any>>(
    value: T,
  ): Omit<T, "email" | "phoneNumber"> {
    const clone = { ...(value || {}) };
    delete clone.email;
    delete clone.phoneNumber;
    return clone;
  }

  private async attachRecipientProfile(invite: any, campaignType?: unknown) {
    const role = this.normalizeRecipientRole(
      invite?.recipientRole || invite?.role || "influencer",
    );
    const recipientId = String(
      invite?.influencerId?._id ||
        invite?.influencerId ||
        invite?.recipientId ||
        "",
    ).trim();
    if (!recipientId) {
      return invite;
    }

    const recipient = await this.loadRecipientProfile(role, recipientId);
    if (!recipient) {
      return invite;
    }

    if (!this.isInviteContactVisible(invite, campaignType)) {
      const redactedRecipient = this.omitContactFields(
        recipient as Record<string, any>,
      );
      return {
        ...invite,
        recipientRole: role,
        influencerId: redactedRecipient,
        ...(role === "photographer"
          ? { photographerId: redactedRecipient }
          : {}),
      };
    }

    const recipientDoc: any = recipient as any;
    const hydratedRecipient = {
      ...recipientDoc,
      email: recipientDoc?.isEmailVerified ? recipientDoc?.email : undefined,
      phoneNumber: recipientDoc?.isMobileVerified
        ? recipientDoc?.phoneNumber
        : undefined,
    };
    return {
      ...invite,
      recipientRole: role,
      influencerId: hydratedRecipient,
      ...(role === "photographer" ? { photographerId: hydratedRecipient } : {}),
    };
  }

  /** True if user has an active premium right now. */
  private isCurrentlyPremium(user: any): boolean {
    if (!user?.isPremium) return false;
    if (!user.premiumEnd) return true;
    return new Date(user.premiumEnd) >= new Date();
  }

  /**
   * Per-user monthly cycle start. Anchor:
   *  - Pro user with active premium → premiumStart
   *  - Otherwise → createdAt (signup)
   * Returns the latest anchor + N months that is <= now.
   */
  private computePlanCycleStart(user: any, now: Date = new Date()): Date {
    const isPremium = this.isCurrentlyPremium(user);
    const anchorRaw =
      isPremium && user?.premiumStart ? user.premiumStart : user?.createdAt;
    const anchor = anchorRaw ? new Date(anchorRaw) : new Date(0);
    if (anchor > now) return anchor;
    const cycle = new Date(anchor);
    while (true) {
      const next = new Date(cycle);
      next.setMonth(next.getMonth() + 1);
      if (next > now) break;
      cycle.setTime(next.getTime());
    }
    return cycle;
  }

  /**
   * Product timeline campaigns past their ship-by date with nothing shipped:
   * flag the invite once (creator told they won't be penalised) and remind the
   * host once a day (2026-11-11).
   */
  @Cron(CronExpression.EVERY_HOUR)
  @SingleInstance()
  async flagDelayedShipping(): Promise<{ flagged: number; reminded: number }> {
    const now = new Date();
    const campaigns: any[] = await this.campaignModel
      .find({ productTimeline: true, shipByDate: { $lt: now } })
      .select("_id title brandId")
      .lean();
    let flagged = 0;
    let reminded = 0;
    for (const campaign of campaigns) {
      const invites: any[] = await this.inviteModel
        .find({
          campaignId: idIn(String(campaign._id)),
          status: { $in: ["accepted", "payment_confirmed", "working"] },
          "productFulfillment.shippedAt": null,
          "productFulfillment.deliveredAt": null,
        })
        .select("_id influencerId brandId recipientRole shippingDelayedAt lastShipReminderAt")
        .lean();
      if (!invites.length) continue;
      const title = campaign.title || "your campaign";
      for (const inv of invites) {
        const role = this.normalizeRecipientRole(inv.recipientRole);
        if (!inv.shippingDelayedAt) {
          const res = await this.inviteModel.updateOne(
            { _id: inv._id, shippingDelayedAt: null },
            { $set: { shippingDelayedAt: now } },
          );
          if (res.modifiedCount) {
            flagged += 1;
            this.notifyInviteParty(
              String(inv.influencerId),
              role,
              "The host hasn't shipped yet",
              `The product for "${title}" is late. You won't be penalised for the delay.`,
              `/${role}-dashboard?invite=${inv._id}`,
            );
          }
        }
        const last = inv.lastShipReminderAt ? new Date(inv.lastShipReminderAt).getTime() : 0;
        if (now.getTime() - last >= 20 * 60 * 60 * 1000) {
          await this.inviteModel.updateOne({ _id: inv._id }, { $set: { lastShipReminderAt: now } });
          reminded += 1;
          this.notifyInviteParty(
            String(inv.brandId),
            "brand",
            "Shipping is overdue",
            `The ship-by date for "${title}" has passed. If you already shipped, add the courier and tracking ID; if not, please ship now.`,
            "/campaigns",
          );
        }
      }
    }
    return { flagged, reminded };
  }

  @Cron(CronExpression.EVERY_HOUR)
  @SingleInstance()
  async autoApproveStaleSubmissionsCron() {
    await this.autoApproveStaleSubmissions();
  }

  /**
   * A submitted post completes on its own when the host's review window ends with no
   * issue raised: "Host mark completed after" + "Auto-complete if host silent after"
   * hours (admin settings). A host who ticked auto-complete ends it at the first one.
   */
  async autoApproveStaleSubmissions() {
    const waitHours = await this.getSubmissionApprovalWaitHours();
    const silentHours = await this.getSubmissionAutoCompleteGraceHours();
    const now = Date.now();
    const optInCutoff = new Date(now - waitHours * 60 * 60 * 1000);
    const silentCutoff = new Date(now - (waitHours + silentHours) * 60 * 60 * 1000);
    const staleSubmissions = await this.submissionModel
      .find({
        status: "submitted",
        $or: [
          { hostAutoCompleteEnabled: true, submittedAt: { $lte: optInCutoff } },
          { submittedAt: { $lte: silentCutoff } },
          // Older rows without submittedAt: fall back to when they were created.
          { submittedAt: null, createdAt: { $lte: silentCutoff } },
        ],
      })
      .lean();

    let autoApprovedCount = 0;

    for (const stale of staleSubmissions) {
      const submission = await this.submissionModel.findById(stale._id);
      if (!submission || submission.status !== "submitted") continue;

      const invite = await this.inviteModel.findById(submission.inviteId);
      // Only a post still waiting for review — never one under dispute or closed.
      if (!invite || invite.status !== "submitted") continue;

      if (await this.autoCompleteSubmission(submission, invite)) autoApprovedCount++;
    }

    return {
      success: true,
      autoApprovedCount,
      waitHours,
      totalHours: waitHours + silentHours,
    };
  }

  /** When the host's review window for this post ends (it completes on its own then). */
  private reviewWindowEndsAt(
    submission: any,
    waitHours: number,
    silentHours: number,
  ): Date | null {
    const hours = submission?.hostAutoCompleteEnabled ? waitHours : waitHours + silentHours;
    return this.getHostAutoCompleteAt(submission, hours);
  }

  /**
   * Where a proof image (posted screenshot, payment screenshot) may be stored,
   * and whether this caller may upload it. `id` is an invite id (creator
   * proofs) or a campaign id (the host's payment screenshot). Admins upload
   * payout proofs with any id.
   */
  async proofUploadCampaignId(
    id: string,
    requesterId: string,
    role?: string,
  ): Promise<string | null> {
    const isAdmin = ["admin", "subadmin"].includes(String(role || "").toLowerCase());
    if (Types.ObjectId.isValid(id)) {
      const invite: any = await this.inviteModel
        .findById(id)
        .select("campaignId brandId influencerId")
        .lean();
      if (invite) {
        const party = [String(invite.brandId), String(invite.influencerId)].includes(requesterId);
        if (!party && !isAdmin) throw new ForbiddenException("This invite does not belong to you");
        return invite.campaignId ? String(invite.campaignId) : null;
      }
      const campaign: any = await this.campaignModel.findById(id).select("brandId").lean();
      if (campaign) {
        if (String(campaign.brandId) !== requesterId && !isAdmin) {
          throw new ForbiddenException("This campaign does not belong to you");
        }
        return String(campaign._id);
      }
    }
    if (isAdmin) return null; // payout proofs: shared folder
    throw new NotFoundException("Invite or campaign not found");
  }

  async getCampaignIdForInvite(inviteId: string): Promise<string | null> {
    const invite = (await this.inviteModel
      .findById(inviteId)
      .select("campaignId")
      .lean()) as any;
    return invite?.campaignId ? String(invite.campaignId) : null;
  }

  /**
   * Stage 3B-4 — recipients that already hold an invite for this campaign (any
   * status). Optionally limited to `recipientIds`.
   */
  /**
   * Ids of the given creators whose monthly invite slots are all used — the
   * same rule the send check applies (cap from their free/pro plan).
   */
  async fullyBookedRecipientIds(
    role: "influencer" | "photographer",
    creatorIds: string[],
  ): Promise<Set<string>> {
    const ids = (creatorIds || []).filter((id) => Types.ObjectId.isValid(id));
    if (!ids.length) return new Set();
    const userType = role === "photographer" ? "Photographer" : "Influencer";
    const model =
      role === "photographer" ? this.photographerModel : this.influencerModel;
    let freeCap = 1;
    let proCap = 10;
    try {
      const [freePlan, proPlan] = await Promise.all([
        this.plansService.findFreePlanForUserType(userType),
        this.plansService.findProPlanForUserType(userType),
      ]);
      freeCap = receivedInvitesPerMonthFrom(freePlan?.limits) ?? freeCap;
      proCap = receivedInvitesPerMonthFrom(proPlan?.limits) ?? proCap;
    } catch {
      // fall back to the defaults above
    }
    const creators: any[] = await model
      .find({ _id: { $in: ids } })
      .select("createdAt premiumStart premiumEnd isPremium")
      .lean();
    return fullyBookedCreatorIds(this.inviteModel, creators, (c) =>
      this.isCurrentlyPremium(c) ? proCap : freeCap,
    );
  }

  async invitedRecipientIds(
    campaignId: string,
    recipientIds?: string[],
  ): Promise<Set<string>> {
    const campaignForms: any[] = [campaignId];
    if (Types.ObjectId.isValid(campaignId))
      campaignForms.push(new Types.ObjectId(campaignId));
    const filter: Record<string, any> = { campaignId: { $in: campaignForms } };
    if (recipientIds) {
      filter.influencerId = {
        $in: recipientIds
          .filter((id) => Types.ObjectId.isValid(id))
          .map((id) => new Types.ObjectId(id)),
      };
    }
    const ids: unknown[] = await this.inviteModel.distinct(
      "influencerId",
      filter,
    );
    return new Set(ids.map((id) => String(id)));
  }

  /**
   * Stage 3B-4 — same owner rule as create(): the requester is the campaign
   * owner by id, or by one of the owner's usernames.
   */
  async isCampaignOwner(
    campaignOwnerId: string,
    requesterId: string,
  ): Promise<boolean> {
    const owner = String(campaignOwnerId || "").trim();
    const requester = String(requesterId || "").trim();
    if (!owner || !requester) return false;
    if (owner === requester) return true;
    return (await this.resolveOwnerIdentifiers(requester)).includes(owner);
  }

  /**
   * Sending counts the campaign's invites, the creator's monthly slots and the
   * host's monthly invites, then creates. Requests touching the same campaign,
   * creator or host run one at a time, so two sent together can't both pass a limit.
   */
  async create(
    brandId: string,
    data: any,
    options: { invitedByAdminId?: string } = {},
  ) {
    const recipientId = String(
      data?.recipientId || data?.influencerId || data?.photographerId || "",
    ).trim();
    return withRequestLocks(
      [
        data?.campaignId ? campaignInvitesLockKey(String(data.campaignId)) : "",
        recipientId ? creatorSlotLockKey(recipientId) : "",
        hostInvitesLockKey(String(brandId)),
      ],
      () => this.createInvite(brandId, data, options),
    );
  }

  private async createInvite(
    brandId: string,
    data: any,
    options: { invitedByAdminId?: string } = {},
  ) {
    const campaign: any = await this.campaignModel
      .findById(data.campaignId)
      .lean();
    if (!campaign) throw new NotFoundException("Campaign not found");
    // Allow if campaign owner matches creator id/username across supported owner profiles.
    if (String(campaign.brandId) !== brandId) {
      const ownerIdentifiers = await this.resolveOwnerIdentifiers(brandId);
      if (!ownerIdentifiers.includes(String(campaign.brandId))) {
        throw new BadRequestException("Not your campaign");
      }
    }
    const ownerProfile = await this.loadOwnerVerificationProfile(brandId);
    this.assertVerifiedForCampaignAccess(ownerProfile, "Campaign owner");
    // Invites can be queued by the owner while the campaign is pending review;
    // recipients cannot accept until it goes live. Draft, rejected, completed
    // and cancelled campaigns take no invites — for collaborations AND brand
    // campaigns (brand campaigns used to skip this check, so an API call could
    // invite into a finished campaign and use up plan/creator invite limits).
    {
      const campStatus = String(campaign?.status || "")
        .trim()
        .toLowerCase();
      if (!INVITE_SENDABLE_CAMPAIGN_STATUSES.has(campStatus)) {
        throw new BadRequestException("Invites can only be sent for active or pending-review campaigns.");
      }
    }
    const recipientRole = this.normalizeRecipientRole(data?.recipientRole);
    const recipientId = String(
      data?.recipientId || data?.influencerId || data?.photographerId || "",
    ).trim();
    if (!recipientId) {
      throw new BadRequestException("Recipient is required");
    }
    const recipientDoc: any = await this.loadRecipientProfile(
      recipientRole,
      recipientId,
    );
    if (!recipientDoc) {
      throw new BadRequestException(
        recipientRole === "photographer"
          ? "Photographer not found"
          : "Influencer not found",
      );
    }
    this.assertVerifiedForCampaignAccess(recipientDoc, "Recipient");
    await this.profileVerificationService.assertCampaignEligible(
      recipientId,
      recipientRole,
      "recipient",
    );
    // Same re-invite rule the invite pickers apply (was UI-only before).
    const priorInvites = await this.inviteModel
      .find({ campaignId: idIn(campaign._id), influencerId: recipientId })
      .select("status")
      .lean();
    const reinviteBlock = reinviteBlockReason(priorInvites as any[]);
    if (reinviteBlock) throw new BadRequestException(reinviteBlock);
    // Enforce invite limits for brands (admin-manageable)
    const caps = await this.plansService.getUserPlanCapabilities(brandId);
    const capFeatures = Array.isArray(caps?.features) ? caps.features : [];
    const capLimits = Array.isArray(caps?.limits) ? caps.limits : [];
    const configuredMaxInvitesPerCampaign = capLimits.find(
      (l: any) => l.key === "maxInvitesPerCampaign",
    )?.value;
    const isBarter = isBarterOrLocationCampaign(campaign);
    // Barter/location campaigns have their own invite limit (plan limit, default 3).
    const maxInvitesPerCampaign = isBarter
      ? barterLimitsFrom(capLimits).invitesPerCampaign
      : configuredMaxInvitesPerCampaign !== undefined
        ? Number(configuredMaxInvitesPerCampaign)
        : caps?.hasPremium
          ? 10
          : 1;
    const canInviteUsers = capFeatures.some(
      (f: any) => String(f?.key || "") === "canInviteUsers" && !!f?.value,
    );
    const canInviteByLimit =
      Number(maxInvitesPerCampaign) === -1 || Number(maxInvitesPerCampaign) > 0;
    if (!canInviteUsers && !canInviteByLimit) {
      throw new BadRequestException(
        "Upgrade to Premium to send campaign invites.",
      );
    }
    const maxInvitesPerMonthEntry = capLimits.find(
      (l: any) => l.key === "maxInvitesPerMonth",
    );
    // Count invites for this campaign. Invite volume is controlled by the
    // sender's plan; campaign.maxInfluencers is the accepted-slot close target.
    const inviteCount = await this.inviteModel.countDocuments(
      await this.consumingInviteFilter(data.campaignId),
    );
    const acceptanceCloseAt = this.getRoleAcceptanceCloseAt(
      campaign,
      recipientRole,
    );
    if (
      campaign?.acceptanceDeadline &&
      Date.now() > new Date(campaign.acceptanceDeadline).getTime()
    ) {
      throw new BadRequestException(
        "Campaign acceptance is closed by deadline.",
      );
    }
    if (acceptanceCloseAt > 0) {
      // 'disputed' excluded so no-show slots can be re-filled
      const acceptedCount = await this.countAcceptedForRole(
        data.campaignId,
        recipientRole,
      );
      if (acceptedCount >= acceptanceCloseAt) {
        throw new BadRequestException(
          `Campaign acceptance is closed for ${recipientRole}s (${acceptedCount}/${acceptanceCloseAt} reached).`,
        );
      }
    }
    if (maxInvitesPerCampaign !== -1 && inviteCount >= maxInvitesPerCampaign) {
      throw new BadRequestException(
        isBarter
          ? `Plan limit: barter and location campaigns can invite up to ${maxInvitesPerCampaign} creators.`
          : `Plan limit: Only ${maxInvitesPerCampaign} invites per campaign allowed (a paid invite stays counted even if it closed or was refunded). Upgrade for more.`,
      );
    }
    // Per-month cap only applies when explicitly set in the plan
    if (
      maxInvitesPerMonthEntry !== undefined &&
      maxInvitesPerMonthEntry.value !== -1
    ) {
      const ownerDoc = await this.loadOwnerPlanAnchor(brandId);
      const cycleStart = this.computePlanCycleStart(ownerDoc);
      const monthInviteCount = await this.inviteModel.countDocuments({
        brandId,
        createdAt: { $gte: cycleStart },
      });
      if (monthInviteCount >= maxInvitesPerMonthEntry.value) {
        throw new BadRequestException(
          // Counts every invite this owner sent since their plan month started.
          `Plan limit: Only ${maxInvitesPerMonthEntry.value} invites per month allowed. Upgrade for more.`,
        );
      }
    }

    // Enforce recipient cap (anchored to the recipient's plan-start)
    const recipientCaps =
      await this.plansService.getUserPlanCapabilities(recipientId);
    const recipientLimits = Array.isArray(recipientCaps?.limits)
      ? recipientCaps.limits
      : [];
    if (recipientDoc) {
      // Own key when the plan sets it; else the shared per-campaign value (old behaviour).
      const recipientMonthlyCap =
        receivedInvitesPerMonthFrom(recipientLimits) ?? -1;
      if (recipientMonthlyCap !== -1) {
        const recipientMonthCount = await countUsedMonthlySlots(
          this.inviteModel,
          recipientId,
          recipientDoc,
        );
        if (recipientMonthCount >= recipientMonthlyCap) {
          throw new BadRequestException(
            `This ${recipientRole} has reached their monthly invite limit (${recipientMonthlyCap}). Try again after their next cycle.`,
          );
        }
      }
    }

    let normalizedDueDate: Date | null = null;
    if (data?.dueDate) {
      const parsedDueDate = new Date(data.dueDate);
      if (!Number.isNaN(parsedDueDate.getTime())) {
        normalizedDueDate = parsedDueDate;
      }
    }
    if (!normalizedDueDate && campaign?.acceptanceDeadline) {
      const parsedDeadline = new Date(campaign.acceptanceDeadline);
      if (!Number.isNaN(parsedDeadline.getTime())) {
        normalizedDueDate = parsedDeadline;
      }
    }

    // Allow-list, never `...data`: every other invite field (status, amounts,
    // unlocked, payment/fee timestamps, terms) is set only by the recipient's
    // answer and the payment flows — a sender must not be able to pre-fill them.
    const invite = new this.inviteModel({
      campaignId: String(campaign._id),
      brandId,
      influencerId: recipientId,
      recipientRole,
      dueDate: normalizedDueDate,
      // Set only by the admin eligibility flow (Stage 3B-4), never from the request body.
      invitedByAdminId: options.invitedByAdminId ?? undefined,
      invitedByAdminAt: options.invitedByAdminId ? new Date() : undefined,
    });
    let saved: any;
    try {
      saved = await invite.save();
    } catch (err: any) {
      // uniq_active_invite_per_recipient (cron/uniqueConstraints.js) caught a parallel send.
      if (err?.code === 11000) {
        throw new BadRequestException(
          "This creator has already been invited to this campaign.",
        );
      }
      throw err;
    }
    // The campaign may have been closed (completed, cancelled, sent back to draft)
    // while this invite was being checked: don't leave an invite in it.
    const campaignNow: any = await this.campaignModel
      .findById(campaign._id, { status: 1 })
      .lean();
    if (
      !INVITE_SENDABLE_CAMPAIGN_STATUSES.has(
        String(campaignNow?.status || "").trim().toLowerCase(),
      )
    ) {
      await this.inviteModel.deleteOne({ _id: saved._id });
      throw new BadRequestException(
        "Invites can only be sent for active or pending-review campaigns.",
      );
    }

    const senderRole: PlatformEventActorRole =
      String(campaign?.ownerType || "") === "photographer"
        ? "photographer"
        : "brand";
    await this.platformEvents.record({
      eventType: "creator_invited",
      timestamp: saved.createdAt || new Date(),
      userId: brandId,
      userRole: senderRole,
      ...this.inviteEventRefs(saved),
      platform: saved.selectedPlatform || null,
      metadata: {
        campaignMode: campaign?.campaignMode || null,
        campaignType: campaign?.campaignType || null,
        // Invites can be queued while a collaboration is still pending review;
        // the recipient only sees it once the campaign is live.
        campaignLiveAtInvite: this.isCampaignLiveForRecipient(campaign),
        invitedByAdmin: !!options.invitedByAdminId,
      },
      dedupeKey: `creator_invited:${String(saved._id)}`,
    });

    if (this.isCampaignLiveForRecipient(campaign)) {
      try {
        const sender = await this.resolveSenderProfile(brandId);
        // New campaign invite emails are disabled by product request.
        // Push notification to recipient
        this.pushService
          .sendToUser(
            String(recipientId),
            {
              title: "New Campaign Invite 🎉",
              body: `${sender.name || "A creator"} invited you to "${campaign.title}"`,
              // Opens this invite directly on the dashboard.
              url: `${recipientRole === "photographer" ? "/photographer-dashboard" : "/influencer-dashboard"}?invite=${saved._id}`,
            },
            "campaign",
          )
          .catch(() => {
            /* non-critical */
          });
        this.notificationsService
          .createForUser({
            userId: String(recipientId),
            userRole: recipientRole,
            title: "New Campaign Invite",
            body: `${sender.name || "A creator"} invited you to "${campaign.title}"`,
            // Opens this invite directly on the dashboard.
            url: `${recipientRole === "photographer" ? "/photographer-dashboard" : "/influencer-dashboard"}?invite=${saved._id}`,
          })
          .catch(() => {
            /* non-critical */
          });
        // WhatsApp (off until campaign_invite_received is approved and listed in WHATSAPP_TEMPLATES).
        this.loadRecipientProfile(recipientRole, String(recipientId))
          .then((recipient: any) => {
            if (!recipient) return;
            return this.whatsAppService.sendToUser(
              String(recipientId),
              recipient.phoneNumber,
              recipient.isMobileVerified,
              {
                name: "campaign_invite_received",
                bodyParams: inviteReceivedParams({
                  creatorName: recipient.name || recipient.username || "there",
                  senderName: sender.name || "A creator",
                  senderRole: sender.role,
                  campaignTitle: campaign.title || "a campaign",
                  location: inviteLocationLabel(campaign),
                  respondBefore: campaignRespondBeforeLabel(campaign),
                  inviteUrl: creatorInviteLink(recipientRole, saved._id),
                }),
              },
            );
          })
          .then((r: any) =>
            r?.sent ? recordInviteWhatsApp(this.inviteModel, saved._id, "inviteOnly", "auto") : undefined,
          )
          .catch(() => {
            /* non-critical */
          });
      } catch (err) {
        console.error("Failed to send invite notification:", err);
      }
    }

    return saved;
  }

  async findByCampaign(
    campaignId: string,
    requesterId?: string,
    requesterRole?: string,
  ) {
    if (requesterId && String(requesterRole || "").toLowerCase() !== "admin") {
      const campaign: any = await this.campaignModel
        .findById(campaignId)
        .select("brandId")
        .lean();
      if (!campaign || String(campaign.brandId) !== String(requesterId)) {
        throw new BadRequestException("Not your campaign");
      }
    }
    // Query using both string and ObjectId forms to handle legacy/mixed data
    try {
      const { Types } = await import("mongoose");
      const queries: any[] = [{ campaignId }];
      if (/^[a-fA-F0-9]{24}$/.test(campaignId)) {
        queries.push({ campaignId: new Types.ObjectId(campaignId) });
      }
      const invites = await this.inviteModel.find({ $or: queries }).lean();
      const campaignForType: any = await this.campaignModel
        .findById(campaignId)
        .select("campaignType")
        .lean()
        .catch(() => null);

      const enriched = await Promise.all(
        (Array.isArray(invites) ? invites : []).map((inv: any) =>
          this.attachRecipientProfile(inv, campaignForType?.campaignType),
        ),
      );

      const isAdmin = String(requesterRole || "").toLowerCase() === "admin";
      if (isAdmin) {
        const withSubmissions = await this.attachLatestSubmissions(enriched);
        return this.attachLatestPayouts(withSubmissions);
      }
      return enriched.map((inv: any) =>
        CampaignInvitesService.forParty(inv, "host"),
      );
    } catch {
      return [];
    }
  }

  private normalizeInfluencerInviteScope(
    scope?: string,
  ): "campaign" | "collaboration" | null {
    const normalized = String(scope || "")
      .trim()
      .toLowerCase();
    if (normalized === "campaign") return "campaign";
    if (normalized === "collaboration") return "collaboration";
    return null;
  }

  private isCollaborationCampaign(campaign: any): boolean {
    const ownerType = String(
      campaign?.ownerType || "",
    )
      .trim()
      .toLowerCase();
    const requestKind = String(campaign?.requestKind || "")
      .trim()
      .toLowerCase();
    return (
      ownerType === "photographer" ||
      ownerType === "videographer" ||
      requestKind === "photographer_collaboration" ||
      requestKind === "videographer_collaboration"
    );
  }

  private isCampaignLiveForRecipient(campaign: any): boolean {
    const status = String(campaign?.status || "")
      .trim()
      .toLowerCase();
    return status === "active" || status === "completed";
  }

  private assertCampaignLiveForRecipient(campaign: any, action: string) {
    if (this.isCampaignLiveForRecipient(campaign)) return;
    throw new BadRequestException(
      `This campaign is still under admin review. You can ${action} after it is approved.`,
    );
  }

  /**
   * Once a host ends a campaign, no new forward progress (accept/start work/submit) should
   * be possible, regardless of any individual invite's selected posting date. Deliberately
   * separate from `assertCampaignLiveForRecipient` — that one still treats 'completed' as
   * live for read/contact-unlock purposes; this one is only for actions that create new work.
   */
  private assertCampaignNotEnded(campaign: any, action: string) {
    const status = String(campaign?.status || "")
      .trim()
      .toLowerCase();
    if (status === "completed") {
      throw new BadRequestException(
        `This campaign has ended. You can no longer ${action}.`,
      );
    }
  }

  /**
   * Single source of truth for the late-submission grace window — see
   * submissionWindow (campaign-deadlines.util): post date + 24h (+24h grace unless
   * strict), never less than the admin grace (paidGraceHours) after payment, plus
   * any admin extension. Callers only call this when the invite has a selectedPostDate.
   */
  computeGraceDeadline(
    invite: any,
    campaign: any,
    paidGraceHours = 0,
  ): { isLate: boolean; daysLate: number; closesAt: Date } {
    const ONE_DAY_MS = 24 * 60 * 60 * 1000;
    const window = submissionWindow(
      invite,
      campaign?.postingDeadlineMode,
      paidGraceHours,
    );
    if (!window) {
      // No post date → no deadline (callers check selectedPostDate first).
      return { isLate: false, daysLate: 0, closesAt: new Date(8.64e15) };
    }
    const { strictDeadline, closesAt } = window;
    const now = Date.now();
    const isLate = now > strictDeadline.getTime();
    const daysLate = isLate
      ? Math.ceil((now - strictDeadline.getTime()) / ONE_DAY_MS)
      : 0;
    return { isLate, daysLate, closesAt };
  }

  /**
   * Latest posting-window close (selectedPostDate + grace, per the campaign's
   * postingDeadlineMode — computeGraceDeadline) among the campaign's accepted
   * but not-yet-submitted invites; null when none has a post date. The campaign
   * auto-close waits for this, so a post date on (or near) the campaign's last
   * day still gets its full window instead of being cut off by the campaign-level
   * grace (CMP-24, 2026-10-06).
   */
  async latestOpenPostingDeadline(campaignId: unknown): Promise<Date | null> {
    const id = String(campaignId);
    const [campaign, invites, graceHours] = await Promise.all([
      this.campaignModel.findById(id).select("postingDeadlineMode").lean(),
      this.inviteModel
        .find({
          campaignId: { $in: [campaignId, id] },
          status: { $in: ["accepted", "payment_confirmed", "working"] },
          selectedPostDate: { $ne: null },
        })
        .select(
          "selectedPostDate paymentConfirmedAt submissionDeadlineExtendedTo productFulfillment.deliveredAt platformFeePaidAt",
        )
        .lean(),
      this.getPaidSubmitGraceHours(),
    ]);
    let latest: number | null = null;
    for (const invite of (invites as any[]) || []) {
      const closesAt = this.computeGraceDeadline(
        invite,
        campaign,
        graceHours,
      ).closesAt;
      const t = closesAt.getTime();
      if (Number.isFinite(t) && (latest === null || t > latest)) latest = t;
    }
    return latest === null ? null : new Date(latest);
  }

  private toPaiseFromMaybeRupees(value: any): number {
    const n = Number(value || 0);
    if (!Number.isFinite(n) || n <= 0) return 0;
    // Invite card prices/counters are entered in rupees.
    return Math.round(n * 100);
  }

  private toRupeesFromPaise(value: any): number {
    const n = Number(value || 0);
    if (!Number.isFinite(n) || n <= 0) return 0;
    return Math.round(n / 100);
  }

  private isDeliverableBasedPricing(
    campaign: any,
    recipientRole: "influencer" | "photographer",
  ): boolean {
    const t = String(campaign?.campaignType || "")
      .trim()
      .toLowerCase();
    const ownerType = String(
      campaign?.ownerType || "",
    )
      .trim()
      .toLowerCase();
    if (t === "reel_collab") return true;
    if (
      t === "paid_collab" &&
      ownerType !== "photographer" &&
      recipientRole === "influencer"
    )
      return true;
    // invite_location campaigns can configure per-content-type pricing in socialMedia.
    if (t === "invite_location" && Array.isArray(campaign?.socialMedia)) {
      return campaign.socialMedia.some(
        (sm: any) =>
          Array.isArray(sm?.contentTypes) &&
          sm.contentTypes.some(
            (ct: any) => ct?.enabled && Number(ct?.price || 0) > 0,
          ),
      );
    }
    return false;
  }

  private resolveDeliverableOfferRupees(
    campaign: any,
    selectedPlatform?: string,
    selectedContentType?: string,
  ): number {
    if (
      !selectedPlatform ||
      !selectedContentType ||
      !Array.isArray(campaign?.socialMedia)
    ) {
      return 0;
    }
    const smEntry = campaign.socialMedia.find(
      (sm: any) =>
        String(sm?.platform || "").toLowerCase() ===
        String(selectedPlatform || "").toLowerCase(),
    );
    if (isFileSharePlatform(selectedPlatform)) {
      return fileShareOfferRupees(smEntry, selectedContentType);
    }
    const ctEntry = smEntry?.contentTypes?.find(
      (ct: any) =>
        String(ct?.name || "").toLowerCase() ===
          String(selectedContentType || "").toLowerCase() && !!ct?.enabled,
    );
    const rupees = Number(ctEntry?.price || 0);
    return Number.isFinite(rupees) && rupees > 0 ? rupees : 0;
  }

  /** A Video (File Share) choice must be a format the host enabled, or both for "Raw + Edited". */
  private assertFileShareChoice(
    campaign: any,
    platform: string | undefined,
    contentType: string | undefined,
  ): void {
    const row = (campaign?.socialMedia || []).find((sm: any) =>
      isFileSharePlatform(sm?.platform),
    );
    const enabled = new Set(
      (row?.contentTypes || [])
        .filter((ct: any) => ct?.enabled)
        .map((ct: any) => String(ct?.name || "").toLowerCase().trim()),
    );
    const wanted = isFileShareCombined(contentType)
      ? [FILE_SHARE_RAW, FILE_SHARE_EDITED]
      : [String(contentType || "")];
    if (!row || !wanted.every((name) => enabled.has(name.toLowerCase().trim()))) {
      throw new BadRequestException(
        `This campaign doesn't offer "${contentType || "that"}" for ${platform}. Choose one of the listed video formats.`,
      );
    }
  }

  /**
   * Who the creator shares a Video (File Share) with: the host (campaign's
   * access email, else the host's login email) and TrendStarZ review. Only for
   * File Share invites once the collaboration is confirmed — paid collab: host's
   * payment verified; product / location: platform fee paid (or none due) —
   * the same point the creator may submit. Null otherwise.
   */
  private async fileShareAccessFor(invite: any, campaign: any) {
    if (!isFileSharePlatform(invite?.selectedPlatform)) return null;
    const status = String(invite?.status || "").toLowerCase();
    const confirmedStates = new Set([
      "payment_confirmed",
      "working",
      "submitted",
      "completed",
      "approved",
      "disputed",
    ]);
    const isPaidCollab =
      String(campaign?.campaignType || "").toLowerCase() === "paid_collab";
    const confirmed =
      confirmedStates.has(status) ||
      (status === "accepted" && !isPaidCollab && !awaitingPlatformFee(invite));
    if (!confirmed) return null;
    let hostEmail = normalizeShareEmail(campaign?.fileShareAccessEmail);
    if (!hostEmail) {
      const host = await this.resolveSenderProfile(String(invite.brandId));
      hostEmail = normalizeShareEmail(host?.email);
    }
    const settings: any = await this.appSettingsModel
      .findOne({})
      .select("fileShareReviewEmail")
      .lean();
    const reviewEmail =
      normalizeShareEmail(settings?.fileShareReviewEmail) ||
      DEFAULT_FILE_SHARE_REVIEW_EMAIL;
    return { hostEmail: hostEmail || null, reviewEmail };
  }

  private isCampaignDeletedForRecipient(campaign: any): boolean {
    if (!campaign || typeof campaign !== "object") return true;
    const status = String(campaign?.status || "")
      .trim()
      .toLowerCase();
    return (
      campaign?.isDeleted === true ||
      !!campaign?.deletedAt ||
      status === "deleted"
    );
  }

  private isCollaborationInvite(
    invite: any,
    photographerOwnerIds?: Set<string>,
  ): boolean {
    const campaign = invite?.campaignId || {};
    const ownerType = String(
      campaign?.ownerType || "",
    )
      .trim()
      .toLowerCase();
    const requestKind = String(campaign?.requestKind || "")
      .trim()
      .toLowerCase();
    if (
      ownerType === "photographer" ||
      ownerType === "videographer" ||
      requestKind === "photographer_collaboration" ||
      requestKind === "videographer_collaboration"
    ) {
      return true;
    }
    return photographerOwnerIds?.has(String(campaign?.brandId || "")) || false;
  }

  private async attachLatestSubmissions(invites: any[]): Promise<any[]> {
    const inviteIds = (invites || [])
      .map((invite: any) => String(invite?._id || ""))
      .filter(Boolean);
    if (!inviteIds.length) return invites || [];

    const inviteObjectIds = inviteIds
      .filter((id) => Types.ObjectId.isValid(id))
      .map((id) => new Types.ObjectId(id));
    const submissionQuery: any = {
      $or: [{ inviteId: { $in: inviteIds } }],
    };
    if (inviteObjectIds.length) {
      submissionQuery.$or.push({ inviteId: { $in: inviteObjectIds } });
    }

    const submissions: any[] = await this.submissionModel
      .find(submissionQuery)
      .select(
        "inviteId postUrl postType postPlatform status submittedAt reviewedAt autoCompletedAt hostAutoCompleteEnabled hostAutoCompleteEnabledAt createdAt updatedAt brandFeedback disputeIssueReason disputeReason disputeEvidenceUrl resubmissionCount deliveryMethod deliveryNotes accessConfirmedAt",
      )
      .sort({ submittedAt: -1, createdAt: -1 })
      .lean();

    const byInviteId = new Map<string, any>();
    for (const submission of submissions || []) {
      const key = String(submission?.inviteId || "");
      if (key && !byInviteId.has(key)) {
        byInviteId.set(key, submission);
      }
    }

    return (invites || []).map((invite: any) => ({
      ...invite,
      latestSubmission: byInviteId.get(String(invite?._id || "")) || null,
    }));
  }

  private async attachLatestPayouts(invites: any[]): Promise<any[]> {
    const inviteIds = (invites || [])
      .map((invite: any) => String(invite?._id || ""))
      .filter(Boolean);
    if (!inviteIds.length) return invites || [];

    const inviteObjectIds = inviteIds
      .filter((id) => Types.ObjectId.isValid(id))
      .map((id) => new Types.ObjectId(id));
    const txQuery: any = {
      $or: [{ inviteId: { $in: inviteIds } }],
    };
    if (inviteObjectIds.length) {
      txQuery.$or.push({ inviteId: { $in: inviteObjectIds } });
    }

    const transactions: any[] = await this.campaignTransactionModel
      .find(txQuery)
      .select(
        "inviteId payerTotal recipientPayout gateway gatewayOrderId gatewayPaymentId utrNumber payoutStatus payoutGatewayProvider payoutInitiatedAt payoutSettledAt payoutTransferId payoutUtr",
      )
      .lean();

    const byInviteId = new Map<string, any>();
    for (const tx of transactions || []) {
      const key = String(tx?.inviteId || "");
      if (key) byInviteId.set(key, tx);
    }

    return (invites || []).map((invite: any) => ({
      ...invite,
      latestPayout: byInviteId.get(String(invite?._id || "")) || null,
    }));
  }

  /** The creator's own social accounts (for "your tier changed since this invite"); [] on any error. */
  private async ownSocialMedia(model: Model<any>, creatorId: string) {
    try {
      const doc: any = await model
        .findById(creatorId)
        .select("socialMedia")
        .lean();
      return Array.isArray(doc?.socialMedia) ? doc.socialMedia : [];
    } catch {
      return [];
    }
  }

  async findByInfluencer(influencerId: string, scope?: string) {
    const invites: any[] = await this.inviteModel
      .find({
        influencerId,
        $or: [
          { recipientRole: { $exists: false } },
          { recipientRole: "influencer" },
        ],
      })
      .populate(
        "campaignId",
        "title description script status campaignMode budgetMin budgetMax campaignType pricePerInfluencer maxInfluencers startDate endDate timelineStart timelineEnd acceptanceDeadline deliverables platforms socialMedia specialInstructions venueName venueAddress venueCity venueDistrict venueState venueGoogleMapUrl productValue productDescription productPaymentMode productPaymentAmount productShippingRequired productOptionQuestion productOptionChoices productTimeline shipByDate earliestPostDate inviteBenefits ownerType createdByRole requestKind brandId image images galleryImages promotionUrlType promotionUrl suggestedCaption hashtags resourceImages campaignNumber",
      )
      .populate(
        "brandId",
        "brandName brandUsername brandLogo location categories website email phoneNumber isEmailVerified isMobileVerified",
      )
      .lean();

    const campaignOwnerIds = [
      ...new Set(
        (invites || [])
          .map((inv: any) => String(inv?.campaignId?.brandId || ""))
          .filter(Boolean),
      ),
    ];
    const photographerOwnerRows: any[] = campaignOwnerIds.length
      ? await this.photographerModel
          .find({ _id: { $in: campaignOwnerIds } })
          .select("_id")
          .lean()
      : [];
    const photographerOwnerIds = new Set(
      (photographerOwnerRows || [])
        .map((p: any) => String(p?._id || ""))
        .filter(Boolean),
    );

    const feedScope = this.normalizeInfluencerInviteScope(scope);
    const scoped = (invites || []).filter((inv: any) => {
      if (!feedScope) return true;
      const isCollab = this.isCollaborationInvite(inv, photographerOwnerIds);
      return feedScope === "collaboration" ? isCollab : !isCollab;
    });

    const visible = scoped.filter((inv: any) => {
      const campaign = inv?.campaignId;
      if (!campaign) return false;
      if (this.isCampaignDeletedForRecipient(campaign)) return false;
      return this.isCampaignLiveForRecipient(campaign);
    });

    // Every screen that renders the invite feed (dashboard, campaign management) passes a
    // scope; the only scope-less caller is brand-profile-view's background lookup for a
    // completed invite, which doesn't show invites — so it must not count as a view.
    if (feedScope) {
      this.recordInviteViews(visible, influencerId, "influencer");
    }

    const visibleWithSubmissions = await this.attachLatePostWindows(
      await this.attachLatestSubmissions(visible),
    );
    const ownSocial = await this.ownSocialMedia(
      this.influencerModel,
      influencerId,
    );

    // Strip brand contact details from invites that haven't been unlocked yet
    return visibleWithSubmissions.map((rawInv: any) => {
      const inv = {
        ...CampaignInvitesService.forParty(
          this.applyRecipientLocationVisibility(rawInv),
          "creator",
        ),
        tierChangedSinceInvite: tierChangesSinceInvite(ownSocial, rawInv),
      };
      if (inv.brandId) {
        const shouldShowContact = this.isInviteContactVisible(inv);
        if (!shouldShowContact) {
          const safeB = this.omitContactFields(inv.brandId);
          return { ...inv, brandId: safeB };
        }
        const safeBrand = {
          ...inv.brandId,
          // Once contact is unlocked, both sides should see the brand's saved contact details.
          email: inv.brandId?.email,
          phoneNumber: inv.brandId?.phoneNumber,
        };
        return { ...inv, brandId: safeBrand };
      }
      return inv;
    });
  }

  async findByPhotographer(photographerId: string) {
    const invites: any[] = await this.inviteModel
      .find({
        influencerId: photographerId,
        $or: [
          { recipientRole: "photographer" },
          { recipientRole: { $exists: false } },
          { recipientRole: "influencer" },
        ],
      })
      .populate(
        "campaignId",
        "title description script status campaignMode budgetMin budgetMax campaignType pricePerInfluencer maxInfluencers startDate endDate timelineStart timelineEnd acceptanceDeadline deliverables platforms socialMedia specialInstructions venueName venueAddress venueCity venueDistrict venueState venueGoogleMapUrl productValue productDescription productPaymentMode productPaymentAmount productShippingRequired productOptionQuestion productOptionChoices productTimeline shipByDate earliestPostDate inviteBenefits image images galleryImages promotionUrlType promotionUrl suggestedCaption hashtags resourceImages campaignNumber brandId",
      )
      .populate(
        "brandId",
        "brandName brandUsername brandLogo location categories website email phoneNumber isEmailVerified isMobileVerified",
      )
      .lean();

    const visible = (invites || []).filter((inv: any) => {
      const campaign = inv?.campaignId;
      if (!campaign) return false;
      if (this.isCampaignDeletedForRecipient(campaign)) return false;
      return this.isCampaignLiveForRecipient(campaign);
    });

    this.recordInviteViews(visible, photographerId, "photographer");

    const visibleWithSubmissions = await this.attachLatePostWindows(
      await this.attachLatestSubmissions(visible),
    );
    const ownSocial = await this.ownSocialMedia(
      this.photographerModel,
      photographerId,
    );

    // Who sent it: a brand, or an influencer asking for a shoot (their requests
    // are stored like brand campaigns, so the Brand lookup above finds nobody).
    const senders = new Map<string, { role: string; name: string }>();
    for (const inv of visibleWithSubmissions as any[]) {
      if (inv?.brandId?.brandName) continue;
      const ownerId = String(inv?.campaignId?.brandId || "");
      if (ownerId && !senders.has(ownerId)) {
        const sender = await this.resolveSenderProfile(ownerId).catch(() => null);
        if (sender) senders.set(ownerId, { role: sender.role, name: sender.name });
      }
    }

    const rows = visibleWithSubmissions.map((rawInv: any) => {
      const inv = {
        ...CampaignInvitesService.forParty(
          this.applyRecipientLocationVisibility(rawInv),
          "creator",
        ),
        tierChangedSinceInvite: tierChangesSinceInvite(ownSocial, rawInv),
      };
      if (inv.brandId) {
        const shouldShowContact = this.isInviteContactVisible(inv);
        if (!shouldShowContact) {
          const safeB = this.omitContactFields(inv.brandId);
          return { ...inv, brandId: safeB };
        }
        const safeBrand = {
          ...inv.brandId,
          // Once contact is unlocked, both sides should see the brand's saved contact details.
          email: inv.brandId?.email,
          phoneNumber: inv.brandId?.phoneNumber,
        };
        return { ...inv, brandId: safeBrand };
      }
      return inv;
    });
    return rows.map((inv: any) => {
      const brandName = inv?.brandId?.brandName;
      const sender = brandName
        ? { role: "brand", name: brandName }
        : senders.get(String(inv?.campaignId?.brandId || "")) || { role: "brand", name: "Brand" };
      return { ...inv, sender };
    });
  }

  /**
   * Used by brand to find a completed invite with a specific influencer,
   * so we know the brand is eligible to write a review.
   */
  async findCompletedByBrandAndInfluencer(
    brandId: string,
    influencerId: string,
  ) {
    const { Types } = await import("mongoose");
    const brandQueries: any[] = [{ brandId }];
    if (/^[a-fA-F0-9]{24}$/.test(brandId)) {
      brandQueries.push({ brandId: new Types.ObjectId(brandId) });
    }
    const influencerQueries: any[] = [{ influencerId }];
    if (/^[a-fA-F0-9]{24}$/.test(influencerId)) {
      influencerQueries.push({
        influencerId: new Types.ObjectId(influencerId),
      });
    }

    const invite = await this.inviteModel
      .findOne({
        $or: brandQueries,
        $and: [{ $or: influencerQueries }],
        // Finished work: "approved" (post approved, payout released) or "completed".
        status: { $in: ["completed", "approved"] },
      })
      .sort({ updatedAt: -1 })
      .lean();
    return invite ?? null;
  }

  async findOneWithCampaign(
    inviteId: string,
    viewer: { id: string; role: string },
  ) {
    const invite = (await this.inviteModel.findById(inviteId).lean()) as any;
    if (!invite) throw new NotFoundException("Invite not found");
    // Only the invited creator, the campaign owner or an admin. Anyone else gets the
    // same "not found" as a missing invite, so ids can't be probed.
    const role = viewer.role.toLowerCase();
    const isParty =
      !!viewer.id &&
      [String(invite.influencerId), String(invite.brandId)].includes(viewer.id);
    if (!isParty && role !== "admin" && role !== "subadmin") {
      throw new NotFoundException("Invite not found");
    }
    const txQuery: any = {
      $or: [{ inviteId: String(invite._id) }, { inviteId: invite._id }],
    };
    const tx: any = await this.campaignTransactionModel
      .findOne(txQuery)
      .select("payoutStatus paidOutAt payoutSettledAt payoutUtr")
      .sort({ updatedAt: -1, createdAt: -1 })
      .lean();
    const isAdminViewer = role === "admin" || role === "subadmin";
    const inviteForResponse = {
      ...(isAdminViewer
        ? invite
        : CampaignInvitesService.forParty(
            invite,
            String(invite.influencerId) === viewer.id ? "creator" : "host",
          )),
      payoutStatus: tx?.payoutStatus || null,
      paidOutAt:
        invite?.paidOutAt || tx?.paidOutAt || tx?.payoutSettledAt || null,
      payoutUtr: tx?.payoutUtr || null,
      status:
        String(tx?.payoutStatus || "").toLowerCase() === "paid"
          ? "approved"
          : invite.status,
    };
    const campaign: any = await this.campaignModel
      .findById(invite.campaignId)
      .select(
        // description … hashtags: the host's brief, listed by name in the pre-submit reminder.
        "title platforms socialMedia deliverables specialInstructions image images galleryImages postingDeadlineMode description script promotionUrl suggestedCaption hashtags fileShareAccessEmail campaignType",
      )
      .lean();
    const fileShareAccess = await this.fileShareAccessFor(invite, campaign);
    if (campaign) delete campaign.fileShareAccessEmail;
    return { invite: inviteForResponse, campaign, fileShareAccess };
  }

  /**
   * Brand-initiated contact unlock.
   * Policy: unlock can only happen after payment-confirmed workflow states.
   */
  async unlockContact(inviteId: string, brandId: string) {
    const invite: any = await this.inviteModel.findById(inviteId);
    if (!invite) throw new NotFoundException("Invite not found");

    // Authorize: caller must be the brand owner (ObjectId or brandUsername match)
    if (String(invite.brandId) !== brandId) {
      const brand = await this.brandModel
        .findById(brandId)
        .select("brandUsername")
        .lean();
      const brandUsername =
        brand && typeof brand === "object" && "brandUsername" in brand
          ? (brand as any).brandUsername
          : undefined;
      if (!brandUsername || String(invite.brandId) !== brandUsername) {
        throw new BadRequestException("Not your invite");
      }
    }

    // Already unlocked → idempotent return
    if (invite.unlocked) {
      return {
        success: true,
        alreadyUnlocked: true,
        unlockType: invite.unlockType,
        unlockedAt: invite.unlockedAt,
      };
    }

    // Fetch campaign to check type (gate differs by campaign type)
    const campaign: any = await this.campaignModel
      .findById(invite.campaignId)
      .select("campaignType status")
      .lean();
    this.assertCampaignLiveForRecipient(campaign, "unlock contact");
    const campaignType = String(campaign?.campaignType || "").toLowerCase();
    const isLocationCampaign =
      campaignType === "invite_location" || campaignType === "product";

    // For location/event campaigns unlock is allowed once accepted.
    // For paid collabs, payment confirmation is required first.
    const unlockableStatuses = isLocationCampaign
      ? new Set([
          "accepted",
          "payment_confirmed",
          "working",
          "submitted",
          "completed",
          "approved",
          "disputed",
        ])
      : new Set([
          "payment_confirmed",
          "working",
          "submitted",
          "completed",
          "approved",
          "disputed",
        ]);

    if (isLocationCampaign && awaitingPlatformFee(invite)) {
      throw new BadRequestException(
        "Confirm this campaign first — pay the TrendStarZ platform fee to unlock contact and shipping details.",
      );
    }
    if (!unlockableStatuses.has(invite.status)) {
      const msg = isLocationCampaign
        ? "Invite must be accepted before contact can be unlocked."
        : "Payment confirmation is required before contact can be unlocked.";
      throw new BadRequestException(msg);
    }

    // Unlock type label
    const unlockType = "paid_collab_payment" as const;

    invite.unlocked = true;
    invite.unlockedAt = new Date();
    invite.unlockType = unlockType;
    await invite.save();

    return {
      success: true,
      unlocked: true,
      unlockType,
      unlockedAt: invite.unlockedAt,
    };
  }

  // ── Fulfillment / brand-action helpers ─────────────────────────

  /** Internal: load an invite and assert that the caller owns it (brand/influencer/photographer). */
  private async assertBrandOwnsInvite(inviteId: string, ownerId: string) {
    const invite: any = await this.inviteModel.findById(inviteId);
    if (!invite) throw new NotFoundException("Invite not found");
    const inviteOwner = String(invite.brandId || "").trim();
    const possibleOwnerIds = await this.resolveOwnerIdentifiers(
      String(ownerId || "").trim(),
    );
    if (!possibleOwnerIds.includes(inviteOwner)) {
      throw new BadRequestException("Not your invite");
    }
    return invite;
  }

  /**
   * The creator's shipping address as stored on the invite: the address they
   * typed, their REGISTERED name and mobile (never the browser's), and their
   * answer to the campaign's product question (size etc.). Used at accept and
   * when they update it before shipping.
   */
  private async buildShippingAddress(
    campaign: any,
    recipientRole: "influencer" | "photographer",
    creatorId: string,
    input: any,
    errorPrefix: string,
  ) {
    const registered: any = await (recipientRole === "photographer"
      ? this.photographerModel.findById(creatorId).select("name phoneNumber").lean()
      : this.influencerModel.findById(creatorId).select("name phoneNumber").lean());
    const sa: any = {
      ...(input || {}),
      contactName: String(registered?.name || "").trim(),
      contactMobile: String(registered?.phoneNumber || "").trim(),
    };
    if (!sa.contactName || !sa.contactMobile) {
      throw new BadRequestException(
        "Add your name and mobile number in your profile before accepting this product campaign.",
      );
    }
    const missing: string[] = [];
    for (const [k, label] of [
      ["line1", "address line 1"],
      ["city", "city"],
      ["state", "state"],
      ["pincode", "pincode"],
    ] as const) {
      if (!String(sa[k] || "").trim()) missing.push(label);
    }
    const mobile = String(sa.contactMobile || "").replace(/\D/g, "");
    if (mobile && (mobile.length < 10 || mobile.length > 13)) missing.push("valid contact mobile");
    const pincode = String(sa.pincode || "").replace(/\D/g, "");
    if (pincode && (pincode.length < 4 || pincode.length > 10)) missing.push("valid pincode");
    const option = productOptionAnswer(
      campaign?.productOptionQuestion,
      campaign?.productOptionChoices,
      sa.optionAnswer,
    );
    if (option.error) missing.push(option.error);
    if (missing.length) {
      throw new BadRequestException(`${errorPrefix} Missing/invalid: ${missing.join(", ")}.`);
    }
    const clip = (v: unknown, max = 200) => String(v || "").trim().slice(0, max);
    return {
      contactName: sa.contactName,
      contactMobile: sa.contactMobile,
      line1: clip(sa.line1),
      line2: clip(sa.line2),
      city: clip(sa.city, 80),
      state: clip(sa.state, 80),
      pincode: clip(sa.pincode, 10),
      landmark: clip(sa.landmark),
      ...(option.question ? { optionQuestion: option.question, optionAnswer: option.answer } : {}),
      capturedAt: new Date(),
    };
  }

  /** Product-shipping is "sent" once the host recorded a shipped date or status. */
  private static isShipped(pf: any): boolean {
    return !!(pf?.shippedAt || pf?.deliveredAt || ["shipped", "delivered", "returned"].includes(String(pf?.status || "")));
  }

  /** Days the host waits for the creator to confirm receipt before marking it delivered. */
  static readonly HOST_MARK_DELIVERED_AFTER_DAYS = 5;

  /**
   * Barter delivered / location visited: the creator's post date becomes the due
   * day (settings.postAfterDeliveryDays, capped at maxCampaignDurationDays from
   * the campaign start), so the usual posting window and no-show rules apply.
   */
  private async timelineSettings() {
    const settings: any = await this.appSettingsModel
      .findOne({})
      .select("postAfterDeliveryDays maxCampaignDurationDays productAcceptanceDays productShipByDays productShippingDays")
      .lean();
    return productTimelineSettings(settings);
  }

  /**
   * Product delivered / location checked in (2026-11-11): the creator's chosen
   * post date stays when it is still ahead; otherwise they get up to
   * postAfterDeliveryDays from that day (never past start + 15, never earlier
   * than their own date) and the move is recorded as postDateAdjusted. Product
   * invites also get their delivery outcome (on time / late).
   */
  private async applyPostDateAfter(invite: any, campaign: any, eventAt: Date) {
    const s = await this.timelineSettings();
    const start = campaign?.startDate || campaign?.timelineStart;
    const chosen = invite.selectedPostDate ? new Date(invite.selectedPostDate) : null;
    const r = postDateOnDelivery(eventAt, chosen, start, s);
    const postDate = r.postDate;
    const adjusted = r.adjusted;
    invite.deliveryOutcome = adjusted && chosen ? "late" : "on_time";
    if (adjusted && chosen && postDate.getTime() !== chosen.getTime()) {
      invite.postDateAdjusted = { from: chosen, to: postDate, reason: "late_delivery", at: new Date() };
    }
    invite.selectedPostDate = postDate;
    invite.insightsUnlocksAt = new Date(postDate.getTime() + 24 * 60 * 60 * 1000);
    return postDate;
  }

  /**
   * A missed post is NOT the creator's fault when the host shipped after the
   * ship-by date, or the product arrived so late that fewer than 2 days were
   * left to post (2026-11-11).
   */
  static lateDeliveryExcusesCreator(invite: any): boolean {
    const pf = invite?.productFulfillment || {};
    if (!pf.deliveredAt) return false;
    if (pf.shippedLate) return true;
    if (invite?.postDateAdjusted?.reason !== "late_delivery") return false;
    return (
      postingDaysAfterDelivery(pf.deliveredAt, invite.selectedPostDate || pf.deliveredAt) <
      PRODUCT_TIMELINE_DEFAULTS.minFairPostingDays
    );
  }

  /**
   * Creator: the host still hasn't shipped 3 days after the ship-by date — leave
   * the campaign without penalty (monthly slot freed, recorded as "host didn't ship").
   */
  async leaveNotShipped(inviteId: string, creatorId: string) {
    const invite: any = await this.inviteModel.findById(inviteId);
    if (!invite) throw new NotFoundException("Invite not found");
    if (String(invite.influencerId) !== String(creatorId)) throw new BadRequestException("Not your invite");
    if (!["accepted", "payment_confirmed", "working"].includes(String(invite.status))) {
      throw new BadRequestException("This campaign isn't active.");
    }
    const campaign: any = await this.campaignModel
      .findById(invite.campaignId)
      .select("campaignType productShippingRequired productTimeline shipByDate title")
      .lean();
    if (!campaign?.productTimeline || !campaign?.shipByDate) {
      throw new BadRequestException("This campaign doesn't have a shipping deadline.");
    }
    const pf = invite.productFulfillment || {};
    if (pf.shippedAt || pf.deliveredAt) {
      throw new BadRequestException("The host has marked it shipped — if it hasn't arrived, use Report.");
    }
    const s = await this.timelineSettings();
    const releaseAt = releaseAvailableAt(campaign.shipByDate, s.releaseAfterShipByDays);
    if (Date.now() < releaseAt.getTime()) {
      throw new BadRequestException(
        `You can leave without penalty from ${releaseAt.toISOString().slice(0, 10)} if it still hasn't shipped.`,
      );
    }
    const role = this.normalizeRecipientRole(invite.recipientRole);
    const result: any = await this.expireUnsubmittedInvite(
      String(invite._id),
      "The creator left — the host didn't ship the product.",
      { withdrawnReason: "host_not_shipped", actor: { userId: creatorId, userRole: role } },
    );
    if (result?.skipped) throw new BadRequestException("This campaign changed — refresh and try again.");
    await this.inviteModel.updateOne({ _id: invite._id }, { $set: { deliveryOutcome: "host_not_shipped" } });
    this.notifyInviteParty(
      String(invite.brandId),
      "brand",
      "A creator left your product campaign",
      `The product for "${campaign.title || "your campaign"}" wasn't shipped in time, so the creator left without penalty.`,
      "/campaigns",
    );
    return { status: "withdrawn", deliveryOutcome: "host_not_shipped" };
  }

  /** Creator: the host marked it delivered but nothing arrived — opens a report (pauses the no-show). */
  async reportProductNotReceived(inviteId: string, creatorId: string, note: unknown) {
    const invite: any = await this.inviteModel.findById(inviteId);
    if (!invite) throw new NotFoundException("Invite not found");
    if (String(invite.influencerId) !== String(creatorId)) throw new BadRequestException("Not your invite");
    if (!["accepted", "payment_confirmed", "working"].includes(String(invite.status))) {
      throw new BadRequestException("This campaign isn't active.");
    }
    if (invite.productFulfillment?.deliveredConfirmedBy !== "host") {
      throw new BadRequestException("You can report this when the host has marked the product delivered.");
    }
    if (invite.reportedIssue?.reportedAt && !invite.reportedIssue?.resolvedAt) {
      throw new BadRequestException("There's already an open report on this campaign.");
    }
    const text = String(note ?? "").replace(/[<>]/g, " ").trim().slice(0, 300);
    const role = this.normalizeRecipientRole(invite.recipientRole);
    invite.reportedIssue = {
      reason: `[Product not received] ${text || "The creator says the product hasn't arrived."}`,
      reportedAt: new Date(),
      category: "product_not_received",
      reportedByRole: role,
    };
    invite.updatedAt = new Date();
    await invite.save();
    this.invalidateAttentionCache();
    this.notifyInviteParty(
      String(invite.brandId),
      "brand",
      "Creator says the product hasn't arrived",
      "TrendStarZ will check with you. Please keep your courier receipt / tracking ready.",
      "/campaigns",
    );
    return { reportedIssue: invite.reportedIssue };
  }

  /**
   * Admin: settle a "product not received" report. received → the report closes
   * and the creator gets a fresh posting window from today; not_received → the
   * invite closes with no penalty (recorded "not received").
   */
  async adminResolveProductReceipt(inviteId: string, adminId: string, decision: unknown, note?: unknown) {
    if (decision !== "received" && decision !== "not_received") {
      throw new BadRequestException("decision must be received or not_received");
    }
    const invite: any = await this.inviteModel.findById(inviteId);
    if (!invite) throw new NotFoundException("Invite not found");
    if (invite.reportedIssue?.category !== "product_not_received" || invite.reportedIssue?.resolvedAt) {
      throw new BadRequestException("There's no open \"product not received\" report on this invite.");
    }
    const text = String(note ?? "").trim().slice(0, 300);
    const role = this.normalizeRecipientRole(invite.recipientRole);
    invite.reportedIssue.resolvedAt = new Date();
    invite.reportedIssue.reason = `${invite.reportedIssue.reason}\n[admin ${new Date().toISOString()}]: ${decision === "received" ? "Marked received" : "Upheld — not received"}${text ? ` — ${text}` : ""}`;
    if (decision === "received") {
      const campaign: any = await this.campaignModel.findById(invite.campaignId).select("campaignType startDate timelineStart").lean();
      const s = await this.timelineSettings();
      const fresh = postDateAfterDelivery(new Date(), campaign?.startDate || campaign?.timelineStart, s.postAfterDays, s.capDays);
      const current = invite.selectedPostDate ? new Date(invite.selectedPostDate) : null;
      const postDate = current && current.getTime() > fresh.getTime() ? current : fresh;
      if (!current || postDate.getTime() !== current.getTime()) {
        invite.postDateAdjusted = { from: current, to: postDate, reason: "receipt_confirmed_by_admin", at: new Date() };
      }
      invite.selectedPostDate = postDate;
      invite.insightsUnlocksAt = new Date(postDate.getTime() + 24 * 60 * 60 * 1000);
      invite.updatedAt = new Date();
      await invite.save();
      this.invalidateAttentionCache();
      this.notifyInviteParty(
        String(invite.influencerId),
        role,
        "Product delivery confirmed",
        `TrendStarZ checked the delivery. Your post is due by ${postDate.toISOString().slice(0, 10)}.`,
        `/${role}-dashboard?invite=${invite._id}`,
      );
      return { decision, selectedPostDate: postDate };
    }
    invite.deliveryOutcome = "not_received";
    invite.updatedAt = new Date();
    await invite.save();
    await this.expireUnsubmittedInvite(String(invite._id), "Closed — the product wasn't received.", {
      withdrawnReason: "product_not_received",
      actor: { userId: adminId, userRole: "admin" },
    });
    this.invalidateAttentionCache();
    this.notifyInviteParty(
      String(invite.influencerId),
      role,
      "Campaign closed — product not received",
      "No penalty for you, and your monthly slot is free again.",
      `/${role}-dashboard?invite=${invite._id}`,
    );
    return { decision, status: "withdrawn" };
  }

  private notifyInviteParty(
    userId: string,
    userRole: "brand" | "influencer" | "photographer",
    title: string,
    body: string,
    url: string,
  ) {
    this.notificationsService
      ?.createForUser({ userId: String(userId), userRole, title, body, url })
      .catch(() => undefined);
  }

  /** Host: ask the creator to fix their shipping address (before shipping). */
  async requestAddressUpdate(inviteId: string, brandId: string, reason: unknown) {
    const invite = await this.assertBrandOwnsInvite(inviteId, brandId);
    if (!invite.shippingAddress) throw new BadRequestException("This creator hasn't added an address.");
    if (CampaignInvitesService.isShipped(invite.productFulfillment)) {
      throw new BadRequestException("Already shipped — contact the creator directly.");
    }
    const text = String(reason ?? "").replace(/[<>]/g, " ").trim().slice(0, 200);
    if (!text) throw new BadRequestException("Say what's missing or wrong in the address.");
    invite.addressUpdateRequest = { reason: text, requestedAt: new Date() };
    invite.updatedAt = new Date();
    await invite.save();
    const role = this.normalizeRecipientRole(invite.recipientRole);
    this.notifyInviteParty(
      String(invite.influencerId),
      role,
      "Please update your shipping address",
      `The host needs a correction before shipping: ${text}`,
      `/${role}-dashboard?invite=${invite._id}`,
    );
    return { addressUpdateRequest: invite.addressUpdateRequest };
  }

  /** Creator: change their shipping address / product answer until it's shipped. */
  async updateShippingAddress(inviteId: string, creatorId: string, address: any) {
    const invite: any = await this.inviteModel.findById(inviteId);
    if (!invite) throw new NotFoundException("Invite not found");
    if (String(invite.influencerId) !== String(creatorId)) throw new BadRequestException("Not your invite");
    if (!["accepted", "payment_confirmed", "working"].includes(String(invite.status))) {
      throw new BadRequestException("The address can be changed only on an active campaign.");
    }
    if (CampaignInvitesService.isShipped(invite.productFulfillment)) {
      throw new BadRequestException("The product has already been shipped — message the host if something is wrong.");
    }
    const campaign: any = await this.campaignModel
      .findById(invite.campaignId)
      .select("campaignType productShippingRequired productOptionQuestion productOptionChoices")
      .lean();
    if (campaign?.campaignType !== "product" || campaign?.productShippingRequired !== true) {
      throw new BadRequestException("This campaign doesn't ship a product.");
    }
    const role = this.normalizeRecipientRole(invite.recipientRole);
    const next: any = await this.buildShippingAddress(campaign, role, creatorId, address, "Please complete your address.");
    // Keep the question as it was asked at accept (campaigns lock it on approval).
    next.capturedAt = invite.shippingAddress?.capturedAt || next.capturedAt;
    next.updatedAt = new Date();
    const hadRequest = !!invite.addressUpdateRequest?.requestedAt;
    invite.shippingAddress = next;
    invite.addressUpdateRequest = undefined;
    invite.updatedAt = new Date();
    await invite.save();
    this.notifyInviteParty(
      String(invite.brandId),
      "brand",
      hadRequest ? "Shipping address updated" : "Creator changed their shipping address",
      "Check the new address before shipping.",
      "/campaigns",
    );
    return { shippingAddress: invite.shippingAddress };
  }

  /** Creator: "I received the product" — starts their posting window. */
  async confirmProductReceived(inviteId: string, creatorId: string, body: { receivedAt?: unknown; note?: unknown }) {
    const invite: any = await this.inviteModel.findById(inviteId);
    if (!invite) throw new NotFoundException("Invite not found");
    if (String(invite.influencerId) !== String(creatorId)) throw new BadRequestException("Not your invite");
    if (!["accepted", "payment_confirmed", "working"].includes(String(invite.status))) {
      throw new BadRequestException("This campaign isn't active.");
    }
    const campaign: any = await this.campaignModel.findById(invite.campaignId).select("campaignType startDate timelineStart").lean();
    if (campaign?.campaignType !== "product") throw new BadRequestException("This isn't a product campaign.");
    const hadShippingEntry = !!invite.productFulfillment?.shippedAt;
    const pf: any = invite.productFulfillment?.toObject?.() ?? { ...(invite.productFulfillment || {}) };
    if (pf.deliveredAt) throw new BadRequestException("Already marked as received.");
    // The host may have shipped without recording it — the creator can still confirm.
    const receivedAt = this.pastOrTodayDate(body?.receivedAt ?? new Date(), "Received date");
    if (pf.shippedAt && receivedAt.getTime() < new Date(pf.shippedAt).setUTCHours(0, 0, 0, 0)) {
      throw new BadRequestException("The received date can't be before the shipped date.");
    }
    pf.deliveredAt = receivedAt;
    pf.status = "delivered";
    pf.deliveredConfirmedBy = "creator";
    pf.receivedNote = String(body?.note ?? "").replace(/[<>]/g, " ").trim().slice(0, 300);
    invite.productFulfillment = pf;
    const postDate = await this.applyPostDateAfter(invite, campaign, receivedAt);
    invite.updatedAt = new Date();
    await invite.save();
    this.notifyInviteParty(
      String(invite.brandId),
      "brand",
      "Product received by the creator",
      `They confirmed receipt${pf.receivedNote ? `: "${pf.receivedNote}"` : ""}. Their post is due by ${postDate.toISOString().slice(0, 10)}.${hadShippingEntry ? "" : " Please add the courier and tracking ID for your records."}`,
      "/campaigns",
    );
    return { productFulfillment: pf, selectedPostDate: postDate };
  }

  /**
   * campaign_product_shipped to the creator (automatic; off until the template is
   * listed in WHATSAPP_TEMPLATES). Same text as the admin's manual "Shipped" button.
   */
  private async sendProductShippedWhatsApp(invite: any, campaign: any, pf: any): Promise<void> {
    try {
      const role = this.normalizeRecipientRole(invite.recipientRole);
      const model = role === "photographer" ? this.photographerModel : this.influencerModel;
      const creator: any = await model.findById(invite.influencerId).select("name username phoneNumber isMobileVerified").lean();
      if (!creator?.phoneNumber) return;
      const result = await this.whatsAppService.sendToUser(String(invite.influencerId), creator.phoneNumber, creator.isMobileVerified, {
        name: "campaign_product_shipped",
        bodyParams: productShippedParams({
          creatorName: creator.name || creator.username || "there",
          campaignTitle: campaign?.title || "your campaign",
          courier: pf.courier,
          trackingId: pf.trackingId,
          trackingUrl: pf.trackingUrl,
          inviteUrl: creatorInviteLink(role, invite._id),
        }),
      });
      if (result?.sent) await recordInviteWhatsApp(this.inviteModel, invite._id, "productShipped", "auto");
    } catch {
      // non-critical
    }
  }

  /** A date that is today or earlier (a plain date reads as 00:00 UTC = 05:30 IST). */
  private pastOrTodayDate(value: unknown, label: string): Date {
    const d = new Date(value as any);
    if (Number.isNaN(d.getTime())) throw new BadRequestException(`${label} isn't a valid date.`);
    if (d.getTime() > Date.now() + 6 * 60 * 60 * 1000) throw new BadRequestException(`${label} can't be in the future.`);
    return d;
  }

  /**
   * Brand updates product-shipping fulfillment for a `product` campaign invite.
   * 2026-11-10: the host records shipping (courier, tracking, shipped date);
   * delivery is confirmed by the creator — the host may mark it delivered only
   * HOST_MARK_DELIVERED_AFTER_DAYS after shipping if the creator hasn't.
   */
  async updateProductFulfillment(
    inviteId: string,
    brandId: string,
    body: {
      courier?: string;
      trackingId?: string;
      trackingUrl?: string;
      shippedAt?: string | Date;
      deliveredAt?: string | Date;
      status?: "pending" | "shipped" | "delivered" | "returned";
      note?: string;
    },
  ) {
    const invite = await this.assertBrandOwnsInvite(inviteId, brandId);
    const campaign: any = await this.campaignModel.findById(invite.campaignId);
    if (!campaign || campaign.campaignType !== "product") {
      throw new BadRequestException(
        "Product fulfillment is only valid for `product` campaigns.",
      );
    }
    // Shipping belongs to an accepted collaboration that isn't finished: marking a
    // pending/declined/closed invite as shipped would block withdrawing it and start
    // a posting window that doesn't exist.
    if (!["accepted", "payment_confirmed", "working"].includes(String(invite.status))) {
      throw new BadRequestException(
        "Shipping can be updated only for an accepted campaign that hasn't been submitted yet.",
      );
    }
    const pf = invite.productFulfillment || {};
    const now = Date.now();
    const realDate = (value: unknown, label: string): Date => {
      const d = new Date(value as any);
      if (Number.isNaN(d.getTime())) {
        throw new BadRequestException(`${label} isn't a valid date.`);
      }
      // The form sends a plain date (read as 00:00 UTC = 05:30 IST): "today" picked in
      // India before 05:30 is still fine. Anything later is a future date.
      if (d.getTime() > now + 6 * 60 * 60 * 1000) {
        throw new BadRequestException(`${label} can't be in the future.`);
      }
      return d;
    };
    const clip = (v: unknown, max: number) => String(v ?? "").trim().slice(0, max);
    if (pf.deliveredAt) {
      throw new BadRequestException("This product is already delivered.");
    }
    const wantsDelivered = body.status === "delivered" || body.deliveredAt !== undefined;
    if (wantsDelivered) {
      // Fallback: the creator hasn't confirmed receipt in time.
      if (!pf.shippedAt) throw new BadRequestException("Mark it shipped first.");
      const waitMs = CampaignInvitesService.HOST_MARK_DELIVERED_AFTER_DAYS * 24 * 60 * 60 * 1000;
      if (Date.now() < new Date(pf.shippedAt).getTime() + waitMs) {
        throw new BadRequestException(
          `The creator confirms delivery. If they haven't within ${CampaignInvitesService.HOST_MARK_DELIVERED_AFTER_DAYS} days of shipping, you can mark it delivered.`,
        );
      }
      const deliveredAt = body.deliveredAt !== undefined ? realDate(body.deliveredAt, "Delivered date") : new Date();
      if (deliveredAt < new Date(new Date(pf.shippedAt).setUTCHours(0, 0, 0, 0))) {
        throw new BadRequestException("The delivered date can't be before the shipped date.");
      }
      pf.deliveredAt = deliveredAt;
      pf.status = "delivered";
      pf.deliveredConfirmedBy = "host";
      invite.productFulfillment = pf;
      const postDate = await this.applyPostDateAfter(invite, campaign, deliveredAt);
      invite.updatedAt = new Date();
      await invite.save();
      const role = this.normalizeRecipientRole(invite.recipientRole);
      this.notifyInviteParty(
        String(invite.influencerId),
        role,
        "The host marked your product as delivered",
        `Your post is due by ${postDate.toISOString().slice(0, 10)}. If you didn't receive it, use Report on the campaign.`,
        `/${role}-dashboard?invite=${invite._id}`,
      );
      return { success: true, productFulfillment: pf, selectedPostDate: postDate };
    }
    const wasShipped = !!pf.shippedAt;
    if (body.courier !== undefined) pf.courier = clip(body.courier, 80);
    if (body.trackingId !== undefined) pf.trackingId = clip(body.trackingId, 80);
    if (body.trackingUrl !== undefined) pf.trackingUrl = clip(body.trackingUrl, 500);
    if (body.shippedAt !== undefined && body.shippedAt !== null && body.shippedAt !== "") {
      pf.shippedAt = realDate(body.shippedAt, "Shipped date");
    }
    if (body.note !== undefined) pf.note = clip(body.note, 300);
    if (pf.shippedAt || body.status === "shipped") {
      if (!pf.courier || !pf.trackingId) {
        throw new BadRequestException("Enter the courier and tracking ID to mark it shipped.");
      }
      if (!pf.shippedAt) pf.shippedAt = new Date();
      pf.status = "shipped";
      // Shipped after the campaign's ship-by date: a missed post isn't the creator's fault.
      pf.shippedLate =
        campaign.productTimeline === true && !!campaign.shipByDate &&
        istDay(pf.shippedAt) > istDay(campaign.shipByDate);
    }
    invite.productFulfillment = pf;
    invite.updatedAt = new Date();
    if (pf.status === "shipped") invite.addressUpdateRequest = undefined;
    await invite.save();
    if (!wasShipped && pf.shippedAt) {
      void this.sendProductShippedWhatsApp(invite, campaign, pf);
      const role = this.normalizeRecipientRole(invite.recipientRole);
      this.notifyInviteParty(
        String(invite.influencerId),
        role,
        "Your product has been shipped",
        `${pf.courier} · tracking ${pf.trackingId}. Tap "I received the product" when it arrives — you then have a few days to post.`,
        `/${role}-dashboard?invite=${invite._id}`,
      );
    }
    return { success: true, productFulfillment: pf };
  }

  /**
   * Brand marks an `invite_location` campaign visit as checked-in / no-show / cancelled,
   * or schedules a future visit.
   */
  async updateLocationCheckIn(
    inviteId: string,
    brandId: string,
    body: {
      status?: "pending" | "checked_in" | "no_show" | "cancelled";
      scheduledAt?: string | Date;
      checkedInAt?: string | Date;
      note?: string;
    },
  ) {
    const invite = await this.assertBrandOwnsInvite(inviteId, brandId);
    const campaign: any = await this.campaignModel.findById(invite.campaignId);
    if (!campaign || campaign.campaignType !== "invite_location") {
      throw new BadRequestException(
        "Check-in is only valid for `invite_location` campaigns.",
      );
    }
    // No-show: only once the visit date has passed; closes the invite as the creator's no-show.
    if (body.status === "no_show") {
      if (!["accepted", "payment_confirmed", "working"].includes(invite.status)) {
        throw new BadRequestException(
          "Only an accepted visit that hasn't been submitted can be marked a no-show.",
        );
      }
      const visitAt = invite.locationVisit?.scheduledAt || invite.selectedPostDate;
      if (!visitAt || new Date(visitAt).getTime() > Date.now()) {
        throw new BadRequestException(
          "You can mark a no-show only after the visit date has passed.",
        );
      }
      invite.locationVisit = {
        ...(invite.locationVisit?.toObject?.() ?? invite.locationVisit ?? {}),
        status: "no_show",
        ...(body.note !== undefined ? { note: body.note } : {}),
      };
      await invite.save();
      await this.expireUnsubmittedInvite(
        String(invite._id),
        "The host marked the location visit as a no-show.",
        {
          withdrawnReason: "location_no_show",
          actor: { userId: brandId, userRole: "brand" },
        },
      );
      return { success: true, locationVisit: invite.locationVisit, closed: true };
    }
    // Cancelled by the host: the creator is released with no penalty.
    if (body.status === "cancelled") {
      await this.withdrawInvite(
        String(invite._id),
        brandId,
        body.note || "The host cancelled the location visit.",
      );
      return { success: true, locationVisit: { status: "cancelled" }, closed: true };
    }

    if (!["accepted", "payment_confirmed", "working"].includes(String(invite.status))) {
      throw new BadRequestException(
        "The visit can be updated only for an accepted campaign that hasn't been submitted yet.",
      );
    }
    const lv = invite.locationVisit || {};
    const wasCheckedIn = !!lv.checkedInAt || lv.status === "checked_in";
    if (body.scheduledAt !== undefined) {
      const at = new Date(body.scheduledAt as any);
      if (Number.isNaN(at.getTime())) {
        throw new BadRequestException("The visit date isn't a valid date.");
      }
      lv.scheduledAt = at;
    }
    if (body.note !== undefined) lv.note = body.note;
    if (body.status) {
      lv.status = body.status;
      if (body.status === "checked_in" && !lv.checkedInAt) {
        lv.checkedInAt = body.checkedInAt
          ? new Date(body.checkedInAt)
          : new Date();
      }
    } else if (body.checkedInAt) {
      lv.checkedInAt = new Date(body.checkedInAt);
      lv.status = "checked_in";
    }
    // Location visits (2026-11-11): the visit is the whole job. Checking the creator
    // in completes the campaign — no post, no posting deadline. Posting about the
    // visit is the creator's own choice; TrendStarZ doesn't track it.
    const completing = !wasCheckedIn && !!lv.checkedInAt;
    if (completing) {
      if (awaitingPlatformFee(invite)) {
        throw new BadRequestException("Confirm the creator (platform fee) before checking them in.");
      }
      if (!lv.scheduledAt && invite.selectedPostDate) lv.scheduledAt = invite.selectedPostDate;
      lv.status = "checked_in";
      invite.status = "completed";
      invite.completedAt = new Date();
    }
    invite.locationVisit = lv;
    invite.updatedAt = new Date();
    await invite.save();
    if (completing) {
      void sendCampaignCompletedHostWhatsApp(this.campaignWhatsAppDeps(), invite._id);
      this.invalidateAttentionCache();
      const role = this.normalizeRecipientRole(invite.recipientRole);
      this.notifyInviteParty(
        String(invite.influencerId),
        role,
        "Visit confirmed — campaign complete",
        "Thanks for visiting! The host checked you in, so this campaign is complete.",
        `/${role}-dashboard?invite=${invite._id}`,
      );
    }
    return { success: true, locationVisit: lv, ...(completing ? { status: "completed" } : {}) };
  }

  /** Brand sets/updates the deliverable due-date for an invite. */
  async setInviteDueDate(
    inviteId: string,
    brandId: string,
    dueDate: string | Date | null,
  ) {
    const invite = await this.assertBrandOwnsInvite(inviteId, brandId);
    invite.dueDate = dueDate ? new Date(dueDate) : null;
    invite.updatedAt = new Date();
    await invite.save();
    return { success: true, dueDate: invite.dueDate };
  }

  /** Brand records that they've nudged the influencer; sends an email reminder. */
  async remindInvite(inviteId: string, brandId: string) {
    const invite = await this.assertBrandOwnsInvite(inviteId, brandId);
    // Throttle: max 1 reminder per 24h.
    const THROTTLE_MS = 24 * 60 * 60 * 1000;
    if (invite.remindedAt) {
      const diff = Date.now() - new Date(invite.remindedAt).getTime();
      if (diff < THROTTLE_MS) {
        const nextAt = new Date(
          new Date(invite.remindedAt).getTime() + THROTTLE_MS,
        );
        console.warn(
          `[remindInvite] throttled brand=${brandId} invite=${inviteId} nextAt=${nextAt.toISOString()}`,
        );
        throw new BadRequestException({
          message: "You already sent a reminder in the last 24 hours.",
          code: "REMIND_THROTTLED",
          nextReminderAvailableAt: nextAt.toISOString(),
          remindersSent: invite.remindersSent || 0,
        });
      }
    }
    invite.remindedAt = new Date();
    invite.remindersSent = (invite.remindersSent || 0) + 1;
    invite.updatedAt = new Date();
    await invite.save();

    // Best-effort email nudge to the influencer.
    try {
      const influencer: any = await this.influencerModel
        .findById(invite.influencerId)
        .select("email name")
        .lean();
      const campaign: any = await this.campaignModel
        .findById(invite.campaignId)
        .select("title")
        .lean();
      const brand: any = await this.brandModel
        .findById(brandId)
        .select("brandName")
        .lean();
      if (influencer?.email) {
        const campaignTitle = campaign?.title || "a campaign";
        const brandName = brand?.brandName || "A brand";
        const inviteUrl =
          (process.env.FRONTEND_URL || "https://trendstarz.in").replace(
            /\/$/,
            "",
          ) + `/influencer-dashboard?invite=${invite._id}`; // opens this invite (/invites didn't exist)
        const reminderTpl = inviteReminderTemplate({
          recipientName: influencer.name || "",
          brandName,
          campaignTitle,
          dueDate: invite.dueDate ?? null,
          inviteUrl,
        });
        await sendAppEmail({ to: influencer.email, ...reminderTpl });
      }
    } catch (e) {
      console.error("Failed to send reminder email:", e);
    }

    return {
      success: true,
      remindedAt: invite.remindedAt,
      remindersSent: invite.remindersSent,
      nextReminderAvailableAt: new Date(
        new Date(invite.remindedAt).getTime() + 24 * 60 * 60 * 1000,
      ).toISOString(),
    };
  }

  /**
   * Automated "your post is due soon" nudge to the CREATOR (not the brand) —
   * separate from remindInvite() above, which is a manual brand-initiated
   * "please respond" nudge. Fires once per milestone per invite, guarded by
   * postingReminder48hSentAt/24hSentAt so a missed/delayed cron run can't
   * cause a duplicate send (2h tolerance band on each side of the milestone).
   */
  @Cron(CronExpression.EVERY_HOUR)
  @SingleInstance()
  async sendPostingRemindersCron() {
    await this.sendPostingReminders();
  }

  async sendPostingReminders(): Promise<{ sent: number }> {
    const HOUR_MS = 60 * 60 * 1000;
    const now = Date.now();
    const milestones: Array<{
      field: "postingReminder48hSentAt" | "postingReminder24hSentAt";
      timeframeLabel: string;
      windowStart: Date;
      windowEnd: Date;
    }> = [
      {
        field: "postingReminder48hSentAt",
        timeframeLabel: "48 hours",
        windowStart: new Date(now + 47 * HOUR_MS),
        windowEnd: new Date(now + 49 * HOUR_MS),
      },
      {
        field: "postingReminder24hSentAt",
        timeframeLabel: "24 hours",
        windowStart: new Date(now + 23 * HOUR_MS),
        windowEnd: new Date(now + 25 * HOUR_MS),
      },
    ];

    let sent = 0;
    const frontendBase = (
      process.env.FRONTEND_URL || "https://trendstarz.in"
    ).replace(/\/$/, "");

    for (const milestone of milestones) {
      const dueInvites = await this.inviteModel
        .find({
          status: { $in: AWAITING_POST_STATUSES },
          selectedPostDate: {
            $gte: milestone.windowStart,
            $lt: milestone.windowEnd,
          },
          [milestone.field]: { $exists: false },
        })
        .lean();

      for (const invite of dueInvites) {
        try {
          const recipientRole = this.normalizeRecipientRole(
            (invite as any).recipientRole,
          );
          const recipient: any = await this.loadRecipientProfile(
            recipientRole,
            String((invite as any).influencerId),
          );
          if (!recipient?._id) continue;

          const campaign: any = await this.campaignModel
            .findById((invite as any).campaignId)
            .select("title campaignType")
            .lean();
          // Location visits: the visit is the job — no posting reminders (2026-11-11).
          if (campaign?.campaignType === "invite_location") continue;
          const campaignTitle = campaign?.title || "your campaign";
          const dashboardPath =
            recipientRole === "photographer"
              ? "/photographer-dashboard"
              : "/campaigns";
          const postDateLabel = formatCampaignDateLabel(
            (invite as any).selectedPostDate,
          );
          const body = `Your post for "${campaignTitle}" is due in ${milestone.timeframeLabel} (on ${postDateLabel}).`;

          await this.notificationsService
            .createForUser({
              userId: String(recipient._id),
              userRole: recipientRole,
              title: "Posting reminder",
              body,
              url: dashboardPath,
            })
            .catch(() => {});

          await this.pushService
            .sendToUser(
              String(recipient._id),
              { title: "Posting reminder", body, url: dashboardPath },
              "campaign",
            )
            .catch(() => {});

          if (ENABLE_CAMPAIGN_WHATSAPP) {
            const waResult: any = await this.whatsAppService
              .sendToUser(
                String(recipient._id),
                recipient.phoneNumber,
                recipient.isMobileVerified,
                {
                  name: "campaign_posting_reminder",
                  bodyParams: postingReminderTemplateParams({
                    recipientName: recipient.name || "Creator",
                    campaignTitle,
                    timeframeLabel: milestone.timeframeLabel,
                    postDateLabel,
                    campaignUrl: `${frontendBase}${dashboardPath}`,
                  }),
                },
              )
              .catch(() => null);
            if (waResult?.sent) {
              await recordInviteWhatsApp(this.inviteModel, (invite as any)._id, "postingReminder", "auto");
            }
          }

          await this.inviteModel.updateOne(
            { _id: (invite as any)._id },
            { $set: { [milestone.field]: new Date() } },
          );
          sent++;
        } catch (e) {
          console.error("Failed to send posting reminder:", e);
        }
      }
    }

    return { sent };
  }

  /** Brand withdraws a pending/accepted invite before execution starts.
   * Once the influencer is working (payment_confirmed / working / submitted / completed)
   * the invite is locked and cannot be withdrawn.
   */
  /**
   * The creator changes their answer to the campaign's product question (size
   * etc.). Allowed until the host marks the product shipped — checked in the
   * same write, so it can't slip in after shipping.
   */
  async updateProductOption(inviteId: string, creatorId: string, answer: unknown) {
    if (!Types.ObjectId.isValid(String(inviteId))) throw new BadRequestException("Invalid invite id");
    const invite: any = await this.inviteModel
      .findById(inviteId)
      .select("influencerId campaignId shippingAddress productFulfillment")
      .lean();
    if (!invite) throw new NotFoundException("Invite not found");
    if (String(invite.influencerId) !== String(creatorId)) {
      throw new BadRequestException("Not your invite");
    }
    const question = invite.shippingAddress?.optionQuestion;
    if (!question) throw new BadRequestException("This campaign doesn't ask for a size or option.");
    const campaign: any = await this.campaignModel
      .findById(invite.campaignId)
      .select("productOptionChoices")
      .lean();
    const option = productOptionAnswer(question, campaign?.productOptionChoices, answer);
    if (option.error) throw new BadRequestException(`Enter: ${option.error}`);
    const res = await this.inviteModel.updateOne(
      {
        _id: invite._id,
        influencerId: invite.influencerId,
        "shippingAddress.optionQuestion": question,
        "productFulfillment.shippedAt": null,
        "productFulfillment.deliveredAt": null,
        "productFulfillment.status": { $nin: ["shipped", "delivered", "returned"] },
      },
      { $set: { "shippingAddress.optionAnswer": option.answer, updatedAt: new Date() } },
    );
    if (!res.matchedCount) {
      throw new BadRequestException(
        "The product has already been shipped — message the host if something is wrong.",
      );
    }
    return { optionQuestion: question, optionAnswer: option.answer };
  }

  /** Barter that ships a product, not yet marked delivered — the creator can't post yet. */
  private awaitingProductDelivery(campaign: any, invite: any): boolean {
    return (
      String(campaign?.campaignType || "") === "product" &&
      campaign?.productShippingRequired === true &&
      !invite?.productFulfillment?.deliveredAt
    );
  }

  /** The creator already acted on a barter/location invite (product sent, or they visited). */
  private creatorAlreadyActed(invite: any): string | null {
    const pf = invite?.productFulfillment || {};
    if (
      pf.shippedAt ||
      pf.deliveredAt ||
      String(pf.trackingId || "").trim() ||
      ["shipped", "delivered"].includes(String(pf.status || ""))
    ) {
      return "The product has already been sent to this creator.";
    }
    if (String(invite?.locationVisit?.status || "") === "checked_in") {
      return "This creator has already visited the location.";
    }
    return null;
  }

  async withdrawInvite(inviteId: string, brandId: string, reason?: string) {
    const invite = await this.assertBrandOwnsInvite(inviteId, brandId);
    const acted = this.creatorAlreadyActed(invite);
    if (acted) {
      throw new BadRequestException(
        `${acted} It can no longer be withdrawn — use Report so TrendStarZ can review it.`,
      );
    }
    const lockedStatuses = new Set([
      "payment_confirmed",
      "working",
      "submitted",
      "completed",
      "approved",
      "disputed",
    ]);
    if (lockedStatuses.has(invite.status)) {
      throw new BadRequestException(
        "This invite cannot be withdrawn because the creator has already started working. Use Report to flag an issue.",
      );
    }
    if (
      invite.status !== "pending" &&
      invite.status !== "accepted" &&
      invite.status !== "invited"
    ) {
      throw new BadRequestException(
        "Only pending or accepted invites can be withdrawn.",
      );
    }
    const previousStatus = invite.status;
    invite.status = "withdrawn";
    invite.withdrawnAt = new Date();
    if (reason) invite.withdrawnReason = reason;
    invite.updatedAt = new Date();
    await invite.save();
    await this.recordInviteWithdrawn(
      invite,
      "owner",
      { userId: brandId, userRole: await this.ownerRoleFor(brandId) },
      previousStatus,
      invite.withdrawnAt,
    );
    return { success: true, status: invite.status };
  }

  /** Brand reports an issue (no-show / non-delivery / dispute). Flags invite for review. */
  async reportInviteIssue(inviteId: string, brandId: string, reason: string) {
    if (!reason || !reason.trim()) {
      throw new BadRequestException("A reason is required when reporting.");
    }
    const invite = await this.assertBrandOwnsInvite(inviteId, brandId);
    invite.reportedIssue = {
      reason: reason.trim(),
      reportedAt: new Date(),
    };
    // A report is a flag, not a status transition — the invite keeps showing its real
    // lifecycle stage (e.g. "Working") to host/admin/influencer; the report is surfaced
    // as a note on top of that status instead. Resolution happens via the existing admin
    // Disputes page (which now keys off reportedIssue regardless of invite.status), or
    // automatically once the influencer submits / the host approves.
    invite.updatedAt = new Date();
    await invite.save();
    this.invalidateAttentionCache();

    this.pushService
      .sendToUser(
        String(invite.influencerId),
        {
          title: "Host Reported an Issue",
          body: "A brand flagged an issue on your campaign.",
          url: "/influencer-dashboard",
        },
        "campaign",
      )
      .catch(() => {
        /* non-critical */
      });
    this.notificationsService
      .createForUser({
        userId: String(invite.influencerId),
        userRole: "influencer",
        title: "Host Reported an Issue",
        body: "A brand flagged an issue on your campaign.",
        url: "/influencer-dashboard",
      })
      .catch(() => {
        /* non-critical */
      });

    return { success: true, status: invite.status };
  }

  /**
   * save() that only lands if the invite is still in `readState` (the status
   * fields it was read with) — so two answers to the same invite/counter, sent
   * at once, can't both win. The loser gets a clear 400 instead of overwriting.
   */
  private async saveIfUnchanged(invite: any, readState: Record<string, unknown>) {
    // Mongoose fills schema defaults on load, so a field missing in the database
    // reads back as its default ("pending" / "none"): match missing as well.
    const where: Record<string, unknown> = {};
    for (const [path, value] of Object.entries(readState)) {
      where[path] =
        value == null || value === "none" || value === "pending"
          ? { $in: [null, value ?? null] }
          : value;
    }
    invite.$where = where;
    try {
      return await invite.save();
    } catch (err: any) {
      if (err?.name === "DocumentNotFoundError") {
        throw new BadRequestException(
          "This invite was answered meanwhile. Reload and try again.",
        );
      }
      throw err;
    }
  }

  /**
   * Accepting counts the campaign's accepted places, then saves. Accepts for the
   * same campaign run one at a time, so two creators accepting the last place
   * together can't both get it.
   */
  async respond(
    inviteId: string,
    influencerId: string,
    status: "accepted" | "declined" | "counter_sent",
    ...rest: any[]
  ): Promise<any> {
    const run = () =>
      (this.respondUnlocked as (...a: any[]) => Promise<any>).call(
        this,
        inviteId,
        influencerId,
        status,
        ...rest,
      );
    if (status !== "accepted") return run();
    const campaignId = await this.inviteCampaignIdFor(inviteId);
    return campaignId
      ? withRequestLocks([campaignInvitesLockKey(campaignId)], run)
      : run();
  }

  private async inviteCampaignIdFor(inviteId: string): Promise<string> {
    if (!Types.ObjectId.isValid(String(inviteId))) return "";
    const row: any = await this.inviteModel
      .findById(inviteId, { campaignId: 1 })
      .lean();
    return row?.campaignId ? String(row.campaignId) : "";
  }

  private async respondUnlocked(
    inviteId: string,
    influencerId: string,
    status: "accepted" | "declined" | "counter_sent",
    selectedPostDate?: string,
    selectedPlatform?: string,
    selectedContentType?: string,
    counterAmount?: number,
    counterMessage?: string,
    payout?: {
      upiId?: string;
      mobile?: string;
      accountHolderName?: string;
    },
    shippingAddress?: {
      contactName?: string;
      contactMobile?: string;
      line1?: string;
      line2?: string;
      city?: string;
      state?: string;
      pincode?: string;
      landmark?: string;
      optionAnswer?: string;
    },
  ) {
    const normalized = (v: string) => (v || "").toLowerCase().trim();
    const invite = await this.inviteModel.findById(inviteId);
    if (!invite) throw new NotFoundException("Invite not found");
    if (String(invite.influencerId) !== influencerId) {
      throw new BadRequestException("Not your invite");
    }
    const inviteStatus = String(invite.status || "").toLowerCase();
    const counterState = String(
      invite?.counterOffer?.status || "",
    ).toLowerCase();
    // State as read — the final save only lands if the invite is still in it.
    const readState = {
      status: invite.status,
      "counterOffer.status": invite?.counterOffer?.status ?? null,
    };
    const isRecipientResolvingBrandCounter =
      inviteStatus === "counter_sent" &&
      counterState === "brand_sent" &&
      (status === "accepted" || status === "declined");
    const canRespondFromOpenInvite =
      inviteStatus === "pending" || inviteStatus === "invited";

    if (!canRespondFromOpenInvite && !isRecipientResolvingBrandCounter) {
      throw new BadRequestException("Invite already responded to");
    }

    if (status === "counter_sent") {
      const priorCounterStatus = String(
        invite?.counterOffer?.status || "",
      ).toLowerCase();
      const hasPriorCounter =
        priorCounterStatus === "sent" ||
        priorCounterStatus === "brand_sent" ||
        priorCounterStatus === "accepted" ||
        priorCounterStatus === "declined";
      if (hasPriorCounter) {
        throw new BadRequestException(
          "Only one counter offer is allowed per invite. Please accept or decline the invite.",
        );
      }
    }

    let recipientRole = this.normalizeRecipientRole(invite?.recipientRole);
    let recipient = await this.loadRecipientProfile(
      recipientRole,
      influencerId,
    );
    if (!recipient) {
      const fallbackRole =
        recipientRole === "photographer" ? "influencer" : "photographer";
      const fallbackRecipient = await this.loadRecipientProfile(
        fallbackRole,
        influencerId,
      );
      if (fallbackRecipient) {
        recipientRole = fallbackRole;
        recipient = fallbackRecipient;
        // Self-heal legacy rows where recipientRole was saved incorrectly.
        invite.recipientRole = fallbackRole;
      }
    }
    if (!recipient) {
      throw new NotFoundException(
        recipientRole === "photographer"
          ? "Photographer not found"
          : "Influencer not found",
      );
    }

    if (status === "accepted" || status === "counter_sent") {
      // Persist any payout details submitted with this response BEFORE the
      // eligibility/payout checks below, so payout details typed for the
      // first time in the accept modal are saved and immediately count —
      // otherwise assertHasPayout re-reads the still-stale profile and
      // rejects details the influencer just entered, since the old persist
      // step ran only after these checks (and was never reached on failure).
      if (payout && (payout.upiId || payout.mobile || payout.accountHolderName)) {
        const upiError = upiIdError(payout.upiId);
        if (upiError) throw new BadRequestException(upiError);
        const set: any = { "payout.lastConfirmedAt": new Date() };
        const upiId = normalizeUpiId(payout.upiId);
        const mobile = String(payout.mobile || "").trim();
        const accountHolderName = String(payout.accountHolderName || "").trim();
        if (upiId) set["payout.upiId"] = upiId;
        if (mobile) set["payout.mobile"] = mobile;
        if (accountHolderName)
          set["payout.accountHolderName"] = accountHolderName;
        try {
          if (Object.keys(set).length > 1) {
            // Photographers' details used to be dropped here (influencers only).
            await (recipientRole === "photographer"
              ? this.photographerModel
              : this.influencerModel
            ).findByIdAndUpdate(influencerId, { $set: set });
            recipient = await this.loadRecipientProfile(
              recipientRole,
              influencerId,
            );
          }
        } catch (err) {
          console.error("Failed to persist recipient payout details:", err);
        }
      }

      await this.profileVerificationService.assertCampaignEligible(
        influencerId,
        recipientRole,
      );
      if (!selectedPostDate) {
        throw new BadRequestException(
          "selectedPostDate is required to respond",
        );
      }
      const campaign: any = await this.campaignModel
        .findById(invite.campaignId)
        .select(
          "status ownerType requestKind startDate endDate timelineStart timelineEnd socialMedia platforms campaignMode minInfluencerTier minInfluencers maxInfluencers inviteSlots acceptanceDeadline campaignType productShippingRequired productOptionQuestion productOptionChoices productPaymentMode productPaymentAmount pricePerInfluencer productTimeline earliestPostDate shipByDate",
        )
        .lean();
      if (!campaign) throw new NotFoundException("Campaign not found");
      if (status === "accepted") {
        // Paid work (not barter/location): payouts go to the UPI ID, so it's required.
        await this.profileVerificationService.assertHasPayout(
          influencerId,
          recipientRole,
          "self",
          !isBarterOrLocationCampaign(campaign),
        );
      }

      this.assertCampaignLiveForRecipient(campaign, "accept");
      this.assertCampaignNotEnded(campaign, "accept");

      // Shipping address capture — required when brand is shipping a physical product.
      const requiresShippingAddress =
        campaign.campaignType === "product" &&
        campaign.productShippingRequired === true;
      if (requiresShippingAddress) {
        invite.shippingAddress = await this.buildShippingAddress(
          campaign,
          recipientRole,
          influencerId,
          shippingAddress,
          "Shipping address required to accept this product campaign.",
        );
      }

      const influencer =
        recipientRole === "photographer"
          ? await this.photographerModel
              .findById(influencerId)
              .select("socialMedia")
              .lean()
          : await this.influencerModel
              .findById(influencerId)
              .select("socialMedia")
              .lean();
      if (!influencer) {
        throw new NotFoundException(
          recipientRole === "photographer"
            ? "Photographer not found"
            : "Influencer not found",
        );
      }

      if (
        campaign?.acceptanceDeadline &&
        Date.now() > new Date(campaign.acceptanceDeadline).getTime()
      ) {
        throw new BadRequestException(
          "Campaign acceptance is closed by deadline.",
        );
      }

      const acceptanceCloseAt = this.getRoleAcceptanceCloseAt(
        campaign,
        recipientRole,
      );
      if (acceptanceCloseAt > 0) {
        // 'disputed' (no-show) is excluded so the slot re-opens for a replacement
        const acceptedCount = await this.countAcceptedForRole(
          invite.campaignId,
          recipientRole,
        );
        if (acceptedCount >= acceptanceCloseAt) {
          throw new BadRequestException(
            `Campaign is closed: required ${recipientRole} count reached (${acceptanceCloseAt}).`,
          );
        }
      }

      const campaignStart = campaign.startDate || campaign.timelineStart;
      const campaignEnd = campaign.endDate || campaign.timelineEnd;
      if (!campaignStart || !campaignEnd) {
        throw new BadRequestException(
          "Campaign timeline is incomplete. Contact support.",
        );
      }

      const selected = new Date(selectedPostDate);
      if (Number.isNaN(selected.getTime())) {
        throw new BadRequestException("selectedPostDate is invalid");
      }

      if (
        selected < new Date(campaignStart) ||
        selected > new Date(campaignEnd)
      ) {
        throw new BadRequestException(
          "selectedPostDate must be between campaign start and end dates",
        );
      }
      // Product timeline: the product needs time to arrive before the post date.
      if (
        campaign.productTimeline === true &&
        campaign.earliestPostDate &&
        istDay(selected) < istDay(campaign.earliestPostDate)
      ) {
        throw new BadRequestException(
          `Pick a post date from ${new Date(campaign.earliestPostDate).toISOString().slice(0, 10)} — the product needs time to reach you.`,
        );
      }

      invite.selectedPostDate = selected;
      // Insights (screenshot + metrics) unlock 24h after the posting date
      invite.insightsUnlocksAt = new Date(
        selected.getTime() + 24 * 60 * 60 * 1000,
      );
      invite.acceptedAt = new Date();
      if (status === "accepted") {
        // Barter/location: the platform fee owed at this moment (admin setting; 0 = none).
        // Fixed here, so a later change of the setting never re-prices an accepted creator.
        const feeSettings: any = await this.appSettingsModel
          .findOne({})
          .select(
            "barterPlatformFee locationPlatformFee platformFeeEnabled influencerRecipientFeePercent photographerRecipientFeePercent influencerRecipientFeePercentPremium photographerRecipientFeePercentPremium gstPercent creatorFeeGstEnabled",
          )
          .lean();
        const fee = platformFeeFor(campaign, feeSettings);
        invite.platformFeeDue = fee > 0 ? fee : null;
        // Paid amounts (paid collab, product + payment): the host's commission, locked now.
        if (!isBarterOrLocationCampaign(campaign)) {
          await this.lockHostCommission(invite);
        }
        // Paid collab: the payout fee for this creator's plan (Free/Premium), locked now.
        if (String(campaign.campaignType || "") === "paid_collab") {
          invite.recipientFeePercent = recipientFeePercentFromSettings(
            feeSettings,
            recipientRole,
            isActivePremium(recipient),
          );
          // …and the GST on that fee (0 while the admin switch is off), locked too.
          invite.recipientFeeGstPercent =
            invite.recipientFeePercent > 0
              ? creatorFeeGstPercentFromSettings(feeSettings)
              : 0;
        }
      }
      const recipientAny = recipient as any;
      invite.acceptedContact = {
        whatsapp: !!recipientAny?.contact?.whatsapp,
        email: !!recipientAny?.contact?.email,
        call: !!recipientAny?.contact?.call,
      };
      invite.acceptedContactSnapshotAt = new Date();

      const isTierFilteredOpen =
        String(campaign?.campaignMode || "") === "tier_filtered_open";
      const recipientCanUsePlatformRules = recipientRole !== "photographer";
      const lockedPlatform =
        recipientCanUsePlatformRules && !isTierFilteredOpen
          ? String(invite.selectedPlatform || "").trim()
          : "";
      if (
        recipientCanUsePlatformRules &&
        lockedPlatform &&
        selectedPlatform &&
        normalized(lockedPlatform) !== normalized(selectedPlatform)
      ) {
        throw new BadRequestException(
          `This invite is locked to ${lockedPlatform}. Please select content from that platform only.`,
        );
      }
      const effectivePlatform = recipientCanUsePlatformRules
        ? selectedPlatform || lockedPlatform || undefined
        : undefined;

      if (
        recipientCanUsePlatformRules &&
        isTierFilteredOpen &&
        effectivePlatform
      ) {
        const campaignPlatforms: string[] = Array.isArray(campaign?.platforms)
          ? campaign.platforms
          : [];
        const influencerSocials: any[] = Array.isArray(
          (influencer as any)?.socialMedia,
        )
          ? (influencer as any).socialMedia
          : [];

        if (
          campaignPlatforms.length > 0 &&
          !campaignPlatforms.some(
            (platform) =>
              normalized(platform) === normalized(effectivePlatform),
          )
        ) {
          throw new BadRequestException(
            `Invalid platform. This campaign accepts: ${campaignPlatforms.join(", ")}.`,
          );
        }

        // Video (File Share) needs no social account; its minimum tier is met by any account.
        const isFileShare = isFileSharePlatform(effectivePlatform);
        const matchingProfile = influencerSocials.find(
          (entry: any) =>
            normalized(entry?.platform || "") === normalized(effectivePlatform),
        );
        if (!matchingProfile && !isFileShare) {
          throw new BadRequestException(
            `You don't have ${effectivePlatform} in your profile. Please add it first.`,
          );
        }

        // Minimum tier: the creator's tier on this platform must be AT LEAST it.
        const requiredTier = resolveTier(campaign?.minInfluencerTier);
        if (
          requiredTier &&
          !(isFileShare
            ? influencerSocials.some((entry: any) =>
                meetsMinimumTier(entry?.tier, requiredTier.label),
              )
            : meetsMinimumTier(matchingProfile?.tier, requiredTier.label))
        ) {
          throw new BadRequestException(
            `This campaign requires ${requiredTier.label} tier or above on ${effectivePlatform}.`,
          );
        }
      }

      // Store chosen platform/content type and resolve offered amount.
      if (effectivePlatform) invite.selectedPlatform = effectivePlatform;
      if (selectedContentType) invite.selectedContentType = selectedContentType;
      const isDeliverablePricing = this.isDeliverableBasedPricing(
        campaign,
        recipientRole,
      );

      // Validate content type BEFORE computing payout so the right error fires.
      if (
        isDeliverablePricing &&
        campaign?.socialMedia?.length &&
        !selectedContentType
      ) {
        throw new BadRequestException(
          "Please select the content type you will create before responding.",
        );
      }
      if (isFileSharePlatform(effectivePlatform)) {
        this.assertFileShareChoice(campaign, effectivePlatform, selectedContentType);
      }

      let offeredRupees = isDeliverablePricing
        ? this.resolveDeliverableOfferRupees(
            campaign,
            effectivePlatform,
            selectedContentType,
          )
        : this.toRupeesFromPaise(Number(campaign?.pricePerInfluencer || 0));
      let offeredPaise = isDeliverablePricing
        ? this.toPaiseFromMaybeRupees(offeredRupees)
        : Number(campaign?.pricePerInfluencer || 0);

      // Product + Paid: the cash part is the campaign's productPaymentAmount (paise).
      if (
        (!offeredPaise || offeredPaise <= 0) &&
        String(campaign?.campaignType || "") === "product" &&
        String(campaign?.productPaymentMode || "") === "product_plus_payment"
      ) {
        offeredPaise = Number(campaign?.productPaymentAmount || 0);
        offeredRupees = this.toRupeesFromPaise(offeredPaise);
      }

      if (!offeredPaise || offeredPaise <= 0) {
        // Barter (product only) / location visit with no cash: nothing to pay,
        // so nothing to counter — accepted at ₹0 (the platform fee covers it).
        if (!isBarterOrLocationCampaign(campaign)) {
          throw new BadRequestException(
            "Offered payout is not configured for this invite.",
          );
        }
        if (status === "counter_sent") {
          throw new BadRequestException(
            "Counter offers aren't available for product-only or location campaigns.",
          );
        }
        offeredPaise = 0;
        offeredRupees = 0;
      }

      if (isRecipientResolvingBrandCounter) {
        const brandCounterRupees = Number(
          invite?.counterOffer?.requestedAmount || 0,
        );
        const brandCounterPaise = Number(
          invite?.counterOffer?.requestedAmountPaise || 0,
        );
        if (!Number.isFinite(brandCounterPaise) || brandCounterPaise <= 0) {
          throw new BadRequestException("Invalid revised counter amount.");
        }
        invite.agreedAmount = brandCounterRupees;
        invite.agreedAmountPaise = brandCounterPaise;
      } else {
        invite.agreedAmount = offeredRupees;
        invite.agreedAmountPaise = offeredPaise;
      }

      if (status === "counter_sent") {
        const requestedRupees = Number(counterAmount || 0);
        if (!Number.isFinite(requestedRupees) || requestedRupees <= 0) {
          throw new BadRequestException(
            "counterAmount must be greater than 0 (rupees).",
          );
        }
        const requestedPaise = this.toPaiseFromMaybeRupees(requestedRupees);
        invite.counterOffer = {
          status: "sent",
          pricingMode: isDeliverablePricing ? "deliverable_based" : "flat",
          selectedPlatform: effectivePlatform || undefined,
          selectedContentType: selectedContentType || undefined,
          offeredAmount: offeredRupees,
          offeredAmountPaise: offeredPaise,
          requestedAmount: requestedRupees,
          requestedAmountPaise: requestedPaise,
          message: String(counterMessage || "").trim() || undefined,
          sentAt: new Date(),
          responderId: String(influencerId || ""),
        };
      } else if (isRecipientResolvingBrandCounter) {
        invite.counterOffer = {
          ...invite.counterOffer,
          status: "accepted",
          resolvedAt: new Date(),
        };
      } else {
        invite.counterOffer = {
          status: "none",
          sentAt: undefined,
          resolvedAt: undefined,
        };
      }

      // Location/map visibility is payment-confirmation gated. Keep unlock state
      // unchanged on plain acceptance; unlock continues through explicit brand flow.
    }

    if (status === "declined" && isRecipientResolvingBrandCounter) {
      invite.counterOffer = {
        ...invite.counterOffer,
        status: "declined",
        resolvedAt: new Date(),
      };
    }

    invite.status = status;
    const updated = await this.saveIfUnchanged(invite, readState);

    if (status === "counter_sent") {
      await this.platformEvents.record({
        eventType: "counter_offer_sent",
        timestamp: invite?.counterOffer?.sentAt || new Date(),
        userId: influencerId,
        userRole: this.normalizeRecipientRole(invite?.recipientRole),
        ...this.inviteEventRefs(invite),
        platform:
          invite?.counterOffer?.selectedPlatform ||
          invite.selectedPlatform ||
          null,
        metadata: {
          by: "recipient",
          selectedContentType:
            invite?.counterOffer?.selectedContentType || null,
          offeredAmountPaise: invite?.counterOffer?.offeredAmountPaise ?? null,
          requestedAmountPaise:
            invite?.counterOffer?.requestedAmountPaise ?? null,
        },
        // A recipient may counter only once per invite.
        dedupeKey: `counter_offer_sent:${String(invite._id)}:recipient`,
      });
    }

    if (status === "accepted" || status === "declined") {
      const respondedAt = new Date();
      await this.platformEvents.record({
        eventType:
          status === "accepted" ? "invite_accepted" : "invite_declined",
        timestamp:
          status === "accepted"
            ? invite.acceptedAt || respondedAt
            : respondedAt,
        userId: influencerId,
        userRole: this.normalizeRecipientRole(invite?.recipientRole),
        ...this.inviteEventRefs(invite),
        platform: invite.selectedPlatform || null,
        metadata: {
          selectedContentType: invite.selectedContentType || null,
          agreedAmount: invite.agreedAmount ?? null,
          agreedAmountPaise: invite.agreedAmountPaise ?? null,
          // true when the recipient is answering the owner's counter-offer rather than the original invite.
          viaOwnerCounter: isRecipientResolvingBrandCounter,
        },
        dedupeKey: `${status === "accepted" ? "invite_accepted" : "invite_declined"}:${String(invite._id)}`,
      });
    }

    // Log acceptance details for observability (platform/content/tier)
    if (status === "accepted") {
      try {
        const recipientRole = this.normalizeRecipientRole(
          invite?.recipientRole,
        );
        const logObj: any = {
          inviteId: invite._id,
          campaignId: invite.campaignId,
          influencerId: invite.influencerId,
          recipientRole,
          selectedPlatform: invite.selectedPlatform || null,
          selectedContentType: invite.selectedContentType || null,
          agreedAmount: invite.agreedAmount || null,
          timestamp: new Date().toISOString(),
        };
        this.logger.log(`Invite accepted: ${JSON.stringify(logObj)}`);
      } catch (e) {
        // Non-fatal — don't block the acceptance flow on logging errors
        console.error("Logging failure for invite accept:", e);
      }
    }

    // Create the tracking link eagerly on acceptance so it exists even if nobody
    // ever opens a dashboard view that would otherwise lazily create it (e.g. once
    // the campaign is completed, no dashboard is being visited).
    if (status === "accepted") {
      this.trackingLinksService
        .getOrCreateForInvite(
          String(invite._id),
          String(invite.influencerId),
          true,
        )
        .catch(() => {
          /* non-critical — e.g. campaign has no promotionUrl configured */
        });
    }

    if (status === "accepted") {
      const acceptedRole = this.normalizeRecipientRole(invite?.recipientRole);
      const campaignForClose: any = await this.campaignModel
        .findById(invite.campaignId)
        .select(
          "maxInfluencers inviteSlots",
        )
        .lean();
      const closeAt = this.getRoleAcceptanceCloseAt(
        campaignForClose,
        acceptedRole,
      );
      await this.withdrawRemainingPendingInvitesForClosedRole(
        invite.campaignId,
        invite._id,
        acceptedRole,
        closeAt,
      );
    }

    // Send notification email to brand on acceptance
    if (status === "accepted") {
      try {
        const sender = await this.resolveSenderProfile(String(invite.brandId));
        const recipient: any = await this.loadRecipientProfile(
          recipientRole,
          influencerId,
        );
        const campaign: any = await this.campaignModel
          .findById(invite.campaignId)
          .select("title")
          .lean();
        // Invite accepted emails are disabled by product request.
        // Push notification to brand
        this.pushService
          .sendToUser(
            String(invite.brandId),
            {
              title: "Invite Accepted ✅",
              body: `${recipient?.name || `A ${recipientRole}`} accepted your invite for "${campaign?.title || "your campaign"}"`,
              url: "/campaigns",
            },
            "campaign",
          )
          .catch(() => {
            /* non-critical */
          });
        this.notificationsService
          .createForUser({
            userId: String(invite.brandId),
            userRole: sender.role,
            title: "Invite Accepted",
            body: `${recipient?.name || `A ${recipientRole}`} accepted your invite for "${campaign?.title || "your campaign"}"`,
            url: "/campaigns",
          })
          .catch(() => {
            /* non-critical */
          });
        if (ENABLE_CAMPAIGN_WHATSAPP) {
          const frontendBase = (
            process.env.FRONTEND_URL || "https://trendstarz.in"
          ).replace(/\/$/, "");
          this.whatsAppService
            .sendToUser(
              String(invite.brandId),
              sender.phoneNumber,
              sender.isMobileVerified,
              {
                name: "campaign_invite_accepted_owner",
                bodyParams: inviteAcceptedOwnerTemplateParams({
                  ownerName: sender.name,
                  recipientName: recipient?.name || `A ${recipientRole}`,
                  campaignTitle: campaign?.title || "your campaign",
                  campaignUrl: `${frontendBase}/campaigns`,
                }),
              },
            )
            .then((r: any) =>
              r?.sent ? recordInviteWhatsApp(this.inviteModel, invite._id, "accepted", "auto") : undefined,
            )
            .catch(() => {
              /* non-critical */
            });
        }
      } catch (e) {
        console.error("Failed to send acceptance notification:", e);
      }
    }

    if (status === "counter_sent") {
      try {
        const sender = await this.resolveSenderProfile(String(invite.brandId));
        const requested = Number(invite?.counterOffer?.requestedAmount || 0);
        const selectedLabel = invite?.counterOffer?.selectedContentType
          ? `${invite.counterOffer.selectedPlatform || ""} ${invite.counterOffer.selectedContentType}`.trim()
          : "this campaign";
        this.pushService
          .sendToUser(
            String(invite.brandId),
            {
              title: "Counter offer received",
              body: `Recipient requested ₹${requested.toLocaleString("en-IN")} for ${selectedLabel}.`,
              url: "/campaigns",
            },
            "campaign",
          )
          .catch(() => {
            /* non-critical */
          });
        this.notificationsService
          .createForUser({
            userId: String(invite.brandId),
            userRole: sender.role,
            title: "Counter offer received",
            body: `Recipient requested ₹${requested.toLocaleString("en-IN")} for ${selectedLabel}.`,
            url: "/campaigns",
          })
          .catch(() => {
            /* non-critical */
          });
      } catch {
        /* non-critical */
      }
    }

    return updated;
  }

  /** Accepting a creator's counter takes an accepted place: same lock as respond(). */
  async respondToCounter(
    inviteId: string,
    requesterId: string,
    action: "accept" | "decline" | "counter",
    note?: string,
    counterAmount?: number,
  ) {
    const run = () =>
      this.respondToCounterUnlocked(
        inviteId,
        requesterId,
        action,
        note,
        counterAmount,
      );
    if (action !== "accept") return run();
    const campaignId = await this.inviteCampaignIdFor(inviteId);
    return campaignId
      ? withRequestLocks([campaignInvitesLockKey(campaignId)], run)
      : run();
  }

  private async respondToCounterUnlocked(
    inviteId: string,
    requesterId: string,
    action: "accept" | "decline" | "counter",
    note?: string,
    counterAmount?: number,
  ) {
    const invite: any = await this.assertBrandOwnsInvite(inviteId, requesterId);
    if (String(invite?.status || "") !== "counter_sent") {
      throw new BadRequestException(
        "No pending counter offer for this invite.",
      );
    }
    const counter = invite?.counterOffer || {};
    const counterStatus = String(counter?.status || "");
    // State as read — saves below only land if the invite is still in it.
    const readState = {
      status: invite.status,
      "counterOffer.status": invite?.counterOffer?.status ?? null,
    };
    if (action === "counter") {
      if (counterStatus !== "sent") {
        throw new BadRequestException(
          "A revised counter can only be sent for a newly received counter offer.",
        );
      }
      const revisedRupees = Number(counterAmount || 0);
      if (!Number.isFinite(revisedRupees) || revisedRupees <= 0) {
        throw new BadRequestException(
          "counterAmount must be greater than 0 (rupees).",
        );
      }
      const revisedPaise = this.toPaiseFromMaybeRupees(revisedRupees);
      invite.status = "counter_sent";
      invite.counterOffer = {
        ...counter,
        status: "brand_sent",
        offeredAmount: Number(
          counter?.requestedAmount || counter?.offeredAmount || 0,
        ),
        offeredAmountPaise: Number(
          counter?.requestedAmountPaise || counter?.offeredAmountPaise || 0,
        ),
        requestedAmount: revisedRupees,
        requestedAmountPaise: revisedPaise,
        message: String(note || "").trim() || undefined,
        sentAt: new Date(),
        responderId: String(requesterId || ""),
      };
      const updatedCounter = await this.saveIfUnchanged(invite, readState);

      await this.platformEvents.record({
        eventType: "counter_offer_sent",
        timestamp: invite.counterOffer.sentAt,
        userId: requesterId,
        userRole: await this.ownerRoleFor(requesterId),
        ...this.inviteEventRefs(invite),
        platform:
          invite?.counterOffer?.selectedPlatform ||
          invite.selectedPlatform ||
          null,
        metadata: {
          by: "owner",
          selectedContentType:
            invite?.counterOffer?.selectedContentType || null,
          offeredAmountPaise: invite.counterOffer.offeredAmountPaise ?? null,
          requestedAmountPaise:
            invite.counterOffer.requestedAmountPaise ?? null,
        },
        // The owner can revise only a freshly received counter, so at most once per invite.
        dedupeKey: `counter_offer_sent:${String(invite._id)}:owner`,
      });

      const recipientRole = this.normalizeRecipientRole(invite?.recipientRole);
      const recipientId = String(
        invite?.influencerId || "",
      );
      const msg = `Creator sent a revised offer of ₹${revisedRupees.toLocaleString("en-IN")}. You can accept or decline.`;
      this.pushService
        .sendToUser(
          recipientId,
          {
            title: "Revised offer received",
            body: msg,
            url:
              recipientRole === "photographer"
                ? "/campaigns"
                : "/influencer-dashboard",
          },
          "campaign",
        )
        .catch(() => {
          /* non-critical */
        });
      this.notificationsService
        .createForUser({
          userId: recipientId,
          userRole: recipientRole,
          title: "Revised offer received",
          body: msg,
          url:
            recipientRole === "photographer"
              ? "/campaigns"
              : "/influencer-dashboard",
        })
        .catch(() => {
          /* non-critical */
        });

      return updatedCounter;
    }

    if (counterStatus !== "sent") {
      throw new BadRequestException("Counter offer is already resolved.");
    }

    if (action === "accept") {
      const campaign: any = await this.campaignModel
        .findById(invite.campaignId)
        .select("status campaignType inviteSlots maxInfluencers")
        .lean();
      this.assertCampaignLiveForRecipient(campaign, "accept the counter offer");
      this.assertCampaignNotEnded(campaign, "accept the counter offer");
      const recipientRole = this.normalizeRecipientRole(invite?.recipientRole);
      // Same accepted-places limit a creator's own acceptance checks.
      const counterCloseAt = this.getRoleAcceptanceCloseAt(campaign, recipientRole);
      if (
        counterCloseAt > 0 &&
        (await this.countAcceptedForRole(invite.campaignId, recipientRole)) >=
          counterCloseAt
      ) {
        throw new BadRequestException(
          `Campaign is closed: required ${recipientRole} count reached (${counterCloseAt}).`,
        );
      }
      const recipientIdForEligibility = String(
        invite?.influencerId || "",
      );
      await this.profileVerificationService.assertCampaignEligible(
        recipientIdForEligibility,
        recipientRole,
      );
      await this.profileVerificationService.assertHasPayout(
        recipientIdForEligibility,
        recipientRole,
        "brand",
        true, // a counter offer is always a paid amount
      );
      const requestedAmount = Number(counter?.requestedAmount || 0);
      const requestedAmountPaise = Number(counter?.requestedAmountPaise || 0);
      if (!requestedAmountPaise || requestedAmountPaise <= 0) {
        throw new BadRequestException("Invalid counter amount.");
      }
      invite.agreedAmount = requestedAmount;
      invite.agreedAmountPaise = requestedAmountPaise;
      invite.status = "accepted";
      invite.acceptedAt = invite.acceptedAt || new Date();
      // Paid collab: lock the creator's payout fee (+ GST on it) now, exactly as a
      // direct acceptance does — the creator saw it on the invite.
      if (String(campaign?.campaignType || "") === "paid_collab") {
        await this.lockCreatorPayoutFee(invite, recipientRole, recipientIdForEligibility);
      }
      // A counter offer is always a paid amount: lock the host's commission too.
      await this.lockHostCommission(invite);
      invite.counterOffer = {
        ...counter,
        status: "accepted",
        resolvedAt: new Date(),
        message: String(note || counter?.message || "").trim() || undefined,
      };
    } else {
      invite.status = "pending";
      invite.counterOffer = {
        ...counter,
        status: "declined",
        resolvedAt: new Date(),
        message: String(note || counter?.message || "").trim() || undefined,
      };
    }

    const updated = await this.saveIfUnchanged(invite, readState);

    if (action === "accept") {
      const ownerRoleForEvent = await this.ownerRoleFor(requesterId);
      await this.platformEvents.record({
        eventType: "invite_accepted",
        // Not invite.acceptedAt: that field is set when the creator *sends* the counter
        // (and kept here), so it predates this acceptance. resolvedAt is the accept moment.
        timestamp: invite.counterOffer?.resolvedAt || new Date(),
        userId: requesterId,
        userRole: ownerRoleForEvent,
        ...this.inviteEventRefs(invite),
        platform:
          invite?.counterOffer?.selectedPlatform ||
          invite.selectedPlatform ||
          null,
        metadata: {
          // The recipient's counter-offer was accepted by the campaign owner.
          viaCounterAcceptedByOwner: true,
          selectedContentType:
            invite?.counterOffer?.selectedContentType ||
            invite.selectedContentType ||
            null,
          agreedAmount: invite.agreedAmount ?? null,
          agreedAmountPaise: invite.agreedAmountPaise ?? null,
        },
        dedupeKey: `invite_accepted:${String(invite._id)}`,
      });
    } else {
      // Stage 3D-1c: the owner declined the creator's counter (invite is back to pending).
      await this.platformEvents.record({
        eventType: "counter_offer_declined",
        timestamp: invite.counterOffer?.resolvedAt || new Date(),
        userId: requesterId,
        userRole: await this.ownerRoleFor(requesterId),
        ...this.inviteEventRefs(invite),
        platform:
          invite?.counterOffer?.selectedPlatform ||
          invite.selectedPlatform ||
          null,
        metadata: {
          by: "owner",
          selectedContentType:
            invite?.counterOffer?.selectedContentType || null,
          offeredAmountPaise: invite.counterOffer?.offeredAmountPaise ?? null,
          requestedAmountPaise:
            invite.counterOffer?.requestedAmountPaise ?? null,
        },
        // A creator counters at most once per invite, so one decline per invite.
        dedupeKey: `counter_offer_declined:${String(invite._id)}`,
      });
    }

    if (action === "accept") {
      this.trackingLinksService
        .getOrCreateForInvite(
          String(invite._id),
          String(invite.influencerId),
          true,
        )
        .catch(() => {
          /* non-critical — e.g. campaign has no promotionUrl configured */
        });
    }

    const recipientRole = this.normalizeRecipientRole(invite?.recipientRole);
    const recipientId = String(
      invite?.influencerId || "",
    );
    const body =
      action === "accept"
        ? "Your counter offer was accepted. Campaign is now confirmed for payment flow."
        : "Your counter offer was declined. You can accept the original offer from your invite.";
    this.pushService
      .sendToUser(
        recipientId,
        {
          title: action === "accept" ? "Counter accepted" : "Counter declined",
          body,
          url:
            recipientRole === "photographer"
              ? "/campaigns"
              : "/influencer-dashboard",
        },
        "campaign",
      )
      .catch(() => {
        /* non-critical */
      });
    this.notificationsService
      .createForUser({
        userId: recipientId,
        userRole: recipientRole,
        title: action === "accept" ? "Counter accepted" : "Counter declined",
        body,
        url:
          recipientRole === "photographer"
            ? "/campaigns"
            : "/influencer-dashboard",
      })
      .catch(() => {
        /* non-critical */
      });

    return updated;
  }

  async submitAnalytics(
    inviteId: string,
    influencerId: string,
    analytics: { reach?: number; engagement?: number; clicks?: number },
  ) {
    const invite = await this.inviteModel.findById(inviteId);
    if (!invite) throw new NotFoundException("Invite not found");
    if (String(invite.influencerId) !== influencerId) {
      throw new BadRequestException("Not your invite");
    }
    if (invite.status !== "accepted") {
      throw new BadRequestException(
        "Can only submit analytics for accepted invites",
      );
    }
    invite.analytics = analytics;
    return invite.save();
  }

  async applyToCampaign(
    influencerId: string,
    campaignId: string,
    selectedPlatform?: string,
  ) {
    const campaign = (await this.campaignModel
      .findById(campaignId)
      .lean()) as any;
    if (!campaign) throw new NotFoundException("Campaign not found");

    if (campaign.campaignMode !== "tier_filtered_open") {
      throw new BadRequestException(
        "This campaign is invite-only. You can respond only when a brand sends you an invite.",
      );
    }

    if (campaign.status !== "active") {
      throw new BadRequestException(
        "This campaign is not currently accepting applications.",
      );
    }

    // Check influencer meets minimum tier requirement
    const influencer = await this.influencerModel.findById(influencerId).lean();
    if (!influencer) throw new NotFoundException("Influencer not found");
    await this.profileVerificationService.assertCampaignEligible(
      influencerId,
      "influencer",
    );

    const sm: any[] = (influencer as any).socialMedia || [];
    const campaignPlatforms: string[] = campaign.platforms || [];
    const normalized = (s: string) => (s || "").toLowerCase().trim();
    // Video (File Share) needs no social account, so any creator qualifies for it.
    const offersFileShare = campaignPlatforms.some(isFileSharePlatform);

    // Validate selectedPlatform — if provided, it must be campaign-targeted and present on influencer profile.
    // If not provided, do not auto-select; influencer will choose platform/content in pending step.
    let chosenPlatform: string | null = null;
    if (campaignPlatforms.length > 0) {
      if (selectedPlatform) {
        const isValid = campaignPlatforms.some(
          (p) => normalized(p) === normalized(selectedPlatform),
        );
        if (!isValid) {
          throw new BadRequestException(
            `Invalid platform. This campaign accepts: ${campaignPlatforms.join(", ")}.`,
          );
        }
        const hasPlatform = sm.some(
          (entry) =>
            normalized(entry.platform) === normalized(selectedPlatform),
        );
        if (!hasPlatform && !isFileSharePlatform(selectedPlatform)) {
          throw new BadRequestException(
            `You don't have ${selectedPlatform} in your profile. Please add it first.`,
          );
        }
        chosenPlatform = selectedPlatform;
      } else {
        const hasAnyCampaignPlatform = offersFileShare || sm.some((entry) =>
          campaignPlatforms.some(
            (p) => normalized(p) === normalized(entry.platform),
          ),
        );
        if (!hasAnyCampaignPlatform) {
          throw new BadRequestException(
            `You don't have a qualifying platform for this campaign. Required: ${campaignPlatforms.join(", ")}.`,
          );
        }
      }
    }

    const minimumTier = resolveTier(campaign.minInfluencerTier);
    if (minimumTier) {
      // For explicit platform selection, validate tier on that platform.
      // Otherwise validate tier across campaign-targeted platforms (or all socials if no platform restriction).
      const fileShareScope = chosenPlatform
        ? isFileSharePlatform(chosenPlatform)
        : offersFileShare;
      const scope = fileShareScope
        ? sm
        : chosenPlatform
        ? sm.filter(
            (entry: any) =>
              normalized(entry.platform) === normalized(chosenPlatform),
          )
        : campaignPlatforms.length > 0
          ? sm.filter((entry: any) =>
              campaignPlatforms.some(
                (p) => normalized(p) === normalized(entry.platform),
              ),
            )
          : sm;
      // Minimum tier: at least one relevant account AT LEAST the minimum.
      const hasTier = scope.some((entry: any) =>
        meetsMinimumTier(entry?.tier, minimumTier.label),
      );
      if (!hasTier) {
        const platformLabel = chosenPlatform ? ` on ${chosenPlatform}` : "";
        throw new BadRequestException(
          `This campaign requires ${minimumTier.label} tier or above${platformLabel}.`,
        );
      }
    }

    // State, district and niches as they were when the campaign went live —
    // edits after that don't count (campaign-eligibility-history.util). Tier is exempt.
    const profileRefusal = openCampaignProfileRefusal(influencer, campaign);
    if (profileRefusal) throw new BadRequestException(profileRefusal);

    // Check max slots not exceeded
    const influencerCloseAt = this.getRoleAcceptanceCloseAt(
      campaign,
      "influencer",
    );
    const acceptedCount = await this.countAcceptedForRole(
      campaignId,
      "influencer",
    );
    if (influencerCloseAt && acceptedCount >= influencerCloseAt) {
      throw new BadRequestException(
        "This campaign has reached its maximum number of influencers.",
      );
    }

    // Prevent duplicate application
    const existing = await this.inviteModel
      .findOne({ campaignId, influencerId })
      .lean();
    if (existing) {
      throw new BadRequestException(
        "You have already applied to this campaign.",
      );
    }

    // Create pending invite (brand still reviews)
    const invite = await this.inviteModel.create({
      campaignId,
      influencerId,
      brandId: campaign.brandId,
      status: "pending",
      selectedPlatform: chosenPlatform ?? null,
      agreedAmount: this.toRupeesFromPaise(campaign.pricePerInfluencer ?? 0),
      agreedAmountPaise: Number(campaign.pricePerInfluencer || 0),
    });

    await this.platformEvents.record({
      eventType: "creator_applied",
      timestamp: invite.createdAt || new Date(),
      userId: influencerId,
      userRole: "influencer",
      ...this.inviteEventRefs(invite),
      platform: chosenPlatform,
      metadata: {
        campaignMode: campaign.campaignMode || null,
        campaignType: campaign.campaignType || null,
      },
      dedupeKey: `creator_applied:${String(invite._id)}`,
    });

    // Notify brand
    await this.pushService.sendToUser(
      String(campaign.brandId),
      {
        title: "New Campaign Application 📩",
        body: `${(influencer as any).fullName || "An influencer"} applied to your campaign "${campaign.title}".`,
        url: "/campaigns", // (was /brand/campaigns — no such page)
      },
      "campaign",
    );
    this.notificationsService
      .createForUser({
        userId: String(campaign.brandId),
        userRole: "brand",
        title: "New Campaign Application",
        body: `${(influencer as any).fullName || "An influencer"} applied to your campaign "${campaign.title}".`,
        url: "/campaigns",
      })
      .catch(() => {
        /* non-critical */
      });

    return {
      message: "Application submitted. Awaiting brand approval.",
      inviteId: invite._id,
    };
  }

  /* ── Submission Flow ──────────────────────────────────────────────────── */

  async startWork(inviteId: string, influencerId: string) {
    const invite = await this.inviteModel.findById(inviteId);
    if (!invite) throw new NotFoundException("Invite not found");
    if (String(invite.influencerId) !== influencerId) {
      throw new BadRequestException("Not your invite");
    }

    const status = String(invite.status || "").toLowerCase();
    if (
      ["working", "submitted", "approved", "completed", "disputed"].includes(
        status,
      )
    ) {
      return { success: true, invite };
    }

    if (!["accepted", "payment_confirmed"].includes(status)) {
      throw new BadRequestException(
        `Work can only start after campaign confirmation. Status was: ${invite.status}`,
      );
    }
    const campaign: any = await this.campaignModel
      .findById(invite.campaignId)
      .select("status campaignType")
      .lean();
    this.assertCampaignLiveForRecipient(campaign, "start work");
    this.assertCampaignNotEnded(campaign, "start work");
    // Not confirmed yet: a paid collab waits for the host's payment to be verified
    // (→ payment_confirmed); other types wait for the platform fee, when one is due.
    if (
      status === "accepted" &&
      (String(campaign?.campaignType || "") === "paid_collab" ||
        awaitingPlatformFee(invite))
    ) {
      throw new BadRequestException(
        "The host hasn't confirmed this campaign yet. You can start once it's confirmed.",
      );
    }

    const previousStatus = status;
    invite.status = "working";
    await invite.save();

    await this.platformEvents.record({
      eventType: "work_started",
      userId: influencerId,
      userRole: this.normalizeRecipientRole(invite?.recipientRole),
      ...this.inviteEventRefs(invite),
      platform: invite.selectedPlatform || null,
      metadata: {
        // accepted = unpaid/free collab; payment_confirmed = owner's payment already verified.
        previousStatus,
        selectedContentType: invite.selectedContentType || null,
      },
      dedupeKey: `work_started:${String(invite._id)}`,
    });

    await this.campaignTransactionModel.updateMany(
      { inviteId: idIn(invite._id) },
      { $set: { workStatus: "working" } },
    );

    return { success: true, invite };
  }

  async submitPost(
    inviteId: string,
    influencerId: string,
    data: {
      postUrl: string;
      postType?: string;
      captionUsed?: string;
      postScreenshotUrl?: string;
      insightsScreenshotUrl?: string;
      viewsCount?: number;
      likesCount?: number;
      commentsCount?: number;
      sharesCount?: number;
      reachCount?: number;
      /** Video (File Share): creator confirms they shared access with the host + review email. */
      accessConfirmed?: boolean;
      deliveryNotes?: string;
    },
  ) {
    const invite = await this.inviteModel.findById(inviteId);
    if (!invite) throw new NotFoundException("Invite not found");
    if (String(invite.influencerId) !== influencerId) {
      throw new BadRequestException("Not your invite");
    }
    if (
      !["accepted", "payment_confirmed", "working", "disputed"].includes(
        invite.status,
      )
    ) {
      throw new BadRequestException(
        `Can only submit for active invites. Status was: ${invite.status}`,
      );
    }
    if (awaitingPlatformFee(invite)) {
      throw new BadRequestException(
        "The host hasn't confirmed this campaign yet. You can submit once it's confirmed.",
      );
    }
    const campaign: any = await this.campaignModel
      .findById(invite.campaignId)
      .select("status postingDeadlineMode campaignType")
      .lean();
    if (campaign?.campaignType === "invite_location") {
      throw new BadRequestException(
        "Location visits don't need a post — the host checks you in and the campaign is complete.",
      );
    }
    this.assertCampaignLiveForRecipient(campaign, "submit work");
    this.assertCampaignNotEnded(campaign, "submit work");
    if (!data.postUrl) throw new BadRequestException("Post URL is required");
    // Same rule as the stored field: a web link ("instagram.com/p/…" gets https://).
    data.postUrl = normalizeExternalUrl(data.postUrl);
    if (!data.postUrl) throw new BadRequestException("Enter the full post link (https://…).");

    // Late-submission handling: allowed within the campaign's grace window, marked late;
    // blocked entirely once the window (strict or grace) has fully passed.
    let lateInfo = { isLate: false, daysLate: 0 };
    if (invite.selectedPostDate) {
      const deadline = this.computeGraceDeadline(
        invite,
        campaign,
        await this.getPaidSubmitGraceHours(),
      );
      if (Date.now() > deadline.closesAt.getTime()) {
        throw new BadRequestException("Submission window has closed.");
      }
      lateInfo = { isLate: deadline.isLate, daysLate: deadline.daysLate };
    }
    // Screenshot is recommended but optional — influencers can submit without one

    // Insights (screenshot + metrics) are locked until 24h after the committed post date
    const hasInsights =
      data.insightsScreenshotUrl ||
      data.likesCount != null ||
      data.commentsCount != null ||
      data.sharesCount != null ||
      data.viewsCount != null ||
      data.reachCount != null;
    if (hasInsights && invite.insightsUnlocksAt) {
      if (Date.now() < new Date(invite.insightsUnlocksAt).getTime()) {
        const unlockDate = new Date(invite.insightsUnlocksAt).toUTCString();
        throw new BadRequestException(
          `Insights can only be submitted 24 hours after your posting date. Unlocks at: ${unlockDate}`,
        );
      }
    }

    // Video (File Share): a private file link (Drive, Dropbox, …), not a social post.
    const isFileShare = isFileSharePlatform(invite.selectedPlatform);
    if (isFileShare) {
      if (!isFileShareLink(data.postUrl)) {
        throw new BadRequestException(
          "Share the video as a Google Drive, Dropbox, OneDrive or WeTransfer link.",
        );
      }
      if (data.accessConfirmed !== true) {
        throw new BadRequestException(
          "Confirm you've shared access to the video with the host and TrendStarZ review email.",
        );
      }
    }

    const postPlatform = isFileShare
      ? FILE_SHARE_POST_PLATFORM
      : detectPlatform(data.postUrl);
    const normalizePlatform = (v: string) => {
      const p = String(v || "")
        .toLowerCase()
        .trim();
      if (p === "x") return "twitter";
      return p;
    };
    const normalizeContentType = (v: string) => {
      const t = String(v || "")
        .toLowerCase()
        .trim();
      if (t === "reels") return "reel";
      if (t === "shorts") return "short";
      if (t === "stories") return "story";
      if (t === "post" || t === "image") return "photo";
      return t;
    };

    const acceptedPlatform = normalizePlatform(
      String(invite.selectedPlatform || ""),
    );
    if (
      !isFileShare &&
      acceptedPlatform &&
      normalizePlatform(postPlatform) !== acceptedPlatform
    ) {
      throw new BadRequestException(
        `This invite is accepted for ${invite.selectedPlatform}. Please submit only ${invite.selectedPlatform} post URL.`,
      );
    }

    const acceptedContentType = normalizeContentType(
      String(invite.selectedContentType || ""),
    );
    const submittedContentType = normalizeContentType(
      String(data.postType || ""),
    );
    if (
      !isFileShare &&
      acceptedContentType &&
      submittedContentType &&
      acceptedContentType !== submittedContentType
    ) {
      throw new BadRequestException(
        `This invite requires ${invite.selectedContentType}. Please submit the agreed content type.`,
      );
    }

    const engagementRate = computeEngagementRate(data);

    // One submission per invite for MVP: once submitted, influencer cannot edit URL/type again —
    // except a single resubmission allowed after the host disputes it, to fix and repost.
    const existing = await this.submissionModel.findOne({ inviteId });
    const canResubmit =
      !!existing &&
      existing.status === "disputed" &&
      (existing.resubmissionCount || 0) === 0;
    if (existing && !canResubmit) {
      throw new BadRequestException(
        "Submission already posted and locked. You cannot change it again.",
      );
    }

    // Only the creator-entered fields — never `...data`, which would let the body
    // overwrite inviteId/campaignId or pre-fill review/dispute fields.
    const count = (v: unknown) => {
      const n = Number(v);
      return v == null || v === "" || !Number.isFinite(n) || n < 0
        ? undefined
        : Math.round(n);
    };
    const normalizedSubmissionData = {
      postUrl: String(data.postUrl || "").trim(),
      postType:
        data.postType && !isFileShare ? String(data.postType) : undefined,
      captionUsed: data.captionUsed ? String(data.captionUsed) : undefined,
      postScreenshotUrl: String(data.postScreenshotUrl || "").trim(),
      insightsScreenshotUrl: String(data.insightsScreenshotUrl || "").trim(),
      viewsCount: count(data.viewsCount),
      likesCount: count(data.likesCount),
      commentsCount: count(data.commentsCount),
      sharesCount: count(data.sharesCount),
      reachCount: count(data.reachCount),
      deliveryMethod: isFileShare ? ("external_link" as const) : undefined,
      deliveryNotes: isFileShare
        ? String(data.deliveryNotes || "").trim().slice(0, 1000) || undefined
        : undefined,
      accessConfirmedAt: isFileShare ? new Date() : undefined,
    };

    let submission: any;
    if (canResubmit) {
      // Update the existing (disputed) submission in place — keep the original dispute
      // fields as context for the host's second review; reset the review-window anchors
      // so the auto-approve cron/timers don't fire based on the stale original submittedAt.
      Object.assign(existing, normalizedSubmissionData, {
        postPlatform,
        engagementRate,
        submittedAt: new Date(),
        reviewedAt: null,
        hostAutoCompleteEnabled: false,
        hostAutoCompleteEnabledAt: null,
        status: "submitted",
        resubmissionCount: (existing.resubmissionCount || 0) + 1,
        isLate: lateInfo.isLate,
        daysLate: lateInfo.daysLate,
      });
      await existing.save();
      submission = existing;
    } else {
      // Create one submission record per invite (unique index uniq_submission_per_invite).
      try {
        submission = await this.submissionModel.create({
          campaignId: String(invite.campaignId),
          influencerId,
          inviteId,
          ...normalizedSubmissionData,
          postPlatform,
          engagementRate,
          submittedAt: new Date(),
          status: "submitted",
          isLate: lateInfo.isLate,
          daysLate: lateInfo.daysLate,
        });
      } catch (err: any) {
        if (err?.code === 11000) {
          throw new BadRequestException("Your post was already submitted for this invite.");
        }
        throw err;
      }
    }

    // A plain report ("not yet posted") is now moot once the influencer actually submits —
    // auto-resolve it. Scoped to invite.status !== 'disputed' so this never touches the
    // genuine post-dispute resubmission path (that dispute stays open until the host's
    // second review concludes it).
    if (
      invite.reportedIssue?.reportedAt &&
      !invite.reportedIssue?.resolvedAt &&
      invite.status !== "disputed"
    ) {
      const resolvedNow = new Date();
      invite.reportedIssue.resolvedAt = resolvedNow;
      invite.reportedIssue.reason =
        (invite.reportedIssue.reason || "") +
        `\n[system ${resolvedNow.toISOString()}]: Auto-resolved: influencer submitted a post.`;
    }

    // Update invite status to submitted — only if the invite is still open (the
    // hourly expiry may have closed it at this same moment; then it stays closed
    // and this new submission is withdrawn so nothing is left half-done).
    const statusAsRead = invite.status;
    invite.status = "submitted";
    invite.$where = { status: statusAsRead };
    try {
      await invite.save();
    } catch (err: any) {
      if (err?.name !== "DocumentNotFoundError") throw err;
      if (!canResubmit && submission?._id) {
        await this.submissionModel.deleteOne({ _id: submission._id }).catch(() => undefined);
      }
      throw new BadRequestException(
        "The submission window closed just now. If you already posted, contact TrendStarZ support.",
      );
    }
    this.invalidateAttentionCache();

    const resubmissionCount = Number(submission?.resubmissionCount || 0);
    await this.platformEvents.record({
      eventType: "content_submitted",
      timestamp: submission?.submittedAt || new Date(),
      userId: influencerId,
      userRole: this.normalizeRecipientRole(invite?.recipientRole),
      ...this.inviteEventRefs(invite),
      platform: postPlatform,
      metadata: {
        submissionId: String(submission?._id || ""),
        postType: submission?.postType || null,
        isResubmission: canResubmit,
        resubmissionCount,
        isLate: lateInfo.isLate,
        daysLate: lateInfo.daysLate,
      },
      // A submission can be re-posted once after a dispute — each attempt is its own event.
      dedupeKey: `content_submitted:${String(invite._id)}:${resubmissionCount}`,
    });

    await this.campaignTransactionModel.updateMany(
      { inviteId: idIn(invite._id) },
      { $set: { workStatus: "submitted" } },
    );

    // Notify brand
    // Post submitted emails are disabled by product request.

    const submissionOwner = await this.resolveSenderProfile(
      String(invite.brandId),
    );
    this.pushService
      .sendToUser(
        String(invite.brandId),
        {
          title: "Post Submitted",
          body: "An influencer submitted content for your review.",
          url: "/campaigns",
        },
        "campaign",
      )
      .catch(() => {
        /* non-critical */
      });
    this.notificationsService
      .createForUser({
        userId: String(invite.brandId),
        userRole: submissionOwner.role,
        title: "Post Submitted",
        body: "An influencer submitted content for your review.",
        url: "/campaigns",
      })
      .catch(() => {
        /* non-critical */
      });

    if (ENABLE_CAMPAIGN_WHATSAPP) {
      const submitterRole = this.normalizeRecipientRole(invite.recipientRole);
      Promise.all([
        this.campaignModel.findById(invite.campaignId).select("title").lean(),
        this.loadRecipientProfile(submitterRole, String(invite.influencerId)),
      ])
        .then(([submittedCampaign, recipient]: [any, any]) => {
          const frontendBase = (
            process.env.FRONTEND_URL || "https://trendstarz.in"
          ).replace(/\/$/, "");
          return this.whatsAppService.sendToUser(
            String(invite.brandId),
            submissionOwner.phoneNumber,
            submissionOwner.isMobileVerified,
            {
              name: "campaign_post_submitted_owner",
              bodyParams: postSubmittedOwnerTemplateParams({
                ownerName: submissionOwner.name,
                recipientName: recipient?.name || `A ${submitterRole}`,
                campaignTitle: submittedCampaign?.title || "your campaign",
                campaignUrl: `${frontendBase}/campaigns`,
              }),
            },
          );
        })
        .catch(() => {
          /* non-critical */
        });
    }

    return { success: true, submission };
  }

  async getSubmissionByInvite(inviteId: string, viewer?: { id: string; role: string }) {
    // The creator, the host and admins only (any logged-in user could read it).
    if (viewer) {
      const isAdmin = ["admin", "subadmin"].includes(String(viewer.role || "").toLowerCase());
      if (!isAdmin) {
        const invite: any = Types.ObjectId.isValid(inviteId)
          ? await this.inviteModel.findById(inviteId).select("brandId influencerId").lean()
          : null;
        if (!invite || ![String(invite.brandId), String(invite.influencerId)].includes(String(viewer.id))) {
          throw new NotFoundException("Submission not found");
        }
      }
    }
    const submission = await this.submissionModel
      .findOne({ inviteId })
      .populate("influencerId", "name username profileImages")
      .lean();
    return { success: true, submission };
  }

  async getSubmissionsByCampaign(campaignId: string, brandId: string) {
    // Verify brand owns campaign
    const campaign: any = await this.campaignModel.findById(campaignId).lean();
    if (!campaign) throw new NotFoundException("Campaign not found");
    if (String(campaign.brandId) !== brandId) {
      const brand = await this.brandModel
        .findById(brandId)
        .select("brandUsername")
        .lean();
      const brandUsername =
        brand && typeof brand === "object" && "brandUsername" in brand
          ? (brand as any).brandUsername
          : undefined;
      if (!brandUsername || String(campaign.brandId) !== brandUsername) {
        throw new BadRequestException("Not your campaign");
      }
    }
    const campaignIdAsString = String(campaignId);
    const query: any = {
      $or: [{ campaignId: campaignIdAsString }, { campaignId }],
    };
    if (Types.ObjectId.isValid(campaignIdAsString)) {
      query.$or.push({ campaignId: new Types.ObjectId(campaignIdAsString) });
    }

    const submissions = await this.submissionModel
      .find(query)
      .populate("influencerId", "name username profileImages socialMedia")
      .lean();
    return { success: true, submissions };
  }

  async setSubmissionAutoComplete(
    inviteId: string,
    brandId: string,
    enabled: boolean,
  ) {
    const invite = await this.inviteModel.findById(inviteId);
    if (!invite) throw new NotFoundException("Invite not found");

    const campaign: any = await this.campaignModel.findById(invite.campaignId);
    if (!campaign) throw new NotFoundException("Campaign not found");
    if (String(campaign.brandId) !== brandId) {
      const brand = await this.brandModel.findById(brandId).lean();
      const brandUsername =
        brand && typeof brand === "object" && "brandUsername" in brand
          ? (brand as any).brandUsername
          : undefined;
      if (!brandUsername || String(campaign.brandId) !== brandUsername) {
        throw new BadRequestException("Not your campaign");
      }
    }

    const submission = await this.submissionModel.findOne({ inviteId });
    if (!submission) throw new NotFoundException("Submission not found");
    if (String(submission.status || "").toLowerCase() !== "submitted") {
      throw new BadRequestException(
        "Auto-complete can only be changed while the post is under review.",
      );
    }

    submission.hostAutoCompleteEnabled = !!enabled;
    submission.hostAutoCompleteEnabledAt = enabled ? new Date() : null;
    await submission.save();

    const autoCompleteAt = submission.hostAutoCompleteEnabled
      ? this.getHostAutoCompleteAt(
          submission,
          await this.getSubmissionApprovalWaitHours(),
        )
      : null;

    return {
      success: true,
      submission,
      autoCompleteAt,
    };
  }

  async reviewSubmission(
    inviteId: string,
    brandId: string,
    action: "approve" | "dispute",
    feedback?: string,
    disputeReason?: string,
    disputeIssueReason?: string,
    disputeEvidenceUrl?: string,
  ) {
    const invite = await this.inviteModel.findById(inviteId);
    if (!invite) throw new NotFoundException("Invite not found");
    // Verify brand owns campaign
    const campaign: any = await this.campaignModel
      .findById(invite.campaignId)
      .lean();
    if (!campaign) throw new NotFoundException("Campaign not found");
    if (String(campaign.brandId) !== brandId) {
      const brand = await this.brandModel
        .findById(brandId)
        .select("brandUsername")
        .lean();
      const bUsername =
        brand && typeof brand === "object" && "brandUsername" in brand
          ? (brand as any).brandUsername
          : undefined;
      if (!bUsername || String(campaign.brandId) !== bUsername) {
        throw new BadRequestException("Not your campaign");
      }
    }

    const submission = await this.submissionModel.findOne({ inviteId });
    if (!submission) throw new NotFoundException("Submission not found");

    const now = new Date();
    // A host can flag an issue at any point during the review window — only
    // "approve" (Mark Completed) is gated behind the review-wait period. Once the
    // window ends the post is complete (the hourly job finishes it): no more issues.
    if (action === "dispute" && String(submission.status) === "submitted") {
      const windowEndsAt = this.reviewWindowEndsAt(
        submission,
        await this.getSubmissionApprovalWaitHours(),
        await this.getSubmissionAutoCompleteGraceHours(),
      );
      if (windowEndsAt && now.getTime() >= windowEndsAt.getTime()) {
        throw new BadRequestException(
          "The review window for this post has closed, so it's completed automatically. Contact TrendStarZ support if something is wrong.",
        );
      }
    }
    if (action === "approve") {
      const waitHours = await this.getSubmissionApprovalWaitHours();
      const submittedAtRaw =
        submission.submittedAt || submission.updatedAt || submission.createdAt;

      if (!submittedAtRaw) {
        throw new BadRequestException(
          `Review period active. Completion confirmation unlocks in ${waitHours} hours after influencer submission.`,
        );
      }

      const submittedAt = new Date(submittedAtRaw);
      const unlockAt = new Date(
        submittedAt.getTime() + waitHours * 60 * 60 * 1000,
      );
      if (
        Number.isNaN(submittedAt.getTime()) ||
        now.getTime() < unlockAt.getTime()
      ) {
        throw new BadRequestException(
          `Review period active. Completion confirmation unlocks ${waitHours} hours after submission. Unlocks at: ${unlockAt.toUTCString()}`,
        );
      }
      if (
        submission.hostAutoCompleteEnabled &&
        now.getTime() >= unlockAt.getTime()
      ) {
        await this.autoCompleteSubmission(submission, invite, now, {
          userId: brandId,
          userRole:
            String(campaign?.ownerType || "") === "photographer"
              ? "photographer"
              : "brand",
        });
        return { success: true, submission, autoCompleted: true };
      }
    }

    if (action === "approve") {
      submission.status = "approved";
      submission.brandFeedback = feedback || "";
      submission.reviewedAt = now;
      await submission.save();

      // Approving closes out any dangling plain report too — otherwise it'd be left
      // permanently open on a now-completed invite with nobody able to act on it.
      if (
        invite.reportedIssue?.reportedAt &&
        !invite.reportedIssue?.resolvedAt &&
        invite.status !== "disputed"
      ) {
        invite.reportedIssue.resolvedAt = now;
        invite.reportedIssue.reason =
          (invite.reportedIssue.reason || "") +
          `\n[system ${now.toISOString()}]: Auto-resolved: host approved the submission.`;
      }

      invite.status = "completed";
      invite.completedAt = new Date();
      await invite.save();
      void sendCampaignCompletedHostWhatsApp(this.campaignWhatsAppDeps(), invite._id);
      this.invalidateAttentionCache();

      await this.recordContentReviewed(
        "approved",
        invite,
        submission,
        {
          userId: brandId,
          userRole:
            String(campaign?.ownerType || "") === "photographer"
              ? "photographer"
              : "brand",
        },
        "owner_review",
        now,
      );

      const txs = await this.campaignTransactionModel.find({
        inviteId: idIn(invite._id),
      });
      for (const tx of txs) {
        tx.workStatus = "approved";
        tx.payoutStatus =
          tx.collectionStatus === "verified" ? "processing" : "pending";
        await tx.save();
      }

      // Notify influencer
      try {
        // Post approved emails are disabled by product request.
        // Push notification — payout now processing
        this.pushService
          .sendToUser(
            String(invite.influencerId),
            {
              title: "Post Approved! 🎉",
              body: `Your post for "${campaign.title || "the campaign"}" was approved. Payout is being processed.`,
              url: "/influencer-dashboard",
            },
            "campaign",
          )
          .catch(() => {
            /* non-critical */
          });
        this.notificationsService
          .createForUser({
            userId: String(invite.influencerId),
            userRole: "influencer",
            title: "Post Approved",
            body: `Your post for "${campaign.title || "the campaign"}" was approved.`,
            url: "/influencer-dashboard",
          })
          .catch(() => {
            /* non-critical */
          });
      } catch (e) {
        console.error("Failed to send approval notification:", e);
      }
      void this.notifySubmissionReviewWhatsApp(invite, campaign.title, "approved");
    } else {
      // Only one resubmission is allowed (see submitPost). A second dispute after that
      // resubmission is a "final rejection" — auto-escalate straight to admin instead of
      // reopening the influencer's 12h respond-or-resubmit window.
      const isFinalRejection = (submission.resubmissionCount || 0) >= 1;

      let issueReason = "";
      let issueDescription = "";
      let evidenceUrl = "";
      if (isFinalRejection) {
        issueReason = String(disputeIssueReason || "").trim();
        issueDescription = String(
          feedback || disputeReason || "Resubmission rejected",
        ).trim();
        evidenceUrl = String(disputeEvidenceUrl || "").trim();
      } else {
        const allowedIssueReasons = new Set([
          "Missing hashtag",
          "Missing mention",
          "Wrong platform",
          "Wrong content type",
          "Content removed",
          "Wrong account",
          "Missed posting deadline",
          "Other",
        ]);
        issueReason = String(disputeIssueReason || "").trim();
        issueDescription = String(disputeReason || "").trim();
        evidenceUrl = String(disputeEvidenceUrl || "").trim();
        if (!allowedIssueReasons.has(issueReason)) {
          throw new BadRequestException("Issue reason is required");
        }
        if (issueDescription.length < 20) {
          throw new BadRequestException(
            "Issue description must be at least 20 characters",
          );
        }
      }

      submission.status = "disputed";
      submission.disputeIssueReason = issueReason;
      submission.disputeReason = issueDescription;
      submission.disputeEvidenceUrl = evidenceUrl;
      submission.brandFeedback = feedback || "";
      submission.reviewedAt = now;
      await submission.save();

      invite.status = "disputed";
      // Mirror the dispute onto `reportedIssue` too, so this flow lines up with the plain
      // "report an issue" flow for admin listing/resolving (both key off reportedIssue).
      invite.reportedIssue = {
        reason: issueReason
          ? `${issueReason} — ${issueDescription}`
          : issueDescription,
        reportedAt: now,
        // Final rejections skip the influencer's response window entirely — straight to admin.
        adminReviewRequestedAt: isFinalRejection ? now : undefined,
      };
      await invite.save();

      const resubmissionCount = Number(submission.resubmissionCount || 0);
      await this.platformEvents.record({
        eventType: "content_disputed",
        timestamp: now,
        userId: brandId,
        userRole:
          String(campaign?.ownerType || "") === "photographer"
            ? "photographer"
            : "brand",
        ...this.inviteEventRefs(invite),
        platform: submission?.postPlatform || invite.selectedPlatform || null,
        metadata: {
          submissionId: String(submission._id || ""),
          // Fixed list chosen by the owner (e.g. "Missing hashtag"); the free-text description is not copied.
          issueReason: issueReason || null,
          isFinalRejection,
          escalatedToAdmin: isFinalRejection,
          resubmissionCount,
        },
        // A submission can be disputed once, and its single resubmission once more.
        dedupeKey: `content_disputed:${String(invite._id)}:${resubmissionCount}`,
      });

      // Freeze the payout — admin must resolve before money moves.
      // workStatus: 'disputed' signals the issue; payoutStatus: 'frozen' holds funds.
      await this.campaignTransactionModel.updateMany(
        { inviteId: idIn(invite._id) },
        {
          $set: {
            workStatus: "disputed",
            payoutStatus: "frozen",
            disputeStatus: "open",
            disputeIssueReason: issueReason,
            disputeReason: issueDescription,
            disputeEvidenceUrl: evidenceUrl,
            disputedByRole: "brand",
            disputedAt: new Date(),
          },
        },
      );

      this.pushService
        .sendToUser(
          String(invite.influencerId),
          {
            title: "Submission Disputed",
            body: `Your submission for "${campaign.title || "the campaign"}" was marked disputed by brand.`,
            url: "/influencer-dashboard",
          },
          "campaign",
        )
        .catch(() => {
          /* non-critical */
        });
      this.notificationsService
        .createForUser({
          userId: String(invite.influencerId),
          userRole: "influencer",
          title: "Submission Disputed",
          body: `Your submission for "${campaign.title || "the campaign"}" was marked disputed by brand.`,
          url: "/influencer-dashboard",
        })
        .catch(() => {
          /* non-critical */
        });
      void this.notifySubmissionReviewWhatsApp(
        invite,
        campaign.title,
        isFinalRejection ? "under_review" : "changes_requested",
        issueReason,
      );
    }

    return { success: true, submission };
  }

  async updateSubmissionStats(
    inviteId: string,
    influencerId: string,
    stats: {
      viewsCount?: number;
      likesCount?: number;
      commentsCount?: number;
      sharesCount?: number;
      reachCount?: number;
      insightsScreenshotUrl?: string;
    },
  ) {
    const invite = (await this.inviteModel.findById(inviteId).lean()) as any;
    if (!invite) throw new NotFoundException("Invite not found");
    if (String(invite.influencerId) !== influencerId) {
      throw new BadRequestException("Not your invite");
    }
    const submission = await this.submissionModel.findOne({ inviteId });
    if (!submission) throw new NotFoundException("Submission not found");

    Object.assign(submission, stats);
    submission.engagementRate = computeEngagementRate({
      ...submission.toObject(),
      ...stats,
    });
    await submission.save();
    return { success: true, submission };
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Admin oversight queue (disputed invites)
  // ─────────────────────────────────────────────────────────────────────────

  /** Admin: list disputed invites (open by default; pass status='all' or 'resolved'). */
  async adminListDisputes(opts: { status?: string; limit?: number } = {}) {
    const limit = Math.min(Math.max(opts.limit ?? 100, 1), 500);
    let filter: any = {};
    if (opts.status === "resolved") {
      filter["reportedIssue.resolvedAt"] = { $ne: null };
    } else if (opts.status === "all") {
      filter["reportedIssue.reportedAt"] = { $ne: null };
    } else {
      // default: open — reportedIssue-driven, so a plain "report" (which no longer
      // changes invite.status) still shows up here; plus any invite still 'disputed'.
      filter = this.adminOpenDisputeFilter();
    }

    const rawInvites = await this.inviteModel
      .find(filter)
      .sort({ "reportedIssue.reportedAt": -1, updatedAt: -1 })
      .limit(limit)
      .lean();

    if (!rawInvites.length) return { invites: [] };

    const invites = await this.attachLatestSubmissions(rawInvites);

    const campaignIds = [
      ...new Set(invites.map((i) => String(i.campaignId)).filter(Boolean)),
    ];
    const brandIds = [
      ...new Set(invites.map((i) => String(i.brandId)).filter(Boolean)),
    ];
    const influencerIds = [
      ...new Set(invites.map((i) => String(i.influencerId)).filter(Boolean)),
    ];

    const [campaigns, brands, photographers, influencers] = await Promise.all([
      this.campaignModel
        .find({ _id: { $in: campaignIds } })
        .select("title campaignType ownerType campaignNumber")
        .lean(),
      this.brandModel
        .find({ _id: { $in: brandIds } })
        .select("brandName email")
        .lean(),
      this.photographerModel
        .find({ _id: { $in: brandIds } })
        .select("name email")
        .lean(),
      this.influencerModel
        .find({ _id: { $in: influencerIds } })
        .select("name email")
        .lean(),
    ]);

    const cMap = new Map(campaigns.map((c: any) => [String(c._id), c]));
    const bMap = new Map(
      brands.map((b: any) => [
        String(b._id),
        { _id: b._id, name: b.brandName, email: b.email },
      ]),
    );
    const pMap = new Map(photographers.map((p: any) => [String(p._id), p]));
    const iMap = new Map(influencers.map((i: any) => [String(i._id), i]));

    return {
      invites: invites.map((inv: any) => ({
        ...inv,
        campaign: cMap.get(String(inv.campaignId)) || null,
        brand:
          bMap.get(String(inv.brandId)) ||
          pMap.get(String(inv.brandId)) ||
          null,
        influencer: iMap.get(String(inv.influencerId)) || null,
      })),
    };
  }

  /**
   * The single place that resolves a dispute's outcome, keeping the invite, its submission,
   * and every CampaignTransaction row consistent. Used by admin resolution, influencer-initiated
   * withdrawal, and the auto-cancel cron — so no matter who/what resolves a dispute, all three
   * documents move together (previously only the invite was ever updated).
   */
  private async finalizeDisputeOutcome(
    inviteId: string,
    outcome: "pay_influencer" | "refund_host",
    opts: {
      resolvedBy: "admin" | "influencer" | "system";
      note?: string;
      adminId?: string;
    } = {
      resolvedBy: "admin",
    },
  ) {
    const invite = await this.inviteModel.findById(inviteId);
    if (!invite) throw new NotFoundException("Invite not found");
    // Idempotent/race-safe: if another call already resolved this (e.g. the cron and an
    // influencer action landing at the same time), no-op rather than double-resolving.
    // Also accepts a plain report-only invite (status never changed, but it has an open
    // reportedIssue) — admin can resolve those via the same "completed"/"withdrawn" buttons.
    const hasOpenReport =
      !!invite.reportedIssue?.reportedAt && !invite.reportedIssue?.resolvedAt;
    if (invite.status !== "disputed" && !hasOpenReport) {
      return { success: true, status: invite.status, skipped: true };
    }
    if (
      invite.reportedIssue?.category === "offplatform" &&
      opts.resolvedBy === "admin" &&
      !String(opts.note || "").trim()
    ) {
      throw new BadRequestException(
        "This report is about skipping the post / dealing outside TrendStarZ. Write what you checked and decided before resolving it.",
      );
    }

    const now = new Date();
    const previousStatus = invite.status;
    // A "disputed" invite whose report was closed without an outcome still needs
    // one (else its money is stuck): guard on the resolvedAt as read, not on null.
    const previousResolvedAt = invite.reportedIssue?.resolvedAt ?? null;
    invite.status = outcome === "pay_influencer" ? "completed" : "withdrawn";
    if (outcome === "pay_influencer") {
      invite.completedAt = now;
    } else if (!invite.withdrawnAt) {
      invite.withdrawnAt = now;
    }
    if (!invite.reportedIssue) {
      invite.reportedIssue = {
        reason: "",
        reportedAt: invite.updatedAt || now,
      };
    }
    invite.reportedIssue.resolvedAt = now;
    if (opts.note) {
      invite.reportedIssue.reason =
        (invite.reportedIssue.reason || "") +
        `\n[${opts.resolvedBy} ${now.toISOString()}]: ${opts.note}`;
    }
    invite.updatedAt = now;
    // Guarded on what was read: if an admin, the creator and the hourly job resolve it
    // at the same moment, only the first lands — the others change no money.
    invite.$where = {
      status: previousStatus,
      "reportedIssue.resolvedAt": previousResolvedAt,
    };
    try {
      await invite.save();
    } catch (err: any) {
      if (err?.name === "DocumentNotFoundError") {
        return { success: true, status: "changed", skipped: true };
      }
      throw err;
    }

    const disputeActor: { userId?: unknown; userRole: PlatformEventActorRole } =
      {
        userRole:
          opts.resolvedBy === "admin"
            ? "admin"
            : opts.resolvedBy === "influencer"
              ? this.normalizeRecipientRole(invite?.recipientRole)
              : "system",
        userId:
          opts.resolvedBy === "influencer" ? invite.influencerId : undefined,
      };
    if (outcome === "refund_host" && previousStatus !== "withdrawn") {
      await this.recordInviteWithdrawn(
        invite,
        "dispute_refund",
        disputeActor,
        previousStatus,
        invite.withdrawnAt || now,
      );
    }

    const submission = await this.submissionModel.findOne({ inviteId });
    if (submission) {
      submission.status =
        outcome === "pay_influencer" ? "approved" : "rejected";
      submission.reviewedAt = now;
      await submission.save();

      // Only when there actually was content — a plain "not yet posted" report
      // resolved in the host's favour has no submission to reject.
      await this.recordContentReviewed(
        outcome === "pay_influencer" ? "approved" : "rejected",
        invite,
        submission,
        disputeActor,
        `dispute_${opts.resolvedBy}`,
        now,
      );
    }

    const refundActor: RefundActor =
      opts.resolvedBy === "admin"
        ? { by: opts.adminId, byRole: "admin" }
        : opts.resolvedBy === "influencer"
          ? { by: invite.influencerId, byRole: "creator" }
          : { byRole: "system" };
    if (outcome === "pay_influencer") {
      // Never pays a creator whose host was already refunded — that opens a settlement.
      const released = await releaseToCreator(
        this.campaignTransactionModel,
        invite._id,
        now,
        refundActor,
        String(opts.note || "Dispute resolved for the creator."),
      );
      await this.afterDeliveryVerified(invite, released);
    } else {
      // Guard against ever downgrading a transaction that's already been paid out via the
      // separate payments-payouts dispute-resolution surface.
      await this.campaignTransactionModel.updateMany(
        {
          inviteId: idIn(invite._id),
          payoutStatus: { $ne: "paid" },
        },
        {
          $set: {
            payoutStatus: "skipped",
            workStatus: "disputed",
            disputeStatus: "resolved",
            resolveOutcome: "refund_to_brand",
            resolvedAt: now,
          },
        },
      );
      // An admin decision is the approval → owed now. A creator giving up the dispute or
      // the no-response timer → the normal 7-day hold (the creator may still post late).
      await this.startRefund(
        invite,
        now,
        opts.resolvedBy === "admin" ? "owed" : "hold",
        refundActor,
        opts.resolvedBy === "admin"
          ? `Admin resolved the dispute for the host. ${String(opts.note || "").trim()}`.trim()
          : opts.resolvedBy === "influencer"
            ? "Creator withdrew from the dispute."
            : String(opts.note || "Dispute closed with no creator response."),
      );
    }

    this.invalidateAttentionCache();

    const title =
      outcome === "pay_influencer"
        ? "Dispute Resolved — Payout Released"
        : "Dispute Resolved — Participation Cancelled";
    const body =
      outcome === "pay_influencer"
        ? "Your dispute was resolved in your favor. Payout is being processed."
        : "This campaign has been cancelled. No payout will be made for this submission.";
    this.pushService
      .sendToUser(
        String(invite.influencerId),
        { title, body, url: "/influencer-dashboard" },
        "campaign",
      )
      .catch(() => {
        /* non-critical */
      });
    this.notificationsService
      .createForUser({
        userId: String(invite.influencerId),
        userRole: "influencer",
        title,
        body,
        url: "/influencer-dashboard",
      })
      .catch(() => {
        /* non-critical */
      });

    return { success: true, status: invite.status };
  }

  /** Admin: mark a dispute resolved with optional note + outcome status. */
  async adminResolveDispute(
    inviteId: string,
    body: {
      outcome?: "completed" | "withdrawn" | "disputed";
      note?: string;
    } = {},
    adminId?: string,
  ) {
    if (body.outcome === "completed") {
      return this.finalizeDisputeOutcome(inviteId, "pay_influencer", {
        resolvedBy: "admin",
        note: body.note,
        adminId,
      });
    }
    if (body.outcome === "withdrawn") {
      return this.finalizeDisputeOutcome(inviteId, "refund_host", {
        resolvedBy: "admin",
        note: body.note,
        adminId,
      });
    }

    // outcome === 'disputed' (close-without-outcome): pure invite-side note append, no
    // payout/submission change — the dispute stays open pending a real decision later.
    const invite = await this.inviteModel.findById(inviteId);
    if (!invite) throw new NotFoundException("Invite not found");
    // Some disputes predate mirroring onto `reportedIssue` (e.g. ones raised via the
    // submission-review dispute flow) — fall back to the invite's own disputed status.
    if (!invite.reportedIssue?.reportedAt && invite.status !== "disputed") {
      throw new BadRequestException("Invite has no reported issue.");
    }
    if (
      invite.reportedIssue?.category === "offplatform" &&
      !String(body.note || "").trim()
    ) {
      throw new BadRequestException(
        "This report is about skipping the post / dealing outside TrendStarZ. Write what you checked and decided before closing it.",
      );
    }
    // A disputed collaboration with collected money must end in "completed" (pay
    // the creator) or "withdrawn" (refund the host). Closing it without an outcome
    // left ₹1,000 untouched for months (found 2026-10-25).
    if (invite.status === "disputed" && (await this.hasHeldMoney(invite._id))) {
      throw new BadRequestException(
        "Money is held for this campaign. Choose 'Resolve as completed' (pay the creator) or 'Resolve as withdrawn' (refund the host).",
      );
    }
    if (!invite.reportedIssue) {
      invite.reportedIssue = {
        reason: "",
        reportedAt: invite.updatedAt || new Date(),
      };
    }
    // Matches the pre-refactor behavior: "Close (keep disputed)" removes it from the open
    // queue (resolvedAt set) without deciding a payout outcome — status stays 'disputed'.
    invite.reportedIssue.resolvedAt = new Date();
    if (body.note) {
      invite.reportedIssue.reason =
        (invite.reportedIssue.reason || "") +
        `\n[admin ${new Date().toISOString()}]: ${body.note}`;
    }
    invite.updatedAt = new Date();
    await invite.save();
    return { success: true, status: invite.status };
  }

  /** Admin: bulk-resolve multiple disputes with the same outcome/note. */
  async adminBulkResolveDisputes(
    inviteIds: string[],
    body: {
      outcome?: "completed" | "withdrawn" | "disputed";
      note?: string;
    } = {},
  ): Promise<{ success: boolean; resolved: number; skipped: number }> {
    if (!Array.isArray(inviteIds) || inviteIds.length === 0) {
      return { success: true, resolved: 0, skipped: 0 };
    }
    let resolved = 0;
    let skipped = 0;
    for (const id of inviteIds) {
      try {
        await this.adminResolveDispute(id, body);
        resolved += 1;
      } catch {
        skipped += 1;
      }
    }
    this.invalidateAttentionCache();
    return { success: true, resolved, skipped };
  }

  /** Influencer: bail out of a disputed collab. No payment, host is marked refunded. No admin needed. */
  async withdrawFromDispute(inviteId: string, influencerId: string) {
    const invite = (await this.inviteModel.findById(inviteId).lean()) as any;
    if (!invite) throw new NotFoundException("Invite not found");
    if (String(invite.influencerId) !== influencerId) {
      throw new BadRequestException("Not your invite");
    }
    if (invite.status !== "disputed") {
      throw new BadRequestException("This invite is not currently disputed.");
    }
    return this.finalizeDisputeOutcome(inviteId, "refund_host", {
      resolvedBy: "influencer",
    });
  }

  /** Influencer: contest the dispute itself — escalates to admin and pauses the auto-cancel timer. */
  async requestAdminReviewForDispute(inviteId: string, influencerId: string) {
    const invite = await this.inviteModel.findById(inviteId);
    if (!invite) throw new NotFoundException("Invite not found");
    if (String(invite.influencerId) !== influencerId) {
      throw new BadRequestException("Not your invite");
    }
    if (invite.status !== "disputed") {
      throw new BadRequestException("This invite is not currently disputed.");
    }
    if (!invite.reportedIssue) {
      invite.reportedIssue = { reason: "", reportedAt: new Date() };
    }
    invite.reportedIssue.adminReviewRequestedAt = new Date();
    invite.updatedAt = new Date();
    await invite.save();
    this.invalidateAttentionCache();
    return { success: true, status: invite.status };
  }

  /** Auto-cancel disputes the influencer never responded to within the configured window. */
  async autoCancelExpiredDisputes(): Promise<{
    success: boolean;
    autoCancelledCount: number;
  }> {
    const waitHours = await this.getDisputeResponseWaitHours();
    const cutoff = new Date(Date.now() - waitHours * 60 * 60 * 1000);

    const candidates = await this.inviteModel
      .find({
        status: "disputed",
        "reportedIssue.resolvedAt": { $in: [null, undefined] },
        "reportedIssue.adminReviewRequestedAt": { $in: [null, undefined] },
        "reportedIssue.reportedAt": { $lte: cutoff },
      })
      .select("_id")
      .lean();

    let autoCancelledCount = 0;
    for (const candidate of candidates) {
      // Re-fetch and re-verify per item — protects against a withdraw/admin-review-request
      // call landing between the bulk find above and this loop iteration.
      const invite = await this.inviteModel.findById(candidate._id);
      if (!invite) continue;
      if (invite.status !== "disputed") continue;
      if (invite.reportedIssue?.resolvedAt) continue;
      if (invite.reportedIssue?.adminReviewRequestedAt) continue;
      const reportedAt = invite.reportedIssue?.reportedAt;
      if (!reportedAt || new Date(reportedAt).getTime() > cutoff.getTime())
        continue;

      await this.finalizeDisputeOutcome(String(invite._id), "refund_host", {
        resolvedBy: "system",
        note: `Auto-cancelled: no response within ${waitHours} hours.`,
      });
      autoCancelledCount += 1;
    }

    return { success: true, autoCancelledCount };
  }

  @Cron(CronExpression.EVERY_HOUR)
  @SingleInstance()
  async autoCancelExpiredDisputesCron() {
    try {
      await this.autoCancelExpiredDisputes();
    } catch (e) {
      console.error("autoCancelExpiredDisputesCron failed:", e);
    }
  }

  /**
   * The payer's money for this invite may be due back (no post was made). "hold" = the
   * automatic 7-day hold (the creator may still submit a late post for review); "owed" =
   * a person approved the refund. The host is told it is under review — never promised.
   */
  private async startRefund(
    invite: any,
    now: Date,
    mode: "hold" | "owed",
    actor: RefundActor,
    reason: string,
  ): Promise<any[]> {
    let rows: any[] = [];
    try {
      rows =
        mode === "hold"
          ? await holdRefunds(
              this.campaignTransactionModel,
              invite._id,
              now,
              actor,
              reason,
            )
          : await markRefundsOwed(
              this.campaignTransactionModel,
              invite._id,
              now,
              actor,
              reason,
            );
    } catch (err: any) {
      this.logger.error(
        `startRefund(${mode}) failed for invite ${String(invite?._id)}: ${err?.message || err}`,
      );
      return [];
    }
    if (!rows.length) return rows;
    if (mode === "hold") await this.setFinancialCaseOpen(invite._id, true);
    const campaign = await this.safeFindById(
      this.campaignModel,
      String(invite.campaignId),
      "title",
    );
    const campaignTitle = String(campaign?.title || "your campaign");
    for (const tx of rows) {
      const notice =
        mode === "hold"
          ? refundOnHoldNotice(tx, campaignTitle)
          : {
              title: "Refund approved",
              body: `TrendStarZ approved a refund of ${formatRupees(
                Number(tx?.payerTotal || 0),
              )} for "${campaignTitle}". You will be notified with the UTR once it is sent.`,
            };
      notifyPayer(
        {
          pushService: this.pushService,
          notificationsService: this.notificationsService,
        },
        tx,
        notice.title,
        notice.body,
      );
    }
    return rows;
  }

  /** After a creator's delivery is verified: settlement notices + contact-case flag. */
  private async afterDeliveryVerified(
    invite: any,
    result: { released: any[]; settlement: any[] },
  ) {
    // Fee credit given for a refund that turned out wrong is taken back: unused credit is
    // reversed; credit already spent is added to what the host must repay.
    for (const tx of result.settlement) {
      const status = tx?.feeCredit?.status;
      if (status === "needs_review") {
        await this.campaignTransactionModel.updateOne(
          { _id: tx._id, "feeCredit.status": "needs_review" },
          {
            $set: {
              "feeCredit.status": "withheld",
              "feeCredit.note": "Post verified after refund",
            },
          },
        );
        continue;
      }
      if (status !== "issued") continue;
      // Claim first: of two overlapping calls only one reverses and charges the host.
      const claimed = await this.campaignTransactionModel
        .findOneAndUpdate(
          { _id: tx._id, "feeCredit.status": "issued" },
          { $set: { "feeCredit.status": "reversed" } },
          { new: true },
        )
        .lean();
      if (!claimed) continue;
      const { alreadyUsed } = await reverseIssuedCredit(
        this.creditModel,
        String(tx._id),
        "system",
        "Post verified after the refund — fee credit taken back",
      );
      const updated: any =
        alreadyUsed > 0
          ? await this.campaignTransactionModel
              .findOneAndUpdate(
                { _id: tx._id },
                { $inc: { "settlement.amount": alreadyUsed } },
                { new: true },
              )
              .lean()
          : claimed;
      if (updated) tx.settlement = updated.settlement;
    }
    await this.setFinancialCaseOpen(invite._id, result.settlement.length > 0);
    if (!result.settlement.length && !result.released.length) return;
    const campaign = await this.safeFindById(
      this.campaignModel,
      String(invite.campaignId),
      "title",
    );
    const campaignTitle = String(campaign?.title || "your campaign");
    const deps = {
      pushService: this.pushService,
      notificationsService: this.notificationsService,
    };
    for (const tx of result.settlement) {
      notifyPayer(
        deps,
        tx,
        "Repayment needed",
        `TrendStarZ verified the creator's post for "${campaignTitle}" after your refund was sent. Please repay ${formatRupees(
          Number(tx?.settlement?.amount || 0),
        )} so the creator can be paid. Contact TrendStarZ support for payment details.`,
      );
    }
    for (const tx of result.released) {
      if (tx?.refundStatus !== "cancelled") continue;
      notifyPayer(
        deps,
        tx,
        "Post verified — no refund",
        `TrendStarZ verified the creator's post for "${campaignTitle}". The refund under review is cancelled and the creator will be paid.`,
      );
    }
  }

  /**
   * Closes out an invite that never got a submission — same "no real payout" convention as
   * `finalizeDisputeOutcome`'s refund_host outcome, but for invites that were never disputed
   * (source status is accepted/payment_confirmed/working, not disputed).
   */
  async expireUnsubmittedInvite(
    inviteId: string,
    reason: string,
    opts: {
      withdrawnReason?: InviteWithdrawnReason;
      actor?: { userId?: unknown; userRole: PlatformEventActorRole };
    } = {},
  ) {
    const invite = await this.inviteModel.findById(inviteId);
    if (!invite) return { success: true, skipped: true };
    // Race guard: someone may have just submitted, disputed, or otherwise moved this invite
    // forward between when it was selected as a candidate and now.
    if (!["accepted", "payment_confirmed", "working"].includes(invite.status)) {
      return { success: true, status: invite.status, skipped: true };
    }
    // An open host report (e.g. "not yet posted") blocks auto-expiry — it needs a human
    // decision via the admin Disputes page, not a silent automatic withdrawal.
    if (invite.reportedIssue?.reportedAt && !invite.reportedIssue?.resolvedAt) {
      return { success: true, status: invite.status, skipped: true };
    }
    // A pending cancel/pause request waits for the admin's decision (deadline unchanged).
    if (
      invite.cancelRequest?.status === "pending" &&
      opts.actor?.userRole !== "admin"
    ) {
      return { success: true, status: invite.status, skipped: true };
    }

    const now = new Date();
    const previousStatus = invite.status;
    invite.status = "withdrawn";
    if (!invite.withdrawnAt) invite.withdrawnAt = now;
    invite.withdrawnReason = reason;
    // "expired_unsubmitted" keeps holding the creator's monthly slot (creator-monthly-slots.util).
    invite.withdrawnReasonCode = opts.withdrawnReason ?? "expired_unsubmitted";
    invite.updatedAt = now;
    // Only if still in the state just read: a creator who submitted at the same
    // moment wins, and their invite is never closed (nor the host refunded).
    invite.$where = { status: previousStatus };
    try {
      await invite.save();
    } catch (err: any) {
      if (err?.name === "DocumentNotFoundError") {
        return { success: true, status: "changed", skipped: true };
      }
      throw err;
    }
    await this.recordInviteWithdrawn(
      invite,
      opts.withdrawnReason ?? "expired_unsubmitted",
      opts.actor ?? { userRole: "system" },
      previousStatus,
      invite.withdrawnAt,
    );

    await this.campaignTransactionModel.updateMany(
      {
        inviteId: idIn(invite._id),
        payoutStatus: { $ne: "paid" },
      },
      {
        $set: {
          payoutStatus: "skipped",
          workStatus: "disputed",
          disputeStatus: "resolved",
          resolveOutcome: "refund_to_brand",
          resolvedAt: now,
        },
      },
    );
    const byAdmin = opts.actor?.userRole === "admin";
    if (!byAdmin) {
      // A no-post closure (counts in the creator's completion record unless excused).
      await this.campaignTransactionModel.updateMany(
        { inviteId: idIn(invite._id), payoutStatus: { $ne: "paid" } },
        { $set: { noPostClosure: true } },
      );
    }
    const held = await this.startRefund(
      invite,
      now,
      byAdmin ? "owed" : "hold",
      byAdmin
        ? { by: opts.actor?.userId, byRole: "admin" }
        : { byRole: "system" },
      reason,
    );

    this.invalidateAttentionCache();

    const title = "Participation Closed";
    const holdUntil = held[0]?.refundHoldUntil
      ? new Date(held[0].refundHoldUntil)
      : null;
    const body =
      !byAdmin && holdUntil
        ? `${reason} If you already published the post, submit the link by ${holdUntil.toLocaleDateString(
            "en-IN",
            { day: "numeric", month: "short", timeZone: "Asia/Kolkata" },
          )} for review — TrendStarZ will verify it before any payout.`
        : `${reason} No payout will be made for this campaign.`;
    this.pushService
      .sendToUser(
        String(invite.influencerId),
        { title, body, url: "/influencer-dashboard" },
        "campaign",
      )
      .catch(() => {
        /* non-critical */
      });
    this.notificationsService
      .createForUser({
        userId: String(invite.influencerId),
        userRole: "influencer",
        title,
        body,
        url: "/influencer-dashboard",
      })
      .catch(() => {
        /* non-critical */
      });

    return { success: true, status: invite.status };
  }

  /**
   * Closes out an invite that was never accepted (still pending/invited/counter_sent) once
   * its campaign ends. Reuses 'withdrawn' — same "system closed this out, no fault, no
   * payout" bucket as expireUnsubmittedInvite — since no acceptance ever happened, there's
   * never a CampaignTransaction row to sync here.
   */
  async expireNeverAcceptedInvite(inviteId: string, reason: string) {
    const invite = await this.inviteModel.findById(inviteId);
    if (!invite) return { success: true, skipped: true };
    if (!["pending", "invited", "counter_sent"].includes(invite.status)) {
      return { success: true, status: invite.status, skipped: true };
    }

    const now = new Date();
    const previousStatus = invite.status;
    invite.status = "withdrawn";
    if (!invite.withdrawnAt) invite.withdrawnAt = now;
    invite.withdrawnReason = reason;
    invite.updatedAt = now;
    await invite.save();
    await this.recordInviteWithdrawn(
      invite,
      "expired_never_accepted",
      { userRole: "system" },
      previousStatus,
      invite.withdrawnAt,
    );

    this.invalidateAttentionCache();

    const title = "Invite Closed";
    const body = reason;
    this.pushService
      .sendToUser(
        String(invite.influencerId),
        { title, body, url: "/influencer-dashboard" },
        "campaign",
      )
      .catch(() => {
        /* non-critical */
      });
    this.notificationsService
      .createForUser({
        userId: String(invite.influencerId),
        userRole: "influencer",
        title,
        body,
        url: "/influencer-dashboard",
      })
      .catch(() => {
        /* non-critical */
      });

    return { success: true, status: invite.status };
  }

  /** Closes out every not-yet-submitted invite for a campaign — called when a host ends it. */
  async expireUnsubmittedInvitesForCampaign(
    campaignId: string,
    reason: string,
  ) {
    const candidates = await this.inviteModel
      .find({
        campaignId: idIn(campaignId),
        status: { $in: ["accepted", "payment_confirmed", "working"] },
      })
      .select("_id status paymentConfirmedAt productFulfillment platformFeeDue platformFeePaidAt postDateAdjusted selectedPostDate")
      .lean();
    const campaign: any = candidates.length
      ? await this.campaignModel
          .findById(campaignId)
          .select("campaignType productShippingRequired")
          .lean()
      : null;
    for (const candidate of candidates) {
      // The host never confirmed (paid the platform fee): no penalty for the creator.
      if (awaitingPlatformFee(candidate)) {
        await this.expireUnsubmittedInvite(
          String(candidate._id),
          "The campaign ended before the host confirmed you.",
          { withdrawnReason: "platform_fee_unpaid" },
        );
        continue;
      }
      // Paid collab the host never paid for: the creator couldn't start — no penalty.
      if (
        String(campaign?.campaignType || "") === "paid_collab" &&
        !candidate.paymentConfirmedAt &&
        (candidate as any).status === "accepted"
      ) {
        await this.expireUnsubmittedInvite(
          String(candidate._id),
          "The campaign ended before the host paid.",
          { withdrawnReason: "host_ended_unpaid" },
        );
        continue;
      }
      // The host never delivered the product: close it without counting against the creator.
      if (this.awaitingProductDelivery(campaign, candidate)) {
        const shipped = !!(candidate as any).productFulfillment?.shippedAt;
        await this.expireUnsubmittedInvite(
          String(candidate._id),
          shipped
            ? "Campaign ended before the product was delivered."
            : "Campaign ended — the host never shipped the product.",
          { withdrawnReason: shipped ? "product_not_delivered" : "host_not_shipped" },
        );
        await this.inviteModel.updateOne(
          { _id: candidate._id },
          { $set: { deliveryOutcome: shipped ? "not_received" : "host_not_shipped" } },
        );
        continue;
      }
      // Location visit the host never checked in nor marked a no-show: no penalty.
      if (String(campaign?.campaignType || "") === "invite_location") {
        await this.expireUnsubmittedInvite(
          String(candidate._id),
          "Campaign ended — the host didn't confirm the visit.",
          { withdrawnReason: "visit_not_confirmed" },
        );
        continue;
      }
      // Delivered late (host shipped late / too little time left): no penalty.
      if (CampaignInvitesService.lateDeliveryExcusesCreator(candidate)) {
        await this.expireUnsubmittedInvite(
          String(candidate._id),
          "Campaign ended — the product arrived late, so this doesn't count against the creator.",
          { withdrawnReason: "late_delivery" },
        );
        continue;
      }
      await this.expireUnsubmittedInvite(String(candidate._id), reason);
    }

    const neverAcceptedCandidates = await this.inviteModel
      .find({
        campaignId: idIn(campaignId),
        status: { $in: ["pending", "invited", "counter_sent"] },
      })
      .select("_id")
      .lean();
    for (const candidate of neverAcceptedCandidates) {
      await this.expireNeverAcceptedInvite(
        String(candidate._id),
        "Campaign ended before this invite was accepted.",
      );
    }

    return {
      success: true,
      expiredCount: candidates.length,
      neverAcceptedExpiredCount: neverAcceptedCandidates.length,
    };
  }

  /** Auto-expire invites whose posting deadline (+ any grace period) passed with no submission. */
  async autoExpireUnsubmittedInvites(): Promise<{
    success: boolean;
    autoExpiredCount: number;
  }> {
    const candidates = await this.inviteModel
      .find({
        status: { $in: ["accepted", "payment_confirmed", "working"] },
        selectedPostDate: { $ne: null },
        $nor: [this.openReportFilter()],
      })
      .select("_id campaignId")
      .lean();
    const graceHours = candidates.length
      ? await this.getPaidSubmitGraceHours()
      : 0;

    let autoExpiredCount = 0;
    for (const candidate of candidates) {
      // Re-fetch invite + campaign fresh — protects against a submission/dispute/campaign-end
      // landing between the bulk find above and this loop iteration.
      const invite = await this.inviteModel.findById(candidate._id);
      if (!invite) continue;
      if (!["accepted", "payment_confirmed", "working"].includes(invite.status))
        continue;
      if (!invite.selectedPostDate) continue;
      if (invite.reportedIssue?.reportedAt && !invite.reportedIssue?.resolvedAt)
        continue;
      const campaign: any = await this.campaignModel
        .findById(invite.campaignId)
        .select("postingDeadlineMode campaignType productShippingRequired")
        .lean();
      if (!campaign) continue;
      // Location visits have no posting deadline (the host checks in or marks a no-show).
      if (campaign.campaignType === "invite_location") continue;
      // Barter: no posting deadline until the host has delivered the product,
      // or (fee campaigns) until the host has confirmed the collaboration.
      if (this.awaitingProductDelivery(campaign, invite)) continue;
      if (awaitingPlatformFee(invite)) continue;
      const deadline = this.computeGraceDeadline(invite, campaign, graceHours);
      if (Date.now() <= deadline.closesAt.getTime()) continue;

      // The host shipped late / it arrived with too little time: no penalty.
      if (CampaignInvitesService.lateDeliveryExcusesCreator(invite)) {
        await this.expireUnsubmittedInvite(
          String(invite._id),
          "Posting deadline passed — the product arrived late, so this doesn't count against the creator.",
          { withdrawnReason: "late_delivery" },
        );
        autoExpiredCount += 1;
        continue;
      }
      await this.expireUnsubmittedInvite(
        String(invite._id),
        "Posting deadline and grace period expired with no submission.",
      );
      autoExpiredCount += 1;
    }

    return { success: true, autoExpiredCount };
  }

  @Cron(CronExpression.EVERY_HOUR)
  @SingleInstance()
  async autoExpireUnsubmittedInvitesCron() {
    try {
      await this.autoExpireUnsubmittedInvites();
    } catch (e) {
      console.error("autoExpireUnsubmittedInvitesCron failed:", e);
    }
  }

  /** Admin: lightweight count of open disputes (for nav badges). */
  async adminCountOpenDisputes(): Promise<{ count: number }> {
    const cacheKey = "admin:disputes:count";
    const cached = this.getCachedAttention<{ count: number }>(cacheKey);
    if (cached) return cached;
    const count = await this.inviteModel.countDocuments(
      this.adminOpenDisputeFilter(),
    );
    const result = { count };
    this.setCachedAttention(cacheKey, result);
    return result;
  }

  /**
   * Brand: counts of invites that need brand attention.
   *  - disputed: status='disputed' (and unresolved)
   *  - overdue: dueDate < now, status not terminal/disputed
   *  - awaitingReview: status='submitted' — creator content waiting for the
   *    brand's approval
   *  - awaitingFulfillment: accepted invites on PRODUCT campaigns whose product
   *    is not shipped yet. (productFulfillment.status defaults to 'pending' on
   *    every invite, so it is only meaningful for product campaigns.)
   * The last two only count invites of campaigns that still exist and belong
   * to this brand — an invite left behind by a deleted campaign can never be
   * acted on, so it must not show up as something to do.
   */
  async getBrandAttentionCounts(brandId: string): Promise<{
    disputed: number;
    overdue: number;
    awaitingReview: number;
    awaitingFulfillment: number;
  }> {
    const cacheKey = `brand:attention:${brandId}`;
    const cached = this.getCachedAttention<{
      disputed: number;
      overdue: number;
      awaitingReview: number;
      awaitingFulfillment: number;
    }>(cacheKey);
    if (cached) return cached;
    const now = new Date();
    const brandFilter = { brandId: String(brandId) };
    const ownerForms: unknown[] = [String(brandId)];
    if (Types.ObjectId.isValid(String(brandId)))
      ownerForms.push(new Types.ObjectId(String(brandId)));
    const campaigns: any[] = await this.campaignModel
      .find({ brandId: { $in: ownerForms } })
      .select("_id campaignType")
      .lean();
    const idForms = (list: any[]) =>
      list.flatMap((c) => [c._id, String(c._id)]);
    const existing = idForms(campaigns);
    const productCampaigns = idForms(
      campaigns.filter((c) => c.campaignType === "product"),
    );
    const [disputed, overdue, awaitingReview, awaitingFulfillment] =
      await Promise.all([
        this.inviteModel.countDocuments({
          ...brandFilter,
          ...this.openReportFilter(),
        }),
        this.inviteModel.countDocuments({
          ...brandFilter,
          dueDate: { $lt: now, $ne: null },
          status: { $nin: ["completed", "withdrawn", "disputed", "rejected"] },
          // Keep mutually exclusive with the "disputed" count above — a reported invite
          // no longer necessarily has status:'disputed', so exclude it explicitly.
          $nor: [this.openReportFilter()],
        }),
        existing.length
          ? this.inviteModel.countDocuments({
              ...brandFilter,
              campaignId: { $in: existing },
              status: "submitted",
            })
          : Promise.resolve(0),
        productCampaigns.length
          ? this.inviteModel.countDocuments({
              ...brandFilter,
              campaignId: { $in: productCampaigns },
              status: "accepted",
              "productFulfillment.status": "pending",
            })
          : Promise.resolve(0),
      ]);
    const result = { disputed, overdue, awaitingReview, awaitingFulfillment };
    this.setCachedAttention(cacheKey, result);
    return result;
  }

  /**
   * Influencer: counts of items needing the influencer's attention.
   *  - pendingInvites: status='pending'
   *  - overdueDeliverables: dueDate < now, status='accepted'
   *  - disputedAgainstMe: status='disputed' with unresolved reportedIssue
   */
  async getInfluencerAttentionCounts(influencerId: string): Promise<{
    pendingInvites: number;
    overdueDeliverables: number;
    disputedAgainstMe: number;
  }> {
    const cacheKey = `influencer:attention:${influencerId}`;
    const cached = this.getCachedAttention<{
      pendingInvites: number;
      overdueDeliverables: number;
      disputedAgainstMe: number;
    }>(cacheKey);
    if (cached) return cached;
    const now = new Date();
    const idFilter = { influencerId: String(influencerId) };
    const [pendingInvites, overdueDeliverables, disputedAgainstMe] =
      await Promise.all([
        this.inviteModel.countDocuments({ ...idFilter, status: "pending" }),
        this.inviteModel.countDocuments({
          ...idFilter,
          status: "accepted",
          dueDate: { $lt: now, $ne: null },
          // Keep mutually exclusive with disputedAgainstMe below.
          $nor: [this.openReportFilter()],
        }),
        this.inviteModel.countDocuments({
          ...idFilter,
          ...this.openReportFilter(),
        }),
      ]);
    const result = { pendingInvites, overdueDeliverables, disputedAgainstMe };
    this.setCachedAttention(cacheKey, result);
    return result;
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Paid-collaboration safeguards: late post, off-platform report, terms, campaign end
  // ─────────────────────────────────────────────────────────────────────────

  /**
   * True while any creator who accepted can still post: inside their posting
   * window (no post date yet counts as open). Hosts can't end the campaign then —
   * only TrendStarZ — because ending would close them as no-shows.
   *  - paid collab: once the host's payment is confirmed (before that the creator
   *    can't start, and ending closes them without penalty — host_ended_unpaid);
   *  - barter/location/product: once accepted, unless the host still owes the
   *    platform fee or hasn't delivered the product (those close without penalty).
   */
  async creatorsStillPosting(campaignId: unknown): Promise<boolean> {
    const id = String(campaignId);
    const [campaign, invites, graceHours] = await Promise.all([
      this.campaignModel
        .findById(id)
        .select("postingDeadlineMode campaignType productShippingRequired")
        .lean(),
      this.inviteModel
        .find({
          campaignId: { $in: [campaignId, id] },
          status: { $in: ["accepted", "payment_confirmed", "working"] },
        })
        .select(
          "status selectedPostDate paymentConfirmedAt submissionDeadlineExtendedTo productFulfillment.deliveredAt platformFeeDue platformFeePaidAt",
        )
        .lean(),
      this.getPaidSubmitGraceHours(),
    ]);
    const isPaidCollab = String((campaign as any)?.campaignType || "") === "paid_collab";
    const onTheHook = ((invites as any[]) || []).filter((invite) => {
      if (invite.status !== "accepted") return true; // payment_confirmed / working
      if (isPaidCollab) return false; // host hasn't paid yet
      return (
        !awaitingPlatformFee(invite) &&
        !this.awaitingProductDelivery(campaign, invite)
      );
    });
    const now = Date.now();
    return onTheHook.some((invite) => {
      if (!invite.selectedPostDate) return true;
      const closesAt = this.computeGraceDeadline(
        invite,
        campaign,
        graceHours,
      ).closesAt.getTime();
      return !Number.isFinite(closesAt) || closesAt > now;
    });
  }

  /** True when a campaign has paid-collaboration money records (it must not be deleted). */
  /** Any payment row for this campaign — paid, proof sent, or a checkout started. */
  async hasPaymentRows(campaignId: unknown): Promise<boolean> {
    const found = await this.campaignTransactionModel
      .findOne({ campaignId: anyId(campaignId) })
      .select("_id")
      .lean();
    return !!found;
  }

  /** Adds the late-post window (refund on hold) to a creator's closed invites. */
  private async attachLatePostWindows(invites: any[]): Promise<any[]> {
    const closed = (invites || []).filter((i) => i?.status === "withdrawn");
    if (!closed.length) return invites;
    const windows = await latePostWindowsByInvite(
      this.campaignTransactionModel,
      closed.map((i) => i._id),
    );
    if (!windows.size) return invites;
    return invites.map((inv) => {
      const window = windows.get(String(inv?._id));
      // slotCounts: false once an admin excused the no-show (the slot is given back).
      return window
        ? { ...inv, latePostWindow: { ...window, slotCounts: !inv?.missExcused?.at } }
        : inv;
    });
  }

  /**
   * Creator posted but missed the deadline: submit the link while the refund is on hold.
   * This only RECORDS the link — nothing changes with the money until an admin verifies
   * the post and the agreed deliverables.
   */
  async submitLatePost(
    inviteId: string,
    creatorId: string,
    body: { postUrl?: string; note?: string },
  ) {
    const postUrl = String(body?.postUrl || "").trim();
    if (!/^https?:\/\/\S+$/i.test(postUrl)) {
      throw new BadRequestException("Enter the full post link (https://…).");
    }
    const invite: any = await this.inviteModel.findById(inviteId);
    if (!invite) throw new NotFoundException("Invite not found");
    if (String(invite.influencerId) !== String(creatorId)) {
      throw new BadRequestException("Not your invite");
    }
    if (invite.status !== "withdrawn") {
      throw new BadRequestException(
        "A late post can only be submitted after the campaign was closed.",
      );
    }
    const accepted = String(invite.selectedPlatform || "")
      .toLowerCase()
      .replace(/^x$/, "twitter");
    if (isFileSharePlatform(invite.selectedPlatform)) {
      if (!isFileShareLink(postUrl)) {
        throw new BadRequestException(
          "Share the video as a Google Drive, Dropbox, OneDrive or WeTransfer link.",
        );
      }
    } else if (accepted && detectPlatform(postUrl) !== accepted) {
      throw new BadRequestException(
        `This campaign was for ${invite.selectedPlatform}. Submit the ${invite.selectedPlatform} post link.`,
      );
    }

    const now = new Date();
    const rows: any[] = await this.campaignTransactionModel
      .find({ inviteId: anyId(invite._id), refundStatus: "on_hold" })
      .lean();
    const open = rows.filter(
      (r) =>
        r.refundHoldUntil &&
        new Date(r.refundHoldUntil).getTime() > now.getTime(),
    );
    if (!open.length) {
      throw new BadRequestException(
        "The late-post window has closed. Contact TrendStarZ support if you published the post.",
      );
    }

    const campaign: any = await this.campaignModel
      .findById(invite.campaignId)
      .select("title postingDeadlineMode")
      .lean();
    const originalDeadline = invite.selectedPostDate
      ? this.computeGraceDeadline(
          invite,
          campaign,
          await this.getPaidSubmitGraceHours(),
        ).closesAt
      : null;
    const note = String(body?.note || "")
      .trim()
      .slice(0, 500);

    let saved = 0;
    for (const row of open) {
      const updated = await this.campaignTransactionModel
        .findOneAndUpdate(
          {
            _id: row._id,
            refundStatus: "on_hold",
            "latePost.status": { $nin: ["pending", "approved"] },
          },
          {
            $set: {
              latePost: {
                url: postUrl,
                note,
                submittedAt: now,
                originalDeadline,
                status: "pending",
              },
            },
            $push: {
              refundHistory: {
                at: now,
                action: "late_post_submitted",
                by: String(creatorId),
                byRole: "creator",
                url: postUrl,
                originalDeadline,
              },
            },
          },
          { new: true },
        )
        .lean();
      if (updated) saved += 1;
    }
    if (!saved) {
      throw new BadRequestException(
        "A late post is already waiting for review on this campaign.",
      );
    }
    await this.setFinancialCaseOpen(invite._id, true);
    this.invalidateAttentionCache();

    notifyPayer(
      {
        pushService: this.pushService,
        notificationsService: this.notificationsService,
      },
      open[0],
      "Late post submitted",
      `The creator submitted a post link for "${campaign?.title || "your campaign"}" after the deadline. TrendStarZ will verify it before deciding on your refund.`,
    );
    return { success: true, status: "pending_review" };
  }

  /**
   * Admin verifies a late post (or a post found outside the platform) and decides.
   * approve → the creator is paid (refund cancelled) — or, when the refund was already
   *           sent, a settlement case opens; the invite becomes Completed and the original
   *           deadline/closure is kept on record.
   * reject  → the hold continues; the creator is told why.
   */
  async adminReviewLatePost(
    inviteId: string,
    adminId: string,
    body: { action?: "approve" | "reject"; note?: string; postUrl?: string },
  ) {
    const action = body?.action;
    if (action !== "approve" && action !== "reject") {
      throw new BadRequestException("Choose approve or reject.");
    }
    const note = String(body?.note || "").trim();
    if (note.length < 10) {
      throw new BadRequestException(
        "Write what you checked (post, date, deliverables) — at least 10 characters.",
      );
    }
    const invite: any = await this.inviteModel.findById(inviteId);
    if (!invite) throw new NotFoundException("Invite not found");
    if (invite.status !== "withdrawn") {
      throw new BadRequestException(
        `This campaign is '${invite.status}', not closed — nothing to review.`,
      );
    }
    if (invite.reportedIssue?.reportedAt && !invite.reportedIssue?.resolvedAt) {
      throw new BadRequestException(
        "This campaign has an open report. Resolve it on the Disputes page first.",
      );
    }
    const rows: any[] = await this.campaignTransactionModel
      .find({ inviteId: anyId(invite._id) })
      .lean();
    const pending = rows.find((r) => r.latePost?.status === "pending");
    const now = new Date();
    const actor: RefundActor = { by: adminId, byRole: "admin" };

    if (action === "reject") {
      if (!pending) {
        throw new BadRequestException(
          "There is no late post waiting for review.",
        );
      }
      const updated = await this.campaignTransactionModel
        .findOneAndUpdate(
          { _id: pending._id, "latePost.status": "pending" },
          {
            $set: {
              "latePost.status": "rejected",
              "latePost.reviewedAt": now,
              "latePost.reviewedBy": String(adminId),
              "latePost.reviewNote": note,
            },
            $push: {
              refundHistory: {
                at: now,
                action: "late_post_rejected",
                by: String(adminId),
                byRole: "admin",
                note,
              },
            },
          },
          { new: true },
        )
        .lean();
      if (!updated) {
        throw new BadRequestException(
          "This late post was reviewed meanwhile. Reload and try again.",
        );
      }
      this.notifyCreatorSimple(
        invite,
        "Late post not approved",
        `TrendStarZ could not verify your late post: ${note}`,
      );
      return { success: true, decision: "rejected" };
    }

    // approve — needs a post link: the creator's pending one or one admin found.
    const postUrl = String(
      body?.postUrl || pending?.latePost?.url || "",
    ).trim();
    if (!/^https?:\/\/\S+$/i.test(postUrl)) {
      throw new BadRequestException(
        "Add the verified post link (https://…) before approving.",
      );
    }
    const refundable = rows.filter((r) =>
      ["on_hold", "owed", "sent"].includes(String(r.refundStatus)),
    );
    if (!refundable.length) {
      throw new BadRequestException(
        "No refund is under review for this campaign, so there is nothing to approve here.",
      );
    }

    const result = await releaseToCreator(
      this.campaignTransactionModel,
      invite._id,
      now,
      actor,
      `Late post verified: ${note}`,
    );
    if (!result.released.length && !result.settlement.length) {
      throw new BadRequestException(
        "The payment changed meanwhile. Reload and try again.",
      );
    }
    await this.campaignTransactionModel.updateMany(
      {
        _id: {
          $in: [...result.released, ...result.settlement].map((r) => r._id),
        },
      },
      {
        $set: {
          "latePost.url": postUrl,
          "latePost.status": "approved",
          "latePost.reviewedAt": now,
          "latePost.reviewedBy": String(adminId),
          "latePost.reviewNote": note,
        },
        $push: {
          refundHistory: {
            at: now,
            action: "late_post_approved",
            by: String(adminId),
            byRole: "admin",
            url: postUrl,
            note,
          },
        },
      },
    );

    const originalDeadline =
      pending?.latePost?.originalDeadline ||
      rows.find((r) => r.latePost?.originalDeadline)?.latePost
        ?.originalDeadline ||
      null;
    invite.latePostApproval = {
      approvedAt: now,
      approvedBy: String(adminId),
      postUrl,
      note,
      originalDeadline,
      withdrawnAt: invite.withdrawnAt,
      withdrawnReason: invite.withdrawnReason,
    };
    invite.status = "completed";
    invite.completedAt = now;
    invite.withdrawnAt = undefined;
    invite.withdrawnReason = undefined;
    invite.financialCaseOpen = result.settlement.length > 0;
    invite.updatedAt = now;
    await invite.save();
    void sendCampaignCompletedHostWhatsApp(this.campaignWhatsAppDeps(), invite._id);

    let submission: any = await this.submissionModel.findOne({
      inviteId: invite._id,
    });
    const submittedAt = pending?.latePost?.submittedAt || now;
    if (submission) {
      Object.assign(submission, {
        postUrl,
        postPlatform: isFileSharePlatform(invite.selectedPlatform)
          ? FILE_SHARE_POST_PLATFORM
          : detectPlatform(postUrl),
        status: "approved",
        reviewedAt: now,
        isLate: true,
        brandFeedback: "Late post verified by TrendStarZ.",
      });
      await submission.save();
    } else {
      submission = await this.submissionModel.create({
        campaignId: String(invite.campaignId),
        influencerId: invite.influencerId,
        inviteId: invite._id,
        postUrl,
        postPlatform: isFileSharePlatform(invite.selectedPlatform)
          ? FILE_SHARE_POST_PLATFORM
          : detectPlatform(postUrl),
        submittedAt,
        reviewedAt: now,
        status: "approved",
        isLate: true,
        brandFeedback: "Late post verified by TrendStarZ.",
      });
    }
    await this.recordContentReviewed(
      "approved",
      invite,
      submission,
      { userId: adminId, userRole: "admin" },
      "late_post_admin",
      now,
    ).catch(() => undefined);
    this.invalidateAttentionCache();

    await this.afterDeliveryVerified(invite, result);
    this.notifyCreatorSimple(
      invite,
      "Late post approved",
      result.settlement.length
        ? "TrendStarZ verified your post. Your payout is pending settlement with the host — we'll update you."
        : "TrendStarZ verified your post. Your payout is being processed.",
    );
    return {
      success: true,
      decision: "approved",
      released: result.released.length,
      settlement: result.settlement.length,
    };
  }

  /**
   * Either side reports "Asked to skip posting / deal outside TrendStarZ". It goes to the
   * Disputes page and blocks the refund from moving until an admin resolves it. The other
   * side is not notified (so the report can't be used to warn them).
   */
  async reportOffPlatform(inviteId: string, userId: string, details: string) {
    const text = String(details || "").trim();
    if (text.length < 20) {
      throw new BadRequestException(
        "Describe what happened in at least 20 characters.",
      );
    }
    const invite: any = await this.inviteModel.findById(inviteId);
    if (!invite) throw new NotFoundException("Invite not found");
    let role: "creator" | "host";
    if (String(invite.influencerId) === String(userId)) {
      role = "creator";
    } else {
      await this.assertBrandOwnsInvite(inviteId, userId);
      role = "host";
    }

    const activePaid = [
      "payment_confirmed",
      "working",
      "submitted",
      "disputed",
    ].includes(invite.status);
    let inRefund = false;
    if (invite.status === "withdrawn") {
      inRefund = !!(await this.campaignTransactionModel
        .findOne({
          inviteId: anyId(invite._id),
          refundStatus: { $in: ["on_hold", "owed"] },
        })
        .select("_id")
        .lean());
    }
    if (!activePaid && !inRefund) {
      throw new BadRequestException(
        "This can be reported on a paid campaign that is active or whose refund is still under review.",
      );
    }

    const now = new Date();
    const line = `[${OFFPLATFORM_REPORT_LABEL}] (reported by ${role}) ${text}`;
    const open =
      !!invite.reportedIssue?.reportedAt && !invite.reportedIssue?.resolvedAt;
    if (open) {
      invite.reportedIssue.reason =
        `${invite.reportedIssue.reason || ""}\n[${role} ${now.toISOString()}]: ${line}`.trim();
      invite.reportedIssue.category = "offplatform";
    } else {
      invite.reportedIssue = {
        reason: line,
        reportedAt: now,
        category: "offplatform",
        reportedByRole: role,
      };
    }
    invite.updatedAt = now;
    await invite.save();
    await this.campaignTransactionModel.updateMany(
      { inviteId: anyId(invite._id) },
      {
        $push: {
          refundHistory: {
            at: now,
            action: "offplatform_reported",
            by: String(userId),
            byRole: role,
          },
        },
      },
    );
    this.invalidateAttentionCache();
    return { success: true };
  }

  /**
   * Records that the creator (or the host) accepted the paid-collaboration terms on this
   * invite. Idempotent: an existing acceptance of the same version is kept.
   */
  async acceptPaidTerms(inviteId: string, userId: string) {
    const invite: any = await this.inviteModel.findById(inviteId);
    if (!invite) throw new NotFoundException("Invite not found");
    let side: "creator" | "host";
    if (String(invite.influencerId) === String(userId)) {
      side = "creator";
    } else {
      await this.assertBrandOwnsInvite(inviteId, userId);
      side = "host";
    }
    const settings: any = await this.appSettingsModel.findOne({}).lean();
    const version = currentTermsVersion(settings);
    const existing = invite.termsAcceptance?.[side];
    if (existing?.version === version) {
      return { success: true, termsAcceptance: invite.termsAcceptance };
    }
    await this.inviteModel.updateOne(
      { _id: invite._id },
      {
        $set: {
          [`termsAcceptance.${side}`]: {
            acceptedAt: new Date(),
            version,
            userId: String(userId),
          },
        },
      },
    );
    const updated: any = await this.inviteModel
      .findById(invite._id)
      .select("termsAcceptance")
      .lean();
    return { success: true, termsAcceptance: updated?.termsAcceptance };
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Anti-circumvention: paid slot, closure answers, cancel requests, record
  // ─────────────────────────────────────────────────────────────────────────

  /**
   * Invites that use a campaign invite slot. Declined invites and withdrawals before payment
   * free their slot. Under terms v2 a paid invite (payment confirmed on/after the effective
   * date) stays counted after it closes — unless an admin restored the slot with a reason.
   */
  private async consumingInviteFilter(campaignId: unknown) {
    const settings: any = await this.appSettingsModel.findOne({}).lean();
    const from = termsV2EffectiveAt(settings);
    const active = { status: { $nin: this.getNonConsumingInviteStatuses() } };
    if (!from) return { campaignId, ...active };
    return {
      campaignId,
      $or: [
        active,
        {
          status: "withdrawn",
          paymentConfirmedAt: { $gte: from },
          "slotRestored.at": null,
        },
      ],
    };
  }

  static readonly CLOSURE_ANSWERS = {
    creator: [
      "forgot",
      "posted_not_submitted",
      "host_asked_not_to_post",
      "host_offered_outside",
      "other",
    ],
    host: ["saw_post", "no_post", "asked_creator_to_stop", "other"],
  } as const;

  /** Answers that point at a deal outside TrendStarZ → open a report (evidence, not proof). */
  private static readonly OFFPLATFORM_ANSWERS = new Set([
    "host_asked_not_to_post",
    "host_offered_outside",
    "asked_creator_to_stop",
  ]);

  /**
   * Private "what happened?" after a no-post closure. Each side answers once; the other
   * side never sees it. An off-platform answer opens a report, which holds the refund.
   */
  async submitClosureAnswer(
    inviteId: string,
    userId: string,
    body: { answer?: string; details?: string; link?: string },
  ) {
    const invite: any = await this.inviteModel.findById(inviteId);
    if (!invite) throw new NotFoundException("Invite not found");
    let side: "creator" | "host";
    if (String(invite.influencerId) === String(userId)) {
      side = "creator";
    } else {
      await this.assertBrandOwnsInvite(inviteId, userId);
      side = "host";
    }
    const answer = String(body?.answer || "");
    if (
      !(
        CampaignInvitesService.CLOSURE_ANSWERS[side] as readonly string[]
      ).includes(answer)
    ) {
      throw new BadRequestException("Choose one of the answers.");
    }
    if (invite.closureAnswers?.[side]?.at) {
      throw new BadRequestException(
        "You already answered for this campaign.",
      );
    }
    const open = await this.campaignTransactionModel
      .findOne({
        inviteId: anyId(invite._id),
        noPostClosure: true,
        refundStatus: { $in: ["on_hold", "owed"] },
      })
      .select("_id")
      .lean();
    if (invite.status !== "withdrawn" || !open) {
      throw new BadRequestException(
        "This question is only open while the refund for a closed campaign is under review.",
      );
    }
    const details = String(body?.details || "")
      .trim()
      .slice(0, 1000);
    const link = String(body?.link || "").trim();
    if (link && !/^https?:\/\/\S+$/i.test(link)) {
      throw new BadRequestException("Enter the full link (https://…).");
    }
    if (answer === "saw_post" && !link) {
      throw new BadRequestException("Paste the link of the post you saw.");
    }
    const now = new Date();
    await this.inviteModel.updateOne(
      { _id: invite._id, [`closureAnswers.${side}.at`]: null },
      {
        $set: {
          [`closureAnswers.${side}`]: { answer, details, link, at: now },
        },
      },
    );
    await this.campaignTransactionModel.updateMany(
      { inviteId: anyId(invite._id) },
      {
        $push: {
          refundHistory: {
            at: now,
            action: "closure_answer",
            by: String(userId),
            byRole: side,
            note: answer,
          },
        },
      },
    );
    if (CampaignInvitesService.OFFPLATFORM_ANSWERS.has(answer)) {
      const fresh: any = await this.inviteModel.findById(invite._id);
      const text = `${side === "creator" ? "Creator" : "Host"} answered "${answer.replace(/_/g, " ")}" after the no-post closure.${details ? ` ${details}` : ""}`;
      const isOpen =
        !!fresh.reportedIssue?.reportedAt && !fresh.reportedIssue?.resolvedAt;
      if (isOpen) {
        fresh.reportedIssue.reason =
          `${fresh.reportedIssue.reason || ""}\n[${side} ${now.toISOString()}]: [${OFFPLATFORM_REPORT_LABEL}] ${text}`.trim();
        fresh.reportedIssue.category = "offplatform";
      } else {
        fresh.reportedIssue = {
          reason: `[${OFFPLATFORM_REPORT_LABEL}] (from closure answer) ${text}`,
          reportedAt: now,
          category: "offplatform",
          reportedByRole: side,
        };
      }
      fresh.updatedAt = now;
      await fresh.save();
      this.invalidateAttentionCache();
    }
    return { success: true };
  }

  /** Paid statuses in which a cancel / pause can be requested. */
  private static readonly CANCELLABLE_STATUSES = [
    "accepted",
    "payment_confirmed",
    "working",
  ];

  /**
   * Host or creator asks TrendStarZ to cancel or pause a paid collaboration. Nothing changes
   * until an admin decides — the deadline and payout stay as they are (and the automatic
   * closure waits while the request is pending).
   */
  async requestCancelOrPause(
    inviteId: string,
    userId: string,
    body: { type?: string; reason?: string },
  ) {
    const type =
      body?.type === "pause"
        ? "pause"
        : body?.type === "cancel"
          ? "cancel"
          : null;
    if (!type) throw new BadRequestException("Choose cancel or pause.");
    const reason = String(body?.reason || "").trim();
    if (reason.length < 15) {
      throw new BadRequestException(
        "Explain the reason in at least 15 characters.",
      );
    }
    const invite: any = await this.inviteModel.findById(inviteId);
    if (!invite) throw new NotFoundException("Invite not found");
    let role: "creator" | "host";
    if (String(invite.influencerId) === String(userId)) {
      role = "creator";
    } else {
      await this.assertBrandOwnsInvite(inviteId, userId);
      role = "host";
    }
    if (!CampaignInvitesService.CANCELLABLE_STATUSES.includes(invite.status)) {
      throw new BadRequestException(
        "A cancel or pause can be requested only on an active paid campaign that has no post yet.",
      );
    }
    const paid = await this.campaignTransactionModel
      .findOne({ inviteId: anyId(invite._id), collectionStatus: "verified" })
      .select("_id")
      .lean();
    if (!paid) {
      throw new BadRequestException(
        "Payment is not confirmed yet — before payment the campaign can be withdrawn normally.",
      );
    }
    if (invite.cancelRequest?.status === "pending") {
      throw new BadRequestException(
        "A request is already waiting for TrendStarZ.",
      );
    }
    const now = new Date();
    await this.inviteModel.updateOne(
      { _id: invite._id, "cancelRequest.status": { $ne: "pending" } },
      {
        $set: {
          cancelRequest: {
            type,
            requestedByRole: role,
            requestedBy: String(userId),
            reason,
            at: now,
            status: "pending",
          },
        },
      },
    );
    this.invalidateAttentionCache();
    return { success: true, status: "pending" };
  }

  /** Admin: pending cancel / pause requests with campaign and people. */
  async adminListCancelRequests() {
    const invites: any[] = await this.inviteModel
      .find({ "cancelRequest.status": "pending" })
      .sort({ "cancelRequest.at": 1 })
      .limit(200)
      .lean();
    if (!invites.length) return { success: true, data: [] };
    const campaignIds = [...new Set(invites.map((i) => String(i.campaignId)))];
    const [campaigns, brands, photographers, influencers, txs] =
      await Promise.all([
        this.campaignModel
          .find({ _id: { $in: campaignIds } })
          .select("title campaignNumber")
          .lean(),
        this.brandModel
          .find({ _id: { $in: invites.map((i) => String(i.brandId)) } })
          .select("brandName")
          .lean(),
        this.photographerModel
          .find({
            _id: {
              $in: invites.flatMap((i) => [
                String(i.brandId),
                String(i.influencerId),
              ]),
            },
          })
          .select("name")
          .lean(),
        this.influencerModel
          .find({ _id: { $in: invites.map((i) => String(i.influencerId)) } })
          .select("name")
          .lean(),
        this.campaignTransactionModel
          .find({
            inviteId: { $in: invites.flatMap((i) => anyId(i._id).$in) },
            collectionStatus: "verified",
          })
          .select("inviteId agreedAmount platformFee payerTotal refundPolicy")
          .lean(),
      ]);
    const byId = (list: any[]) =>
      new Map(list.map((d: any) => [String(d._id), d]));
    const cMap = byId(campaigns);
    const people = new Map([...byId(influencers), ...byId(photographers)]);
    const bMap = byId(brands);
    const txByInvite = new Map(txs.map((t: any) => [String(t.inviteId), t]));
    return {
      success: true,
      data: invites.map((i) => ({
        inviteId: i._id,
        status: i.status,
        campaignTitle: cMap.get(String(i.campaignId))?.title || "",
        campaignNumber: cMap.get(String(i.campaignId))?.campaignNumber || null,
        hostName:
          bMap.get(String(i.brandId))?.brandName ||
          people.get(String(i.brandId))?.name ||
          "",
        creatorName: people.get(String(i.influencerId))?.name || "",
        selectedPostDate: i.selectedPostDate || null,
        agreedAmount: Number(txByInvite.get(String(i._id))?.agreedAmount || 0),
        request: i.cancelRequest,
      })),
    };
  }

  /**
   * Admin decides a cancel / pause request.
   *  reject  — nothing changes; the requester is told why.
   *  pause   — the creator's posting deadline moves by `pauseDays` (1–14).
   *  cancel  — TrendStarZ cancels: the host's refund is approved (owed); when the creator
   *            had started work, `compensation` (paise, ≤ agreed amount) is paid to them
   *            and taken from the refund.
   */
  async adminDecideCancelRequest(
    inviteId: string,
    adminId: string,
    body: {
      decision?: "approve" | "reject";
      note?: string;
      compensation?: number;
      pauseDays?: number;
    },
  ) {
    const note = String(body?.note || "").trim();
    if (note.length < 10) {
      throw new BadRequestException(
        "Write the reason for the decision (at least 10 characters).",
      );
    }
    const invite: any = await this.inviteModel.findById(inviteId);
    if (!invite) throw new NotFoundException("Invite not found");
    const req = invite.cancelRequest;
    if (req?.status !== "pending") {
      throw new BadRequestException(
        "There is no pending request on this campaign.",
      );
    }
    const now = new Date();
    const decision =
      body?.decision === "approve"
        ? "approved"
        : body?.decision === "reject"
          ? "rejected"
          : null;
    if (!decision) throw new BadRequestException("Choose approve or reject.");

    const claim = async (extra: Record<string, unknown> = {}) => {
      const res = await this.inviteModel.updateOne(
        { _id: invite._id, "cancelRequest.status": "pending" },
        {
          $set: {
            "cancelRequest.status": decision,
            "cancelRequest.decidedBy": String(adminId),
            "cancelRequest.decidedAt": now,
            "cancelRequest.decisionNote": note,
            ...extra,
          },
        },
      );
      if (!res?.modifiedCount) {
        throw new BadRequestException(
          "This request was decided meanwhile. Reload and try again.",
        );
      }
    };
    const tell = (title: string, body: string) => {
      this.notifyCreatorSimple(invite, title, body);
      notifyPayer(
        {
          pushService: this.pushService,
          notificationsService: this.notificationsService,
        },
        { payerId: invite.brandId, payerRole: "brand" },
        title,
        body,
      );
    };

    if (decision === "rejected") {
      await claim();
      tell(
        `${req.type === "pause" ? "Pause" : "Cancel"} request not approved`,
        `TrendStarZ did not approve the request: ${note}. The campaign continues as agreed.`,
      );
      return { success: true, decision };
    }

    if (req.type === "pause") {
      const days = Math.round(Number(body?.pauseDays));
      if (!Number.isFinite(days) || days < 1 || days > 14) {
        throw new BadRequestException("Pause for 1 to 14 days.");
      }
      const campaign: any = await this.campaignModel
        .findById(invite.campaignId)
        .select("postingDeadlineMode")
        .lean();
      const current = invite.selectedPostDate
        ? this.computeGraceDeadline(
            invite,
            campaign,
            await this.getPaidSubmitGraceHours(),
          ).closesAt
        : now;
      const base = Math.max(current.getTime(), now.getTime());
      const until = new Date(base + days * 24 * 60 * 60 * 1000);
      await claim({
        "cancelRequest.pauseDays": days,
        submissionDeadlineExtendedTo: until,
      });
      tell(
        "Campaign paused",
        `TrendStarZ paused this campaign. The posting deadline is now ${until.toLocaleDateString("en-IN", { day: "numeric", month: "short", timeZone: "Asia/Kolkata" })}.`,
      );
      return { success: true, decision, submissionDeadlineExtendedTo: until };
    }

    // cancel
    const rows: any[] = await this.campaignTransactionModel
      .find({
        inviteId: anyId(invite._id),
        collectionStatus: "verified",
        payoutStatus: { $ne: "paid" },
      })
      .lean();
    const agreed = rows.reduce(
      (sum, r) => sum + Number(r.agreedAmount || 0),
      0,
    );
    const compensation = Math.max(
      0,
      Math.round(Number(body?.compensation || 0)),
    );
    if (compensation > agreed) {
      throw new BadRequestException(
        `Compensation can't be more than the agreed amount (${formatRupees(agreed)}).`,
      );
    }
    await claim({ "cancelRequest.compensationAmount": compensation });
    const result: any = await this.expireUnsubmittedInvite(
      String(invite._id),
      `Cancelled by TrendStarZ at the ${req.requestedByRole}'s request.`,
      {
        withdrawnReason: "admin_cancel",
        actor: { userId: adminId, userRole: "admin" },
      },
    );
    if (result?.skipped) {
      throw new BadRequestException(
        `The campaign is now '${result?.status ?? "unknown"}' — nothing was cancelled. Reload and try again.`,
      );
    }
    if (compensation > 0 && rows[0]) {
      await this.campaignTransactionModel.updateOne(
        { _id: rows[0]._id, payoutStatus: { $ne: "paid" } },
        {
          $set: {
            compensation: {
              amount: compensation,
              decidedBy: String(adminId),
              decidedAt: now,
              note,
            },
            recipientPayout: compensation,
            payoutStatus: "processing",
          },
          $push: {
            refundHistory: {
              at: now,
              action: "compensation_awarded",
              by: String(adminId),
              byRole: "admin",
              amount: compensation,
              note,
            },
          },
        },
      );
    }
    if (req.requestedByRole === "host") {
      // The host chose to stop: never held against the creator's record.
      await this.inviteModel.updateOne(
        { _id: invite._id },
        {
          $set: {
            missExcused: {
              at: now,
              by: String(adminId),
              reason: "Cancelled at the host's request",
            },
          },
        },
      );
    }
    tell(
      "Campaign cancelled by TrendStarZ",
      compensation > 0
        ? `TrendStarZ cancelled this campaign. The creator receives ${formatRupees(compensation)} for work done; the rest is refunded to the host.`
        : "TrendStarZ cancelled this campaign. The host's refund is approved.",
    );
    return { success: true, decision, compensation };
  }

  /** Admin: this closure must not count against the creator (e.g. host told them not to post). */
  async adminExcuseMiss(inviteId: string, adminId: string, reason?: string) {
    const note = String(reason || "").trim();
    if (note.length < 10) {
      throw new BadRequestException("Write why (at least 10 characters).");
    }
    const res = await this.inviteModel.updateOne(
      { _id: inviteId },
      {
        $set: {
          missExcused: { at: new Date(), by: String(adminId), reason: note },
        },
      },
    );
    if (!res?.matchedCount) throw new NotFoundException("Invite not found");
    await this.campaignTransactionModel.updateMany(
      { inviteId: anyId(inviteId) },
      {
        $push: {
          refundHistory: {
            at: new Date(),
            action: "miss_excused",
            by: String(adminId),
            byRole: "admin",
            note,
          },
        },
      },
    );
    return { success: true };
  }

  /** Admin gives back the campaign invite slot of a paid, closed invite (documented exception). */
  async adminRestoreSlot(inviteId: string, adminId: string, reason?: string) {
    const note = String(reason || "").trim();
    if (note.length < 10) {
      throw new BadRequestException(
        "Write why the slot is restored (at least 10 characters).",
      );
    }
    const invite: any = await this.inviteModel.findById(inviteId).lean();
    if (!invite) throw new NotFoundException("Invite not found");
    if (invite.status !== "withdrawn" || !invite.paymentConfirmedAt) {
      throw new BadRequestException(
        "Only a paid invite that closed uses a slot after closing.",
      );
    }
    if (invite.slotRestored?.at) {
      throw new BadRequestException("The slot was already restored.");
    }
    await this.inviteModel.updateOne(
      { _id: invite._id, "slotRestored.at": null },
      {
        $set: {
          slotRestored: { at: new Date(), by: String(adminId), reason: note },
        },
      },
    );
    await this.campaignTransactionModel.updateMany(
      { inviteId: anyId(invite._id) },
      {
        $push: {
          refundHistory: {
            at: new Date(),
            action: "slot_restored",
            by: String(adminId),
            byRole: "admin",
            note,
          },
        },
      },
    );
    return { success: true };
  }

  /**
   * A creator's paid-collaboration record shown to hosts (display only — never ranking).
   * completed = paid collaborations delivered and approved;
   * missed    = system no-post closures, excluding excused ones, open reports and posts
   *             verified later.
   */
  async creatorCompletionRecord(creatorId: string) {
    const id = String(creatorId || "");
    if (!id) return { completed: 0, missed: 0 };
    const [completed, noPost] = await Promise.all([
      this.campaignTransactionModel.countDocuments({
        recipientId: anyId(id),
        transactionType: "paid_collab",
        collectionStatus: "verified",
        workStatus: "approved",
        refundStatus: { $nin: ["on_hold", "owed", "sent"] },
        "compensation.amount": { $in: [null, 0] },
      }),
      this.campaignTransactionModel
        .find({
          recipientId: anyId(id),
          noPostClosure: true,
          refundStatus: { $ne: "cancelled" },
        })
        .select("inviteId")
        .lean(),
    ]);
    let missed = 0;
    if (noPost.length) {
      const invites: any[] = await this.inviteModel
        .find({
          _id: {
            $in: noPost
              .flatMap((r: any) => anyId(r.inviteId).$in)
              .filter(
                (v) => typeof v !== "string" || /^[a-f0-9]{24}$/i.test(v),
              ),
          },
        })
        .select("missExcused reportedIssue status")
        .lean();
      missed = invites.filter(
        (i) =>
          !i.missExcused?.at &&
          i.status === "withdrawn" &&
          !(i.reportedIssue?.reportedAt && !i.reportedIssue?.resolvedAt),
      ).length;
    }
    return { completed, missed };
  }

  private notifyCreatorSimple(invite: any, title: string, body: string) {
    const role = this.normalizeRecipientRole(invite?.recipientRole);
    const url =
      role === "photographer"
        ? "/photographer-dashboard"
        : "/influencer-dashboard";
    this.pushService
      .sendToUser(String(invite.influencerId), { title, body, url }, "campaign")
      .catch(() => {
        /* non-critical */
      });
    this.notificationsService
      .createForUser({
        userId: String(invite.influencerId),
        userRole: role,
        title,
        body,
        url,
      })
      .catch(() => {
        /* non-critical */
      });
  }

  /** Marks whether a refund/late-post/settlement case still needs both sides' contact. */
  private async setFinancialCaseOpen(inviteId: unknown, open: boolean) {
    try {
      await this.inviteModel.updateOne(
        { _id: inviteId },
        { $set: { financialCaseOpen: open } },
      );
    } catch {
      /* non-critical: only affects contact visibility */
    }
  }
}
