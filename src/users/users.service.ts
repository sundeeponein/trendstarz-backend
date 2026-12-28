import { tierForFollowers } from "../utils/tier-ranges.util";
import { planMobileChange } from "../utils/pending-mobile.util";
import { PriceChangesService } from "../price-changes/price-changes.service";
import { PriceChange, holdSocialRates } from "../price-changes/price-changes.util";
import { canonicalPhone } from "../utils/phone.util";
import { publicScoreFields } from "../utils/public-score-fields.util";
import { Injectable, BadRequestException, NotFoundException, OnModuleInit, Optional } from "@nestjs/common";
import { Cron } from "@nestjs/schedule";
import * as fs from "fs";
import * as path from "path";
import { randomUUID } from "crypto";
import { CloudinaryService } from "../cloudinary.service";
import * as bcrypt from "bcryptjs";
import { assertPasswordForEmailChange } from "../utils/email-change.util";
import { InjectModel } from "@nestjs/mongoose";
import { Model, Types } from "mongoose";
import { PlansService } from "../plans/plans.service";
import { MetaOAuthService } from "../meta-oauth/meta-oauth.service";
import { availabilityUpdate } from "../utils/collaboration-availability.util";
import { FirebaseAdminService } from "../utils/firebase-admin.service";
import {
  PROFILE_SELECTION_LIMITS,
  mainCategoryWithin,
  normalizeSelectionList,
} from "../utils/profile-selection-limits.util";
import { normalizeSocialMediaList } from "../utils/social-handle.util";
import { receivedInvitesPerMonthFrom } from "../plans/invite-limits.util";
import { fullyBookedCreatorIds } from "../campaigns/creator-monthly-slots.util";
import {
  PROFILE_TRAFFIC_DAILY_COLLECTION,
  TrafficKind,
  TrafficProfileType,
  recordDailyProfileTraffic,
} from "../utils/profile-traffic-daily.util";
import {
  mergeSocialMediaEntries,
  restrictedSocialSummary,
  socialIdentityChanges,
} from "../utils/social-account.util";
import { SocialAccountVerificationService } from "../social-account-verification/social-account-verification.service";
import {
  changedProfileSections,
  recordCreatorUpdate,
  sectionsProjection,
} from "../utils/creator-update.util";
import { invalidateAccountStatusCache } from "../auth/jwt-auth.guard";
import { OtpStoreService } from "../otp/otp-store.service";
import {
  applyDiscoverableProfileFilter,
  applySearchEligibilityFilter,
  applyApprovedEligibilityFilter,
  buildSearchRankingStages,
  fetchFeaturedProfilesByScore,
  normalizeLocationValue,
  ViewerLocationContext,
  canOpenProfile,
  ProfileViewer,
} from "../utils/profile-eligibility.util";
import { checkedProfileName } from "../utils/profile-names.util";
import { takenAccountFields } from "../utils/account-uniqueness.util";
import { SingleInstance } from "../utils/single-instance";
import { idIn } from "../utils/id-match.util";
import { PERSONAL_TRACES } from "./personal-traces";
import { openMoneyFilter, openWorkFilter } from "./self-deletion.util";
import { BRAND_LIST_EXCLUSION, privateProfileExclusion, publicAdminTags } from "../utils/public-profile.util";
import { sendAppEmail } from "../utils/app-email.service";
import { sendSecurityAlert } from "../utils/security-alert.util";
import { deleteAccountCodeTemplate } from "../email/templates/otp.templates";

/**
 * What another user may see of an influencer in a list (the public profile shows the
 * same; contact details only there, and only to viewers allowed to contact them).
 */
const PUBLIC_INFLUENCER_CARD_FIELDS =
  "name username profileImage profileImages categories influencerCategory creatorTypes " +
  "professionalStatus expertiseArea verificationStatus verifiedByTrendStarz location " +
  "socialMedia collaborationAvailability promotionalPrice isPremium premiumEnd";

/** OTP-store key for a self-deletion code (kept apart from signup email/phone codes). */
const selfDeletionCodeKey = (userId: string) => `self-delete:${userId}`;

/** "sundeep@gmail.com" → "s*****p@gmail.com" — shown after sending a code. */
function maskEmail(email: string): string {
  const [name, domain] = String(email ?? "").split("@");
  if (!domain) return email;
  const masked = name.length <= 2 ? `${name[0] || ""}*` : `${name[0]}${"*".repeat(Math.min(name.length - 2, 5))}${name[name.length - 1]}`;
  return `${masked}@${domain}`;
}
import { maskUpiId, normalizeUpiId, upiChangeFields, upiIdError } from "../utils/upi.util";
import { payoutUpiChangedTemplate } from "../email/templates/auth.templates";
import {
  currentEligibilityProfile,
  eligibilityChanges,
  ELIGIBILITY_HISTORY_LIMIT,
} from "../campaigns/campaign-eligibility-history.util";

/** Self-service "Delete Account" grace period — see requestSelfDeletion. */
/** Retention (2026-10-26): admin soft-deleted accounts are anonymized after this. */
/** Largest page a public directory list returns (the site's own Search asks for 120). */
export const PUBLIC_LIST_MAX_LIMIT = 150;

/** Page and page size for a public list: page ≥ 1, size 1…PUBLIC_LIST_MAX_LIMIT (default 20). */
export function publicPageArgs(page: unknown, limit: unknown): { page: number; limit: number } {
  return {
    page: Math.max(1, Math.floor(Number(page) || 1)),
    limit: Math.min(Math.max(Math.floor(Number(limit) || 20), 1), PUBLIC_LIST_MAX_LIMIT),
  };
}
export const ADMIN_SOFT_DELETE_RETENTION_DAYS = 90;
/** Retention (2026-10-26): resolved/ignored profile flags are removed after this. */
export const RESOLVED_FLAG_RETENTION_DAYS = 365;

export const SELF_DELETION_GRACE_PERIOD_DAYS =
  Number.parseInt(process.env.SELF_DELETION_GRACE_PERIOD_DAYS || "", 10) || 30;

const USE_LOCAL_IMAGES = process.env.USE_LOCAL_IMAGES === "true";
const LOCAL_IMAGE_DIR = path.resolve(__dirname, "../../assets/local-images");
if (USE_LOCAL_IMAGES && !fs.existsSync(LOCAL_IMAGE_DIR)) {
  fs.mkdirSync(LOCAL_IMAGE_DIR, { recursive: true });
}

// Minor quality issues: hide from public search only, campaigns still allowed
// All photo quality issues — hide from public search/discovery only
export const PROFILE_PHOTO_QUALITY_FLAG_CODES = [
  "PROFILE_PHOTO_QUALITY",
  "PROFILE_PHOTO_PENDING_REVIEW",
  "PROFILE_PHOTO_MISSING",
  "PROFILE_PHOTO_GROUP",
  "PROFILE_PHOTO_BLURRY",
  "PROFILE_PHOTO_LOGO",
  "PROFILE_PHOTO_LOW_QUALITY",
  "FACE_NOT_VISIBLE",
  "PROFILE_PHOTO_SCREENSHOT",
];

// Identity/trust safety violations — hide from search AND block campaign invites
export const PROFILE_PHOTO_SAFETY_FLAG_CODES = [
  "PROFILE_PHOTO_POLICY",
  "PROFILE_PHOTO_CELEBRITY",
  "PROFILE_PHOTO_CONTACT_INFO",
  "PROFILE_PHOTO_QR_CODE",
];

// Legacy alias kept for backward compat
export const PROFILE_PHOTO_POLICY_FLAG_CODES = PROFILE_PHOTO_SAFETY_FLAG_CODES;

// All photo flags block from public search/discovery (quality + safety)
const PROFILE_PHOTO_VISIBILITY_BLOCK_FLAG_CODES = [
  ...PROFILE_PHOTO_QUALITY_FLAG_CODES,
  ...PROFILE_PHOTO_SAFETY_FLAG_CODES,
];

const SOCIAL_TIER_VISIBILITY_BLOCK_FLAG_CODES = [
  "SOCIAL_LINK_MISSING",
  "SOCIAL_LINK_BROKEN",
  "SOCIAL_LINK_PRIVATE",
  "SOCIAL_LINK_MISMATCH",
  "SOCIAL_LINK_DUPLICATE",
  "FOLLOWER_COUNT_MISMATCH",
  "TIER_MISMATCH",
];

const LOCATION_VISIBILITY_BLOCK_FLAG_CODES = [
  "LOCATION_MISSING",
  "LOCATION_MISMATCH",
  "INTERNATIONAL_LOCATION",
];

const GALLERY_VISIBILITY_BLOCK_FLAG_CODES = [
  "PORTFOLIO_MISSING",
  "PORTFOLIO_SCREENSHOT",
  "PORTFOLIO_LOW_QUALITY",
  "PORTFOLIO_DUPLICATE",
  "PORTFOLIO_WATERMARK",
];

const PUBLIC_PROFILE_VISIBILITY_BLOCK_FLAG_CODES = [
  ...PROFILE_PHOTO_VISIBILITY_BLOCK_FLAG_CODES,
  ...SOCIAL_TIER_VISIBILITY_BLOCK_FLAG_CODES,
  ...LOCATION_VISIBILITY_BLOCK_FLAG_CODES,
];

/** Search ?creatorType= value for "all professional creators", whatever their types. */
export const ALL_PROFESSIONAL_CREATORS = "all-professional";

/** Open flags with these codes hide a profile from public view (brands: social is optional). */
export function publicProfileBlockFlagCodes(
  userType: "Influencer" | "Brand" | "Photographer",
): string[] {
  return userType === "Brand"
    ? [...PROFILE_PHOTO_VISIBILITY_BLOCK_FLAG_CODES, ...LOCATION_VISIBILITY_BLOCK_FLAG_CODES]
    : PUBLIC_PROFILE_VISIBILITY_BLOCK_FLAG_CODES;
}


/** The homepage shows "Creator Escrow" from ₹1,00,000 (welcome page threshold). */
export const PUBLIC_ESCROW_MIN_RUPEES = 100000;

/** Collected paise → whole rupees, or undefined while below the public threshold. */
export function publicEscrowRupees(totalPaise: number): number | undefined {
  const rupees = Math.floor(Number(totalPaise || 0) / 100);
  return rupees >= PUBLIC_ESCROW_MIN_RUPEES ? rupees : undefined;
}

@Injectable()
export class UsersService implements OnModuleInit {
  /** Refuses an email/phone change to a value another account (any role) already uses. */
  private async assertEmailPhoneFree(update: any, current: any) {
    const email =
      Object.prototype.hasOwnProperty.call(update, "email") &&
      this.normalizeEmail(update.email) !== this.normalizeEmail(current?.email)
        ? this.normalizeEmail(update.email)
        : null;
    const phoneNumber =
      Object.prototype.hasOwnProperty.call(update, "phoneNumber") &&
      canonicalPhone(update.phoneNumber) !== canonicalPhone(current?.phoneNumber)
        ? canonicalPhone(update.phoneNumber)
        : null;
    if (!email && !phoneNumber) return;
    const taken = await takenAccountFields(
      {
        influencer: this.influencerModel,
        brand: this.brandModel,
        photographer: this.photographerModel,
        user: this.userModel,
      },
      { email, phoneNumber },
      String(current?._id || ""),
    );
    if (taken.length) {
      throw new BadRequestException({
        message: "Some fields already exist",
        duplicateFields: taken,
      });
    }
  }

  private normalizePhone(value: any): string {
    // Same 10-digit form as stored, so "+91…" isn't a "changed" number.
    return canonicalPhone(value);
  }

  private normalizeEmail(value: any): string {
    return String(value ?? "")
      .trim()
      .toLowerCase();
  }

  private slugify(text: string): string {
    return (text || "")
      .toString()
      .toLowerCase()
      .replace(/\s+/g, "-")
      .replace(/[^a-z0-9-]/g, "")
      .replace(/-+/g, "-")
      .replace(/^-+/, "")
      .replace(/-+$/, "");
  }

  /**
   * "Download my data" (DPDP): what TrendStarZ holds about this person, as one
   * JSON document — their profile, collaborations and payments from their own
   * side, Premium history, reviews by and about them, and their consent. Secrets
   * (password, tokens) and internal admin notes are left out; so are other people's
   * private details (their UPI, phone, notes).
   */
  async exportMyData(userId: string, role: string) {
    const r = String(role || "").toLowerCase();
    const model = r === "brand" ? this.brandModel : r === "photographer" ? this.photographerModel : r === "influencer" ? this.influencerModel : null;
    if (!model) throw new BadRequestException("Data export is for influencer, brand and photographer accounts.");
    const profile: any = await model
      .findById(userId)
      .select(
        "-password -resetToken -resetTokenExpires -firebaseUid -verificationAdminNotes -profileModerationNotes " +
          "-adminTags -tempPasswordIssuedBy -mobileVerifiedBy -reviewedBy -verificationAuditLog -__v",
      )
      .lean();
    if (!profile) throw new NotFoundException("Account not found.");
    const id = String(userId);
    const db: any = this.influencerModel.db;
    const asCreator = r !== "brand";

    const invites: any[] = await this.campaignInviteModel
      .find({ $or: [{ influencerId: idIn(id) }, { brandId: id }] })
      .select("campaignId brandId influencerId status agreedAmount createdAt acceptedAt completedAt withdrawnAt dueDate selectedPlatform selectedPostDate selectedContentType")
      .lean();
    const campaignIds = [...new Set(invites.map((i) => String(i.campaignId)).filter((v) => /^[a-f0-9]{24}$/i.test(v)))];
    const campaigns: any[] = campaignIds.length
      ? await db.collection("campaigns").find({ _id: { $in: campaignIds.map((c) => new Types.ObjectId(c)) } }, { projection: { title: 1, campaignNumber: 1 } }).toArray()
      : [];
    const titles = new Map(campaigns.map((c) => [String(c._id), c.campaignNumber ? `#${c.campaignNumber} ${c.title || ""}` : c.title || ""]));

    const txs: any[] = await db
      .collection("campaigntransactions")
      .find({ $or: [{ payerId: id }, { recipientId: id }] })
      .toArray();
    const payments = txs.map((t) => {
      const payer = String(t.payerId) === id;
      return {
        campaign: titles.get(String(t.campaignId)) || String(t.campaignId || ""),
        side: payer ? "paid by you" : "paid to you",
        createdAt: t.createdAt,
        ...(payer
          ? { amountPaise: t.payerTotal, platformFeePaise: t.platformFee, gstPaise: t.gstAmount, paymentStatus: t.collectionStatus, refundStatus: t.refundStatus, refundAmountPaise: t.refundAmount }
          : { payoutPaise: t.recipientPayout, creatorFeePaise: t.recipientFee, payoutStatus: t.payoutStatus, paidOutAt: t.paidOutAt }),
      };
    });

    const [subscriptions, premiumPayments, reviewsByYou, reviewsAboutYou] = await Promise.all([
      db.collection("subscriptions").find({ userId: idIn(id) }, { projection: { status: 1, startDate: 1, endDate: 1, source: 1, billingCycle: 1 } }).toArray(),
      db.collection("payments").find({ userId: idIn(id) }, { projection: { purpose: 1, status: 1, amountPaise: 1, amount: 1, paymentMethod: 1, createdAt: 1 } }).toArray(),
      db.collection("reviews").find({ reviewerId: idIn(id) }, { projection: { rating: 1, comment: 1, status: 1, createdAt: 1, targetType: 1 } }).toArray(),
      db.collection("reviews").find({ targetId: id, status: "approved" }, { projection: { rating: 1, comment: 1, createdAt: 1, reviewerType: 1 } }).toArray(),
    ]);

    return {
      exportedAt: new Date(),
      note: "Amounts ending in Paise are in paise (100 paise = ₹1).",
      account: { role: r, ...profile },
      consent: { termsAcceptedAt: profile.termsAcceptedAt ?? null, termsVersion: profile.termsVersion || "", privacyVersion: profile.privacyVersion || "" },
      collaborations: invites.map((i) => ({
        campaign: titles.get(String(i.campaignId)) || String(i.campaignId || ""),
        yourRole: asCreator ? "creator" : "host",
        status: i.status,
        agreedAmountRupees: i.agreedAmount,
        createdAt: i.createdAt,
        acceptedAt: i.acceptedAt,
        completedAt: i.completedAt,
        withdrawnAt: i.withdrawnAt,
        dueDate: i.dueDate,
        platform: i.selectedPlatform,
        contentType: i.selectedContentType,
        postDate: i.selectedPostDate,
      })),
      payments,
      premium: { subscriptions, payments: premiumPayments },
      reviews: { writtenByYou: reviewsByYou, aboutYou: reviewsAboutYou },
    };
  }

  /**
   * After a login-email change the Firebase login moves to the new address too, and the
   * account points at whichever login now holds it. Best effort: the change itself is saved.
   */
  private async followLoginEmail(model: Model<any>, account: any, oldEmail: string): Promise<void> {
    try {
      const uid = await this.firebaseAdminService.moveLoginEmail(oldEmail, account?.email);
      if (uid && uid !== account?.firebaseUid) {
        await model.updateOne({ _id: account._id }, { $set: { firebaseUid: uid } });
      }
    } catch (err: any) {
      console.error(`[followLoginEmail] Firebase login not moved for ${account?._id}: ${err?.code || err?.message || err}`);
    }
  }

  private async deleteFirebaseAuthUserForPermanentDelete(user: any): Promise<{
    firebaseDeleted: boolean;
    firebaseDeleteSkipped: boolean;
    firebaseDeleteError?: string;
  }> {
    if (!this.firebaseAdminService.isConfigured()) {
      return { firebaseDeleted: false, firebaseDeleteSkipped: true };
    }

    try {
      const firebaseUid = String(user?.firebaseUid || "").trim();
      if (firebaseUid) {
        const deleted =
          await this.firebaseAdminService.deleteUserByUid(firebaseUid);
        if (deleted)
          return { firebaseDeleted: true, firebaseDeleteSkipped: false };
      }

      const deletedByEmail = await this.firebaseAdminService.deleteUserByEmail(
        user?.email,
      );
      return { firebaseDeleted: deletedByEmail, firebaseDeleteSkipped: false };
    } catch (error: any) {
      console.error(
        "[DELETE] Error deleting Firebase Auth user during permanent delete:",
        error?.message || error,
      );
      return {
        firebaseDeleted: false,
        firebaseDeleteSkipped: false,
        firebaseDeleteError: error?.message || "Firebase user deletion failed.",
      };
    }
  }

  private async findBrandByNameOrSlug(brandName: string): Promise<any> {
    const normalized = (brandName || "").trim();
    if (!normalized) return null;

    // 1. Exact brandName match (case-insensitive, hyphens treated as spaces)
    const brand = await this.brandModel
      .findOne({
        brandName: new RegExp(
          `^${this.escapeRegex(normalized.replace(/-/g, " "))}$`,
          "i",
        ),
      })
      .lean();

    if (brand) return brand;

    // 2. Exact brandUsername match (handles slugs like "carols-cosmetics")
    const byUsername = await this.brandModel
      .findOne({
        brandUsername: new RegExp(`^${this.escapeRegex(normalized)}$`, "i"),
      })
      .lean();

    if (byUsername) return byUsername;

    // 3. Slug fallback: slugify the incoming string and match against brandName
    const decoded = this.slugify(normalized);
    const slugRegex = new RegExp(
      `^${decoded}$|^${decoded}-|\\b${decoded}\\b`,
      "i",
    );
    return this.brandModel.findOne({ brandName: slugRegex }).lean();
  }

  /** Best-effort daily history row (profile_traffic_daily); never blocks or fails the request. */
  private recordDailyTraffic(
    profileType: TrafficProfileType,
    profileId: unknown,
    kind: TrafficKind,
    now: Date,
  ): void {
    const collection = (this.influencerModel as any)?.db?.collection?.(
      PROFILE_TRAFFIC_DAILY_COLLECTION,
    );
    if (!collection) return;
    recordDailyProfileTraffic(
      collection,
      profileType,
      profileId,
      kind,
      now,
    ).catch(() => {
      /* history is best-effort */
    });
  }

  async trackInfluencerProfileImpression(username: string) {
    if (!username) return { tracked: false };
    const now = new Date();
    const updated: any = await this.influencerModel
      .findOneAndUpdate(
        { username },
        {
          $inc: { "profileTraffic.impressions": 1 },
          $set: { "profileTraffic.lastImpressionAt": now },
        },
        { projection: { _id: 1 } },
      )
      .lean();
    if (updated?._id)
      this.recordDailyTraffic("Influencer", updated._id, "impression", now);
    return { tracked: !!updated?._id };
  }

  async trackInfluencerProfileClick(username: string) {
    if (!username) return { tracked: false };
    const now = new Date();
    const updated: any = await this.influencerModel
      .findOneAndUpdate(
        { username },
        {
          $inc: { "profileTraffic.clicks": 1 },
          $set: { "profileTraffic.lastClickAt": now },
        },
        { projection: { _id: 1 } },
      )
      .lean();
    if (updated?._id)
      this.recordDailyTraffic("Influencer", updated._id, "click", now);
    return { tracked: !!updated?._id };
  }

  async trackBrandProfileImpression(brandName: string) {
    const brand = await this.findBrandByNameOrSlug(brandName);
    if (!brand?._id) return { tracked: false };
    const now = new Date();
    const updated = await this.brandModel.updateOne(
      { _id: brand._id },
      {
        $inc: { "profileTraffic.impressions": 1 },
        $set: { "profileTraffic.lastImpressionAt": now },
      },
    );
    this.recordDailyTraffic("Brand", brand._id, "impression", now);
    return { tracked: (updated.modifiedCount || 0) > 0 };
  }

  async trackBrandProfileClick(brandName: string) {
    const brand = await this.findBrandByNameOrSlug(brandName);
    if (!brand?._id) return { tracked: false };
    const now = new Date();
    const updated = await this.brandModel.updateOne(
      { _id: brand._id },
      {
        $inc: { "profileTraffic.clicks": 1 },
        $set: { "profileTraffic.lastClickAt": now },
      },
    );
    this.recordDailyTraffic("Brand", brand._id, "click", now);
    return { tracked: (updated.modifiedCount || 0) > 0 };
  }

  private extractMediaPublicIds(user: any): string[] {
    const publicIds = new Set<string>();

    const addPublicId = (value: unknown) => {
      if (typeof value === "string" && value.trim()) {
        publicIds.add(value);
      }
    };

    addPublicId(user?.profileImagePublicId);

    for (const img of user?.profileImages ?? []) {
      addPublicId(typeof img === "object" ? img?.public_id : img);
    }

    for (const img of user?.brandLogo ?? []) {
      addPublicId(typeof img === "object" ? img?.public_id : img);
    }

    for (const img of user?.products ?? []) {
      addPublicId(typeof img === "object" ? img?.public_id : img);
    }

    for (const img of user?.galleryImages ?? []) {
      addPublicId(typeof img === "object" ? img?.publicId : img);
    }

    return [...publicIds];
  }

  private async removeStoredMedia(publicIds: string[]): Promise<void> {
    for (const publicId of publicIds) {
      try {
        await this.cloudinaryService.deleteImage(publicId);
      } catch (err) {
        console.error("[MEDIA CLEANUP] Failed to delete image:", publicId, err);
      }
    }
  }

  // Verification docs can be a PDF (Cloudinary `raw` resource) or an image —
  // unlike profile/gallery media, which is always `image` — so each one
  // needs its own resource type resolved from the stored mimeType rather
  // than defaulting to "image" like removeStoredMedia() does.
  private async deleteVerificationDocuments(
    docs: any[] | undefined,
    errors: any[],
    errorType: string,
  ): Promise<void> {
    if (!Array.isArray(docs)) return;
    for (const doc of docs) {
      const publicId =
        typeof doc === "object"
          ? doc?.public_id
          : typeof doc === "string"
            ? doc
            : null;
      if (!publicId) continue;
      const resourceType = doc?.mimeType === "application/pdf" ? "raw" : "image";
      try {
        await this.cloudinaryService.deleteImage(publicId, resourceType);
      } catch (cloudErr) {
        console.error(
          `[DELETE] Error deleting ${errorType} verification document from Cloudinary:`,
          cloudErr,
          doc,
        );
        errors.push({ type: errorType, publicId, error: cloudErr });
      }
    }
  }

  private getImagePublicId(image: any): string {
    if (!image) return "";
    if (typeof image === "string") return image.trim();
    return String(image?.public_id || image?.publicId || "").trim();
  }

  private uniquePublicIds(values: string[]): string[] {
    return [
      ...new Set(
        values.map((value) => String(value || "").trim()).filter(Boolean),
      ),
    ];
  }

  private prepareSoftDeletedMediaSnapshot(
    user: any,
    userType: "Influencer" | "Brand" | "Photographer",
  ): string[] {
    const publicIdsToDelete: string[] = [];

    if (userType === "Brand") {
      const logos = Array.isArray(user?.brandLogo) ? user.brandLogo : [];
      const primaryLogo = logos[0] || null;
      publicIdsToDelete.push(
        ...logos.slice(1).map((img: any) => this.getImagePublicId(img)),
        ...(Array.isArray(user?.products)
          ? user.products.map((img: any) => this.getImagePublicId(img))
          : []),
        ...(Array.isArray(user?.galleryImages)
          ? user.galleryImages.map((img: any) => this.getImagePublicId(img))
          : []),
      );
      user.brandLogo = primaryLogo ? [primaryLogo] : [];
      user.products = [];
      user.galleryImages = [];
      return this.uniquePublicIds(publicIdsToDelete);
    }

    const images = Array.isArray(user?.profileImages) ? user.profileImages : [];
    const primaryImage = images[0] || null;
    publicIdsToDelete.push(
      ...images.slice(1).map((img: any) => this.getImagePublicId(img)),
      ...(Array.isArray(user?.galleryImages)
        ? user.galleryImages.map((img: any) => this.getImagePublicId(img))
        : []),
    );

    user.profileImages = primaryImage ? [primaryImage] : [];
    user.galleryImages = [];
    if (primaryImage && typeof primaryImage === "object") {
      user.profileImage =
        user.profileImage ||
        primaryImage.url ||
        primaryImage.secure_url ||
        null;
      user.profileImagePublicId =
        user.profileImagePublicId ||
        primaryImage.public_id ||
        primaryImage.publicId ||
        null;
    }
    return this.uniquePublicIds(publicIdsToDelete);
  }

  private clearUserMediaFields(user: any) {
    user.profileImage = null;
    user.profileImagePublicId = null;
    user.profileImages = [];
    user.brandLogo = [];
    user.products = [];
    user.galleryImages = [];
  }

  async cleanupUserMediaById(id: string): Promise<{
    removedCount: number;
    userType: "Influencer" | "Brand" | "Photographer" | null;
    user: any;
  }> {
    let user: any = await this.influencerModel.findById(id);
    let userType: "Influencer" | "Brand" | "Photographer" | null = user
      ? "Influencer"
      : null;

    if (!user) {
      user = await this.brandModel.findById(id);
      userType = user ? "Brand" : null;
    }

    if (!user) {
      user = await this.photographerModel.findById(id);
      userType = user ? "Photographer" : null;
    }

    if (!user) {
      return { removedCount: 0, userType: null, user: null };
    }

    const publicIds = this.extractMediaPublicIds(user);
    await this.removeStoredMedia(publicIds);
    this.clearUserMediaFields(user);
    await user.save();

    return { removedCount: publicIds.length, userType, user };
  }

  private escapeRegex(value: string): string {
    return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }

  async checkUsername(username: string): Promise<{ exists: boolean }> {
    const normalized = (username || "").trim();
    if (!normalized) {
      return { exists: false };
    }

    const exactCaseInsensitive = new RegExp(
      `^${this.escapeRegex(normalized)}$`,
      "i",
    );
    const influencer = await this.influencerModel
      .findOne({ username: exactCaseInsensitive })
      .select("_id")
      .lean();

    return { exists: !!influencer };
  }

  async checkBrandNameUnique(name: string): Promise<boolean> {
    const normalized = (name || "").trim();
    if (!normalized) {
      return false;
    }

    const exactCaseInsensitive = new RegExp(
      `^${this.escapeRegex(normalized)}$`,
      "i",
    );
    const brand = await this.brandModel
      .findOne({ brandName: exactCaseInsensitive })
      .select("_id")
      .lean();

    return !!brand;
  }

  async checkRegistrationConflicts(query: {
    userType?: string;
    username?: string;
    brandUsername?: string;
    brandName?: string;
    email?: string;
    phoneNumber?: string;
  }): Promise<{
    username: boolean;
    brandUsername: boolean;
    brandName: boolean;
    email: boolean;
    phoneNumber: boolean;
    duplicateFields: string[];
  }> {
    const normalizedUserType = (query?.userType || "").trim().toUpperCase();
    const username = (query?.username || "").trim();
    const brandUsername = (query?.brandUsername || "").trim();
    const brandName = (query?.brandName || "").trim();
    const email = (query?.email || "").trim();
    const phoneNumber = (query?.phoneNumber || "").trim();

    const result = {
      username: false,
      brandUsername: false,
      brandName: false,
      email: false,
      phoneNumber: false,
      duplicateFields: [] as string[],
    };

    if (username && normalizedUserType !== "BRAND") {
      const usernameRegex = new RegExp(`^${this.escapeRegex(username)}$`, "i");
      const influencer = await this.influencerModel
        .findOne({ username: usernameRegex })
        .select("_id")
        .lean();
      result.username = !!influencer;
      if (result.username) result.duplicateFields.push("username");
    }

    if (brandUsername && normalizedUserType !== "INFLUENCER") {
      const brandUsernameRegex = new RegExp(
        `^${this.escapeRegex(brandUsername)}$`,
        "i",
      );
      const brand = await this.brandModel
        .findOne({
          $or: [
            { brandUsername: brandUsernameRegex },
            { brandName: brandUsernameRegex },
          ],
        })
        .select("_id")
        .lean();
      result.brandUsername = !!brand;
      if (result.brandUsername) result.duplicateFields.push("brandUsername");
    }

    if (brandName && normalizedUserType !== "INFLUENCER") {
      const brandNameRegex = new RegExp(
        `^${this.escapeRegex(brandName)}$`,
        "i",
      );
      const brandByName = await this.brandModel
        .findOne({ brandName: brandNameRegex })
        .select("_id")
        .lean();
      result.brandName = !!brandByName;
      if (result.brandName) result.duplicateFields.push("brandName");
    }

    if (email) {
      const emailRegex = new RegExp(`^${this.escapeRegex(email)}$`, "i");
      // Every account type, as signup enforces (photographers were left out).
      const matches = await Promise.all(
        [this.influencerModel, this.brandModel, this.photographerModel].map((m) =>
          m.findOne({ email: emailRegex }).select("_id").lean(),
        ),
      );
      result.email = matches.some(Boolean);
      if (result.email) result.duplicateFields.push("email");
    }

    if (phoneNumber) {
      // Same 10-digit form as stored; every account type (as signup enforces).
      const phone = canonicalPhone(phoneNumber);
      const matches = await Promise.all(
        [this.influencerModel, this.brandModel, this.photographerModel].map((m) =>
          m.findOne({ phoneNumber: phone }).select("_id").lean(),
        ),
      );
      result.phoneNumber = matches.some(Boolean);
      if (result.phoneNumber) result.duplicateFields.push("phoneNumber");
    }

    return result;
  }

  // Only use this for GDPR requests. Otherwise, always use soft delete.
  /**
   * Only called from deletePermanently (the true GDPR hard-delete path) —
   * the regular admin "Delete" is a soft delete that keeps the record, so
   * Collaboration Score data must stay intact there in case of restore.
   * Audits/history are hard-deleted; ₹49 re-analysis payments are archived
   * and anonymized instead (kept for accounting), never deleted.
   */
  private async cleanupCollaborationScoreData(userId: string): Promise<void> {
    try {
      await this.collaborationAuditModel.deleteMany({ userId: String(userId) });
    } catch (err) {
      console.error(`[CLEANUP][ERROR] Failed to delete CollaborationAudit docs for ${userId}:`, err);
    }
    try {
      const filter = { userId: new Types.ObjectId(userId), purpose: "collab_score_reanalysis" };
      await this.paymentModel.updateMany(filter, {
        $set: {
          archivedAt: new Date(),
          "userSnapshot.name": null,
          "userSnapshot.email": null,
        },
      });
      await this.transactionModel.updateMany(filter, { $set: { archivedAt: new Date() } });
    } catch (err) {
      console.error(`[CLEANUP][ERROR] Failed to archive reanalysis payments for ${userId}:`, err);
    }
    try {
      const connections = await this.socialOAuthConnectionModel
        .find({ userId: String(userId) })
        .select("+accessToken")
        .lean();
      for (const conn of connections as any[]) {
        if (conn.accessToken) {
          // Best-effort — a revoke failure must never leave the connection
          // doc (and its access token) stranded in the database.
          await this.metaOAuthService.revokePermissions(conn.platform, conn.accessToken).catch((err) => {
            console.error(`[CLEANUP][ERROR] Failed to revoke Meta permissions for ${userId}:`, err?.message || err);
          });
        }
      }
      // Hard-deleted, unlike Payment/Transaction above — not financial
      // records, nothing to retain.
      await this.socialOAuthConnectionModel.deleteMany({ userId: String(userId) });
    } catch (err) {
      console.error(`[CLEANUP][ERROR] Failed to remove SocialOAuthConnection docs for ${userId}:`, err);
    }
    await this.removePersonalTraces(userId);
  }

  /**
   * Personal data about a deleted account kept OUTSIDE its profile (the
   * PERSONAL_TRACES list: notifications, push/notification settings, moderation
   * flags, social-account checks, profile statistics), and the shipping address
   * (name, phone, home address) they gave on product collaborations. The
   * invites themselves stay (campaign and payment history), minus the address.
   * Financial records (payments, campaign transactions) are kept for accounting.
   */
  private async removePersonalTraces(userId: string): Promise<void> {
    const id = String(userId);
    const db: any = this.influencerModel.db;
    const steps: Array<[string, () => Promise<unknown>]> = [
      ...PERSONAL_TRACES.map(([name, field, idType]): [string, () => Promise<unknown>] => [
        name,
        () =>
          db.collection(name).deleteMany({
            [field]: idType === "objectId" && Types.ObjectId.isValid(id) ? new Types.ObjectId(id) : id,
          }),
      ]),
      ["shipping addresses", () =>
        this.campaignInviteModel.updateMany(
          { influencerId: idIn(id), shippingAddress: { $exists: true } },
          { $unset: { shippingAddress: "" } },
        )],
    ];
    for (const [what, run] of steps) {
      try {
        await run();
      } catch (err) {
        console.error(`[CLEANUP][ERROR] Failed to remove ${what} for ${id}:`, err);
      }
    }
  }

  async deletePermanently(id: string) {
    // Permanent delete erases the profile (and its UPI ID): never while a
    // collaboration is in progress or money to/from this person is unsettled.
    const blocker = await this.selfDeletionBlocker(id);
    if (blocker) {
      throw new BadRequestException(
        `Can't delete permanently yet — ${blocker.charAt(0).toLowerCase()}${blocker.slice(1)} Settle it in Payments/Campaigns first (soft delete still works).`,
      );
    }
    // Try influencer first
    let user = await this.influencerModel.findById(id);
    if (user) {
      const errors: any[] = [];
      const firebaseDelete =
        await this.deleteFirebaseAuthUserForPermanentDelete(user);
      if (firebaseDelete.firebaseDeleteError) {
        throw new BadRequestException(firebaseDelete.firebaseDeleteError);
      }
      // Delete all images from Cloudinary
      if (user.profileImages && Array.isArray(user.profileImages)) {
        for (const img of user.profileImages) {
          const publicId =
            typeof img === "object"
              ? img.public_id
              : typeof img === "string"
                ? img
                : null;
          if (publicId) {
            try {
              await this.cloudinaryService.deleteImage(publicId);
            } catch (err) {
              console.error(
                "[DELETE] Error deleting influencer image from Cloudinary:",
                err,
                img,
              );
              errors.push({ type: "influencer", publicId, error: err });
            }
          }
        }
      }
      await this.deleteVerificationDocuments(
        user.verificationDocuments,
        errors,
        "influencerVerification",
      );
      const deleteResult = await this.influencerModel.findByIdAndDelete(id);
      if (!deleteResult) {
        console.error(
          `[CLEANUP][ERROR] Influencer not found for deletion after Cloudinary cleanup: ${id}`,
        );
      } else {
      }
      await this.cleanupCollaborationScoreData(id);
      // Double-check for any remaining influencer with this id
      const checkUser = await this.influencerModel.findById(id);
      if (checkUser) {
        console.error(
          `[CLEANUP][ERROR] Influencer still exists after deletion: ${id}`,
        );
      }
      if (errors.length > 0) {
        return {
          message: "Influencer deleted with some image deletion errors",
          user,
          errors,
          ...firebaseDelete,
        };
      }
      return {
        message: "Influencer permanently deleted",
        user,
        ...firebaseDelete,
      };
    }
    // Try brand
    user = await this.brandModel.findById(id);
    if (user) {
      const errors: any[] = [];
      const firebaseDelete =
        await this.deleteFirebaseAuthUserForPermanentDelete(user);
      if (firebaseDelete.firebaseDeleteError) {
        throw new BadRequestException(firebaseDelete.firebaseDeleteError);
      }
      if (user.brandLogo && Array.isArray(user.brandLogo)) {
        for (const img of user.brandLogo) {
          const publicId =
            typeof img === "object"
              ? img.public_id
              : typeof img === "string"
                ? img
                : null;
          if (publicId) {
            try {
              await this.cloudinaryService.deleteImage(publicId);
            } catch (cloudErr) {
              console.error(
                "[DELETE] Error deleting brand logo from Cloudinary:",
                cloudErr,
                img,
              );
              errors.push({ type: "brandLogo", publicId, error: cloudErr });
            }
          }
        }
      }
      if (user.products && Array.isArray(user.products)) {
        for (const img of user.products) {
          const publicId =
            typeof img === "object"
              ? img.public_id
              : typeof img === "string"
                ? img
                : null;
          if (publicId) {
            try {
              await this.cloudinaryService.deleteImage(publicId);
            } catch (cloudErr) {
              console.error(
                "[DELETE] Error deleting brand product image from Cloudinary:",
                cloudErr,
                img,
              );
              errors.push({ type: "brandProduct", publicId, error: cloudErr });
            }
          }
        }
      }
      const deleteResult = await this.brandModel.findByIdAndDelete(id);
      if (!deleteResult) {
        console.error(
          `[CLEANUP][ERROR] Brand not found for deletion after Cloudinary cleanup: ${id}`,
        );
      } else {
      }
      await this.cleanupCollaborationScoreData(id);
      // Double-check for any remaining brand with this id
      const checkBrand = await this.brandModel.findById(id);
      if (checkBrand) {
        console.error(
          `[CLEANUP][ERROR] Brand still exists after deletion: ${id}`,
        );
      }
      if (errors.length > 0) {
        return {
          message: "Brand deleted with some image deletion errors",
          user,
          errors,
          ...firebaseDelete,
        };
      }
      return { message: "Brand permanently deleted", user, ...firebaseDelete };
    }

    // Try photographer
    user = await this.photographerModel.findById(id);
    if (user) {
      const errors: any[] = [];
      const firebaseDelete =
        await this.deleteFirebaseAuthUserForPermanentDelete(user);
      if (firebaseDelete.firebaseDeleteError) {
        throw new BadRequestException(firebaseDelete.firebaseDeleteError);
      }
      if (user.profileImages && Array.isArray(user.profileImages)) {
        for (const img of user.profileImages) {
          const publicId =
            typeof img === "object"
              ? img.public_id
              : typeof img === "string"
                ? img
                : null;
          if (publicId) {
            try {
              await this.cloudinaryService.deleteImage(publicId);
            } catch (cloudErr) {
              console.error(
                "[DELETE] Error deleting photographer image from Cloudinary:",
                cloudErr,
                img,
              );
              errors.push({ type: "photographer", publicId, error: cloudErr });
            }
          }
        }
      }
      await this.deleteVerificationDocuments(
        user.verificationDocuments,
        errors,
        "photographerVerification",
      );

      const deleteResult = await this.photographerModel.findByIdAndDelete(id);
      if (!deleteResult) {
        console.error(
          `[CLEANUP][ERROR] Photographer not found for deletion after Cloudinary cleanup: ${id}`,
        );
      }
      await this.cleanupCollaborationScoreData(id);

      const checkPhotographer = await this.photographerModel.findById(id);
      if (checkPhotographer) {
        console.error(
          `[CLEANUP][ERROR] Photographer still exists after deletion: ${id}`,
        );
      }

      if (errors.length > 0) {
        return {
          message: "Photographer deleted with some image deletion errors",
          user,
          errors,
          ...firebaseDelete,
        };
      }
      return {
        message: "Photographer permanently deleted",
        user,
        ...firebaseDelete,
      };
    }

    return { message: "User not found", id };
  }

  /**
   * Anonymizes (rather than hard-deletes) an account whose self-requested
   * deletion grace period has expired — see cleanupExpiredSelfDeletionRequests.
   * Keeps the document (and its _id), so Payment/Campaign/CampaignInvite rows
   * that reference it by ObjectId still resolve for reporting/audit, but
   * strips all personally-identifying data and media. Distinct from
   * deletePermanently, which is the admin-only explicit-GDPR-request hard
   * delete and is left untouched by this.
   */
  async anonymizeUser(id: string): Promise<{ message: string }> {
    let user: any = await this.influencerModel.findById(id);
    let userType: "Influencer" | "Brand" | "Photographer" | null = user
      ? "Influencer"
      : null;
    if (!user) {
      user = await this.brandModel.findById(id);
      userType = user ? "Brand" : null;
    }
    if (!user) {
      user = await this.photographerModel.findById(id);
      userType = user ? "Photographer" : null;
    }
    if (!user || !userType) return { message: "User not found" };

    const errors: any[] = [];
    try {
      await this.deleteFirebaseAuthUserForPermanentDelete(user);
    } catch (err) {
      errors.push({ type: "firebase", error: err });
    }

    // Collect media first, but remove it only AFTER the anonymized profile is
    // saved — a failed save must never leave a live account without its images.
    const publicIds = this.extractMediaPublicIds(user);
    const verificationDocs = user.verificationDocuments;
    this.clearUserMediaFields(user);

    user.email = `deleted-${user._id}@trendstarz.invalid`;
    // phoneNumber is required on every profile schema: a placeholder, never "".
    user.phoneNumber = "deleted";
    user.password = randomUUID() + randomUUID();
    user.name = userType === "Brand" ? undefined : "Deleted User";
    user.brandName = userType === "Brand" ? "Deleted Brand" : user.brandName;
    user.contactPersonName = "";
    user.socialMedia = [];
    user.location = { state: "", district: "" };
    user.verificationDocuments = [];
    user.website = "";
    user.googleMapAddress = "";
    // Everything else that identifies the person (2026-10-18: these used to survive).
    const placeholder = `deleted-${user._id}`;
    if (userType === "Influencer") user.username = placeholder; // unique + required
    if (userType === "Photographer") user.username = "";
    if (userType === "Brand") {
      user.brandUsername = placeholder;
      user.description = "";
    }
    user.payout = { upiId: "", mobile: "", accountHolderName: "", lastConfirmedAt: null };
    user.dateOfBirth = null;
    user.gender = "";
    user.expertiseArea = "";
    user.previousVerifiedEmail = "";
    user.previousVerifiedMobile = "";
    user.pendingPhoneNumber = "";
    user.pendingPhoneRequestedAt = null;
    user.signupAttribution = undefined;
    user.firebaseUid = null;
    user.socialMediaEditLog = [];
    user.adminSocialNotifications = [];
    user.communityName = "";
    user.declineReason = "";
    user.profileModerationNotes = "";
    user.verificationAdminNotes = "";
    user.mobileCallbackRequestedAt = null;
    user.status = "deleted";
    user.isDeleted = true;
    user.anonymized = true;

    await user.save();
    await this.removeStoredMedia(publicIds);
    await this.deleteVerificationDocuments(
      verificationDocs,
      errors,
      `${userType.toLowerCase()}Verification`,
    );
    // Outside the profile: notifications, push settings, shipping addresses,
    // OAuth tokens, score audits (financial records are archived, not deleted).
    await this.cleanupCollaborationScoreData(String(user._id));

    if (errors.length > 0) {
      console.error(
        `[anonymizeUser] Completed for ${userType} ${id} with some cleanup errors:`,
        errors,
      );
    }
    return { message: `${userType} anonymized` };
  }
  constructor(
    private readonly cloudinaryService: CloudinaryService,
    private readonly firebaseAdminService: FirebaseAdminService,
    @InjectModel("User") private readonly userModel: Model<any>,
    @InjectModel("Influencer") private readonly influencerModel: Model<any>,
    @InjectModel("Brand") private readonly brandModel: Model<any>,
    @InjectModel("Photographer") private readonly photographerModel: Model<any>,
    @InjectModel("CampaignInvite")
    private readonly campaignInviteModel: Model<any>,
    @InjectModel("Campaign") private readonly campaignModel: Model<any>,
    @InjectModel("ProfileFlag") private readonly profileFlagModel: Model<any>,
    @InjectModel("CollaborationAudit")
    private readonly collaborationAuditModel: Model<any>,
    @InjectModel("Payment") private readonly paymentModel: Model<any>,
    @InjectModel("Transaction") private readonly transactionModel: Model<any>,
    @InjectModel("SocialOAuthConnection") private readonly socialOAuthConnectionModel: Model<any>,
    private readonly plansService: PlansService,
    private readonly metaOAuthService: MetaOAuthService,
    @InjectModel("Review") private readonly reviewModel: Model<any>,
    @InjectModel("CampaignTransaction")
    private readonly campaignTransactionModel: Model<any>,
    private readonly socialAccountVerification: SocialAccountVerificationService,
    private readonly otpStore: OtpStoreService,
    @Optional() private readonly priceChanges?: PriceChangesService,
  ) {}

  /**
   * Brand-safe Collaboration Score fields only, keyed by userId — never the
   * AI analysis, raw platform data, or sub-score breakdown. Used to enrich
   * Search results without exposing internal calculations to brands.
   */
  private async collaborationAuditSummaryMap(
    userIds: Array<string | undefined>,
  ): Promise<Map<string, any>> {
    const ids = Array.from(new Set(userIds.filter(Boolean).map(String)));
    if (!ids.length) return new Map();
    const audits = await this.collaborationAuditModel
      .find(
        { userId: { $in: ids }, isCurrent: true },
        {
          userId: 1,
          collaborationScore: 1,
          campaignReadiness: 1,
          trendstarzRecommended: 1,
          categoryMatch: 1,
        },
      )
      .lean();
    return new Map(audits.map((audit: any) => [String(audit.userId), audit]));
  }

  private async publicProfileBlockedIds(
    userType: "Influencer" | "Brand" | "Photographer",
  ) {
    // Social media is optional for Brands — social tier flags are informational
    // only and must not block a brand from search or campaign-creation.
    const blockCodes = publicProfileBlockFlagCodes(userType);
    const rows = await this.profileFlagModel
      .find({
        userType,
        status: "Open",
        flagCode: { $in: blockCodes },
      })
      .select("userId")
      .lean();
    return [
      ...new Set(
        (rows || []).map((row: any) => String(row.userId)).filter(Boolean),
      ),
    ];
  }

  private async campaignProfileBlockedIds(
    userType: "Influencer" | "Brand" | "Photographer",
  ) {
    // Block ALL photo-flagged users from campaign invites — quality flags
    // (blurry, screenshot, face not visible) and safety/policy flags alike.
    const rows = await this.profileFlagModel
      .find({
        userType,
        status: "Open",
        flagCode: { $in: PROFILE_PHOTO_VISIBILITY_BLOCK_FLAG_CODES },
      })
      .select("userId")
      .lean();
    return [
      ...new Set(
        (rows || []).map((row: any) => String(row.userId)).filter(Boolean),
      ),
    ];
  }

  private async hasOpenPublicProfileBlock(
    userId: any,
    userType: "Influencer" | "Brand" | "Photographer",
  ): Promise<boolean> {
    const row = await this.profileFlagModel
      .findOne({
        userId: String(userId),
        userType,
        status: "Open",
        flagCode: { $in: PUBLIC_PROFILE_VISIBILITY_BLOCK_FLAG_CODES },
      })
      .select("_id")
      .lean();
    return !!row;
  }

  private async hasOpenGalleryBlock(
    userId: any,
    userType: "Influencer" | "Brand" | "Photographer",
  ): Promise<boolean> {
    const row = await this.profileFlagModel
      .findOne({
        userId: String(userId),
        userType,
        status: "Open",
        flagCode: { $in: GALLERY_VISIBILITY_BLOCK_FLAG_CODES },
      })
      .select("_id")
      .lean();
    return !!row;
  }

  /** Influencer Search eligibility — see applySearchEligibilityFilter for the shared rule. */
  private applyPublicDiscoveryEligibilityFilter(
    filter: any,
    viewerIsAuthenticated = false,
  ): void {
    applySearchEligibilityFilter(filter, {
      photoField: "profileImages",
      requireSocialTier: true,
      viewerIsAuthenticated,
    });
  }

  /** Brand Search eligibility — same bar as Influencer/Photographer, minus the social-tier requirement. */
  private applyBrandDiscoveryEligibilityFilter(
    filter: any,
    viewerIsAuthenticated = false,
  ): void {
    applySearchEligibilityFilter(filter, {
      photoField: "brandLogo",
      requireSocialTier: false,
      viewerIsAuthenticated,
    });
  }

  private selectStringToProjection(fields: string): Record<string, 1> {
    const projection: Record<string, 1> = { _id: 1 };
    for (const field of String(fields || "").split(/\s+/).filter(Boolean)) {
      projection[field] = 1;
    }
    return projection;
  }

  private async resolveViewerLocationContext(
    viewerId?: string | null,
    hints?: Partial<ViewerLocationContext>,
  ): Promise<ViewerLocationContext> {
    const fallbackCountry =
      normalizeLocationValue(process.env.DISCOVERY_DEFAULT_COUNTRY || "india") ||
      "india";

    if (!viewerId) {
      return {
        district: String(hints?.district || "").trim(),
        state: String(hints?.state || "").trim(),
        country: String(hints?.country || fallbackCountry).trim(),
        source: hints?.source || (hints?.country ? "country_fallback" : "none"),
      };
    }

    const [admin, influencer, brand, photographer] = (await Promise.all([
      this.userModel.findById(viewerId).select("location").lean().catch(() => null),
      this.influencerModel.findById(viewerId).select("location").lean().catch(() => null),
      this.brandModel.findById(viewerId).select("location").lean().catch(() => null),
      this.photographerModel.findById(viewerId).select("location").lean().catch(() => null),
    ])) as any[];
    const location =
      admin?.location ||
      influencer?.location ||
      brand?.location ||
      photographer?.location ||
      {};

    return {
      district: String(location?.district || hints?.district || "").trim(),
      state: String(location?.state || hints?.state || "").trim(),
      country: String(location?.country || hints?.country || fallbackCountry).trim(),
      source: "registered_profile",
    };
  }

  async resolveDiscoveryViewerLocation(
    viewerId?: string | null,
    hints?: Partial<ViewerLocationContext>,
  ): Promise<ViewerLocationContext> {
    return this.resolveViewerLocationContext(viewerId, hints);
  }

  private activityTimestamp(user: any): number {
    return (
      new Date(
        user?.lastLoginAt || user?.lastOpenedAt || user?.updatedAt || user?.createdAt || 0,
      ).getTime() || 0
    );
  }

  private getLocationPriorityScore(
    user: any,
    viewer: ViewerLocationContext,
  ): number {
    const viewerDistrict = normalizeLocationValue(viewer?.district);
    const viewerState = normalizeLocationValue(viewer?.state);
    const viewerCountry =
      normalizeLocationValue(viewer?.country) ||
      normalizeLocationValue(process.env.DISCOVERY_DEFAULT_COUNTRY || "india");

    const userDistrict = normalizeLocationValue(user?.location?.district);
    const userState = normalizeLocationValue(user?.location?.state);
    const userCountry =
      normalizeLocationValue(user?.location?.country) ||
      normalizeLocationValue(process.env.DISCOVERY_DEFAULT_COUNTRY || "india");

    if (
      viewerDistrict &&
      viewerState &&
      userDistrict &&
      userState &&
      viewerDistrict === userDistrict &&
      viewerState === userState
    ) {
      return 4;
    }
    if (viewerState && userState && viewerState === userState) return 3;
    if (viewerCountry && userCountry && viewerCountry === userCountry) return 2;
    return 1;
  }

  private compareSearchRank(
    a: any,
    b: any,
    viewer: ViewerLocationContext,
  ): number {
    const locationDiff =
      this.getLocationPriorityScore(b, viewer) -
      this.getLocationPriorityScore(a, viewer);
    if (locationDiff !== 0) return locationDiff;

    const premiumDiff =
      Number(this.isCurrentlyPremium(b)) - Number(this.isCurrentlyPremium(a));
    if (premiumDiff !== 0) return premiumDiff;

    const completionDiff =
      Number(b?.profileCompletion || 0) - Number(a?.profileCompletion || 0);
    if (completionDiff !== 0) return completionDiff;

    const activityDiff = this.activityTimestamp(b) - this.activityTimestamp(a);
    if (activityDiff !== 0) return activityDiff;

    const followersDiff =
      this.extractTopFollowersCount(b) - this.extractTopFollowersCount(a);
    if (followersDiff !== 0) return followersDiff;

    const updatedDiff =
      new Date(b?.updatedAt || 0).getTime() -
      new Date(a?.updatedAt || 0).getTime();
    if (updatedDiff !== 0) return updatedDiff;

    return Math.random() - 0.5;
  }

  private visibleInfluencerProfileImages(
    profileImages: any,
    hideGallery: boolean,
  ): any[] {
    const images = Array.isArray(profileImages) ? profileImages : [];
    return hideGallery ? images.slice(0, 1) : images;
  }

  private applyExcludedIds(filter: any, ids: string[]) {
    if (!ids.length) return;
    const excluded = ids.flatMap((id) => {
      const value = String(id || "").trim();
      if (!value) return [];
      return Types.ObjectId.isValid(value)
        ? [value, new Types.ObjectId(value)]
        : [value];
    });
    if (!excluded.length) return;
    filter._id = { ...(filter._id || {}), $nin: excluded };
  }

  private getPrimaryImageKey(images: any): string {
    const first = Array.isArray(images) ? images[0] : images;
    return String(first?.public_id || first?.url || first || "").trim();
  }

  private hasPrimaryProfileImageChanged(before: any, after: any): boolean {
    const beforeKey = this.getPrimaryImageKey(before);
    const afterKey = this.getPrimaryImageKey(after);
    return !!afterKey && beforeKey !== afterKey;
  }

  private async clearProfilePhotoFlags(
    userId: string,
    userType: "Influencer" | "Photographer",
  ) {
    const now = new Date();
    const flagCodes = [
      ...PROFILE_PHOTO_QUALITY_FLAG_CODES,
      ...PROFILE_PHOTO_SAFETY_FLAG_CODES,
    ];

    // Were there open flags before this upload?
    const hadOpenFlags = await this.profileFlagModel.countDocuments({
      userId: String(userId),
      userType,
      status: "Open",
      flagCode: { $in: flagCodes },
    });

    if (hadOpenFlags > 0) {
      await this.profileFlagModel.updateMany(
        {
          userId: String(userId),
          userType,
          status: "Open",
          flagCode: { $in: flagCodes },
        },
        {
          $set: {
            status: "Resolved",
            reviewedBy: "AUTO",
            reviewedAt: now,
            reviewNotes: "Auto-resolved: user re-uploaded profile photo.",
          },
          $push: {
            auditLog: {
              action: "auto_resolved",
              actorId: String(userId),
              actorRole: "user",
              note: "User re-uploaded profile photo after flag.",
              actedAt: now,
            },
          },
        },
      );
      // Re-upload after a flag auto-verifies the photo — no pending queue.
      // Admin must explicitly click "Unverify" to block again.
      const model =
        userType === "Photographer"
          ? this.photographerModel
          : this.influencerModel;
      await model.findByIdAndUpdate(userId, {
        $set: { profilePhotoVerified: true, adminReviewPending: false },
      });
    }
    // If no flags were open this is a clean first-time upload or an update
    // by an already-clean profile — leave profilePhotoVerified unchanged.
  }

  private async clearGalleryFlags(
    userId: string,
    userType: "Influencer" | "Brand" | "Photographer",
  ) {
    const now = new Date();
    await this.profileFlagModel.updateMany(
      {
        userId: String(userId),
        userType,
        status: "Open",
        flagCode: {
          $in: [
            "PORTFOLIO_MISSING",
            "PORTFOLIO_SCREENSHOT",
            "PORTFOLIO_LOW_QUALITY",
            "PORTFOLIO_DUPLICATE",
            "PORTFOLIO_WATERMARK",
          ],
        },
      },
      {
        $set: {
          status: "Resolved",
          reviewedBy: "AUTO",
          reviewedAt: now,
          reviewNotes:
            "Automatically cleared after user uploaded/replaced gallery images.",
        },
        $push: {
          auditLog: {
            action: "auto_resolved",
            actorId: String(userId),
            actorRole: "user",
            note: "User uploaded/replaced gallery images.",
            actedAt: now,
          },
        },
      },
    );
  }

  /**
   * Stage 3A-0: a creator's own profile save must never restore an admin's
   * social/tier verification decision (this replaces autoVerifyTierIfFixed,
   * which resolved the flags and set creatorTierVerified = true on any save).
   *
   * If the creator changed a handle or tier while an ADMIN-opened social/tier
   * flag is open, the change is only noted on that flag's audit log so the
   * admin can see the creator responded — the flag stays Open and
   * creatorTierVerified is untouched. System-opened (createdBy AUTO) data
   * flags are still re-evaluated by ProfileVerificationService's
   * refreshAutomaticFlags, exactly as before.
   */
  private async noteCreatorSocialUpdate(
    userId: string,
    userType: "Influencer" | "Photographer" | "Brand",
    before: any[],
    after: any[],
  ) {
    const changes = socialIdentityChanges(before, after).filter(
      (c) => c.handleChanged || c.tierChanged,
    );
    if (!changes.length) return;
    try {
      await this.profileFlagModel.updateMany(
        {
          userId: String(userId),
          userType,
          status: "Open",
          createdBy: "ADMIN",
          flagCode: { $in: SOCIAL_TIER_VISIBILITY_BLOCK_FLAG_CODES },
        },
        {
          $push: {
            auditLog: {
              action: "creator_updated",
              actorId: String(userId),
              actorRole: "user",
              note: `Creator updated ${changes
                .map(
                  (c) =>
                    `${c.platform || "social"} ${[c.handleChanged && "handle", c.tierChanged && "tier"].filter(Boolean).join("+")}`,
                )
                .join(", ")} — awaiting admin re-verification.`,
              actedAt: new Date(),
            },
          },
        },
      );
    } catch (err: any) {
      console.error(
        "[users] could not note creator social update on flags:",
        err?.message || err,
      );
    }
  }

  /** True if the user has an active premium subscription right now. */
  private isCurrentlyPremium(user: any): boolean {
    if (!user?.isPremium) return false;
    if (!user.premiumEnd) return true;
    return new Date(user.premiumEnd) >= new Date();
  }

  /**
   * Decide whether `viewerId` is allowed to see the brand's social media handles.
   * Rule: opening social links is controlled by viewer plan capabilities.
   */
  async canViewBrandSocialMedia(
    brand: any,
    viewerId?: string | null,
  ): Promise<boolean> {
    if (!brand) return false;
    if (!viewerId) return false;
    if (String(brand._id) === String(viewerId)) return true;
    return this.plansService.canViewSocialLinks(viewerId);
  }

  /** Throw if the user has already reached their maxImages plan limit */
  async checkImageUploadLimit(userId: string, currentCount: number) {
    const limit = await this.plansService.getLimit(userId, "maxProductImages");
    if (currentCount > limit) {
      throw new BadRequestException(
        `Image upload limit reached. Your plan allows ${limit} image(s). Upgrade to upload more.`,
      );
    }
  }

  /** Looks up isPremium/premiumEnd across all three roles for a given id. */
  private async isCurrentlyPremiumById(id: string): Promise<boolean> {
    const influencer = await this.influencerModel
      .findById(id)
      .select("isPremium premiumEnd")
      .lean();
    if (influencer) return this.isCurrentlyPremium(influencer);
    const brand = await this.brandModel
      .findById(id)
      .select("isPremium premiumEnd")
      .lean();
    if (brand) return this.isCurrentlyPremium(brand);
    const photographer = await this.photographerModel
      .findById(id)
      .select("isPremium premiumEnd")
      .lean();
    if (photographer) return this.isCurrentlyPremium(photographer);
    return false;
  }

  /** Current profileVisibility — used by Settings/registration/edit-profile "Privacy & Visibility" controls. */
  async getProfileVisibility(id: string): Promise<{
    profileVisibility: "PUBLIC" | "MEMBERS_ONLY" | "PRIVATE";
    /** False for pre-existing accounts that never explicitly chose — the
     * PUBLIC value above is a display default, not a recorded preference.
     * Frontend uses this to decide whether to show the "who can view your
     * profile?" prompt at login. */
    isSet: boolean;
  }> {
    // .lean() is essential here — a hydrated Mongoose document would apply
    // the schema's default: "PUBLIC" on read, making isSet always true.
    const influencer = await this.influencerModel
      .findById(id)
      .select("profileVisibility")
      .lean();
    if (influencer)
      return {
        profileVisibility: (influencer as any).profileVisibility || "PUBLIC",
        isSet: !!(influencer as any).profileVisibility,
      };
    const brand = await this.brandModel
      .findById(id)
      .select("profileVisibility")
      .lean();
    if (brand)
      return {
        profileVisibility: (brand as any).profileVisibility || "PUBLIC",
        isSet: !!(brand as any).profileVisibility,
      };
    const photographer = await this.photographerModel
      .findById(id)
      .select("profileVisibility")
      .lean();
    if (photographer)
      return {
        profileVisibility: (photographer as any).profileVisibility || "PUBLIC",
        isSet: !!(photographer as any).profileVisibility,
      };
    throw new NotFoundException("User not found");
  }

  /**
   * Who can view this profile at all — see applySearchEligibilityFilter /
   * applyApprovedEligibilityFilter. Setting anything other than PUBLIC also
   * turns off Homepage Feature consent (MEMBERS_ONLY/PRIVATE profiles are
   * never homepage-eligible regardless of featuredInMarketing).
   */
  async setProfileVisibility(
    id: string,
    profileVisibility: "PUBLIC" | "MEMBERS_ONLY" | "PRIVATE",
  ) {
    const update: any = { profileVisibility };
    if (profileVisibility !== "PUBLIC") {
      update.featuredInMarketing = false;
    }
    const influencer = await this.influencerModel
      .findByIdAndUpdate(id, { $set: update }, { new: true })
      .select("_id");
    if (influencer) return update;
    const brand = await this.brandModel
      .findByIdAndUpdate(id, { $set: update }, { new: true })
      .select("_id");
    if (brand) return update;
    const photographer = await this.photographerModel
      .findByIdAndUpdate(id, { $set: update }, { new: true })
      .select("_id");
    if (photographer) return update;
    throw new NotFoundException("User not found");
  }

  /**
   * Self-service "please call me to verify my mobile" ask, for accounts in
   * manual (non-OTP) verification. Just timestamps the request — an admin
   * reads it off the Admin Users table and calls; no automated dialing.
   */
  async requestMobileCallback(id: string) {
    const update = { mobileCallbackRequestedAt: new Date() };
    const influencer = await this.influencerModel
      .findByIdAndUpdate(id, { $set: update }, { new: true })
      .select("_id");
    if (influencer) return update;
    const brand = await this.brandModel
      .findByIdAndUpdate(id, { $set: update }, { new: true })
      .select("_id");
    if (brand) return update;
    const photographer = await this.photographerModel
      .findByIdAndUpdate(id, { $set: update }, { new: true })
      .select("_id");
    if (photographer) return update;
    throw new NotFoundException("User not found");
  }

  /**
   * Apply plan-based visibility filters to a public profile.
   * Hides socialMedia and contact when plan features are disabled.
   */
  applyPlanFilter(profile: any, caps: any) {
    const featureVal = (key: string) => {
      const f = (caps?.features ?? []).find((x: any) => x.key === key);
      return f ? f.value : false;
    };
    const result = { ...profile };
    if (!featureVal("socialMediaVisibility")) {
      result.socialMedia = [];
    }
    if (!featureVal("contactVisibility")) {
      result.contact = null;
      result.phoneNumber = undefined;
    }
    return result;
  }

  async getBrandByName(brandName: string, viewerId?: string | null, viewer?: ProfileViewer | null) {
    const user: any = await this.findBrandByNameOrSlug(brandName);
    if (!canOpenProfile(user, viewer ?? null)) return null;
    if (await this.hasOpenPublicProfileBlock(user._id, "Brand")) return null;
    const allowAccess = await this.canViewBrandSocialMedia(user, viewerId);
    const isPremium = this.isCurrentlyPremium(user);
    const hideGallery = await this.hasOpenGalleryBlock(user._id, "Brand");
    const {
      _id,
      brandName: name,
      foundedYear,
      companySize,
      contactPersonName,
      email,
      phoneNumber,
      categories,
      location,
      socialMedia,
      brandLogo,
      products,
      website,
      googleMapAddress,
      promotionalPrice,
      languages,
      contact,
      profileTraffic,
      verificationStatus,
      verifiedByTrendStarz,
    } = user;
    return {
      _id,
      name,
      email: allowAccess && user?.isEmailVerified ? email : undefined,
      phoneNumber:
        allowAccess && user?.isMobileVerified ? phoneNumber : undefined,
      categories,
      location: location || { state: "" },
      socialMedia: allowAccess ? socialMedia : [],
      socialMediaRestricted: !allowAccess,
      isPremium,
      brandLogo,
      products: hideGallery ? [] : products,
      foundedYear,
      companySize,
      contactPersonName: allowAccess
        ? contactPersonName || undefined
        : undefined,
      website: allowAccess ? website : undefined,
      googleMapAddress,
      promotionalPrice,
      languages,
      contact: allowAccess ? contact : undefined,
      contactRestricted: !allowAccess,
      verificationStatus: verificationStatus || "not_submitted",
      verifiedByTrendStarz: !!verifiedByTrendStarz,
      profileTraffic: profileTraffic || {
        impressions: 0,
        clicks: 0,
        lastImpressionAt: null,
        lastClickAt: null,
      },
    };
  }

  /**
   * Decide whether `viewerId` may view influencer contact details.
   * SINGLE RULE: contact is visible only when the brand has UNLOCKED the invite
   * (premium / paid_collab payment / 1 free unlock).
   */
  private async canViewInfluencerContact(
    influencer: any,
    viewerId?: string | null,
  ): Promise<boolean> {
    if (!viewerId) return false;
    if (String(influencer?._id) === String(viewerId)) return true;

    const brand: any = await this.brandModel
      .findById(viewerId)
      .select("_id brandUsername")
      .lean();
    if (!brand) return false;

    const invite = await this.campaignInviteModel
      .findOne({
        influencerId: influencer._id,
        unlocked: true,
        unlockType: "paid_collab_payment",
        $or: [
          { brandId: brand._id },
          { brandId: String(brand._id) },
          { brandId: brand.brandUsername },
        ],
      })
      .select("_id")
      .lean();

    return !!invite;
  }

  private async canViewInfluencerGender(
    influencer: any,
    viewerId?: string | null,
  ): Promise<boolean> {
    if (!viewerId) return false;
    if (String(influencer?._id) === String(viewerId)) return true;

    const admin: any = await this.userModel
      .findById(viewerId)
      .select("_id role")
      .lean();
    if (admin?.role === "admin" || admin?.role === "ADMIN") return true;

    const inf: any = await this.influencerModel
      .findById(viewerId)
      .select("_id isEmailVerified isMobileVerified")
      .lean();
    if (inf && (inf.isEmailVerified || inf.isMobileVerified)) return true;

    const brand: any = await this.brandModel
      .findById(viewerId)
      .select("_id isEmailVerified isMobileVerified")
      .lean();
    if (brand && (brand.isEmailVerified || brand.isMobileVerified)) return true;

    return false;
  }

  async updateUserImages(
    id: string,
    images: { brandLogo?: any[]; products?: any[]; profileImages?: any[] },
  ) {
    // Influencer logic (unchanged)
    let user = await this.influencerModel.findById(id);
    if (user) {
      if (images.profileImages) {
        // Delete replaced photos from Cloudinary (the brand branch below and
        // updateInfluencerProfile already do; this path left them behind).
        for (const oldImg of Array.isArray(user.profileImages) ? user.profileImages : []) {
          const oldId = oldImg?.public_id;
          if (oldId && !images.profileImages.some((img: any) => img?.public_id === oldId)) {
            try {
              await this.cloudinaryService.deleteImage(oldId);
            } catch (err) {
              console.error("[PATCH] Error deleting old influencer image:", err);
            }
          }
        }
        const shouldReviewPhoto = this.hasPrimaryProfileImageChanged(
          user.profileImages,
          images.profileImages,
        );
        user.profileImages = images.profileImages;
        await user.save();
        if (shouldReviewPhoto) {
          await this.clearProfilePhotoFlags(id, "Influencer");
        }
        if (
          Array.isArray(images.profileImages) &&
          images.profileImages.length > 1
        ) {
          await this.clearGalleryFlags(id, "Influencer");
        }
        return { message: "Influencer images updated", user };
      }
    }
    // Brand logic
    user = await this.brandModel.findById(id);
    if (user) {
      // Remove all old brand logos from Cloudinary if brandLogo is being replaced
      if (user.brandLogo && Array.isArray(user.brandLogo) && images.brandLogo) {
        for (const oldImg of user.brandLogo) {
          if (
            oldImg &&
            oldImg.public_id &&
            !images.brandLogo.some(
              (newImg) => newImg.public_id === oldImg.public_id,
            )
          ) {
            try {
              await this.cloudinaryService.deleteImage(oldImg.public_id);
            } catch (err) {
              console.error("[PATCH] Error deleting old brand logo:", err);
            }
          }
        }
      }
      // Remove all old product images from Cloudinary if products are being replaced
      if (user.products && Array.isArray(user.products) && images.products) {
        for (const oldImg of user.products) {
          if (
            oldImg &&
            oldImg.public_id &&
            !images.products.some(
              (newImg) => newImg.public_id === oldImg.public_id,
            )
          ) {
            try {
              await this.cloudinaryService.deleteImage(oldImg.public_id);
            } catch (err) {
              console.error(
                "[PATCH] Error deleting old brand product image:",
                err,
              );
            }
          }
        }
      }
      // Direct fix: always update brandLogo and products if present
      if (images.brandLogo) {
        user.brandLogo = images.brandLogo;
      }
      if (images.products) {
        user.products = images.products;
      }
      await user.save();
      if (Array.isArray(images.products) && images.products.length > 0) {
        await this.clearGalleryFlags(id, "Brand");
      }
      return { message: "Brand images updated", user };
    }
    return { message: "User not found", id };
  }

  // Helper for removing a specific influencer image (by index)
  async removeInfluencerImage(id: string, imageIdx: number) {
    const user = await this.influencerModel.findById(id);
    if (user && user.profileImages && user.profileImages[imageIdx]) {
      const img = user.profileImages[imageIdx];
      if (img && img.public_id) {
        let publicId = img.public_id;
        if (publicId && !publicId.includes("/"))
          publicId = `uploads/${publicId}`;
        try {
          await this.cloudinaryService.deleteImage(publicId);
          user.profileImages.splice(imageIdx, 1);
          await user.save();
          return { message: "Profile image removed", user };
        } catch (err) {
          console.error("[REMOVE] Error deleting influencer image:", err);
          throw new Error("Failed to remove image");
        }
      }
    }
    return { message: "Image not found or already removed" };
  }

  async getInfluencers(
    page = 1,
    limit = 20,
    viewerId?: string | null,
    lite = false,
    options?: {
      state?: string;
      district?: string;
      creatorType?: string;
      viewerState?: string;
      viewerDistrict?: string;
      viewerCountry?: string;
      smartLocationPriority?: boolean;
      campaignEligible?: boolean;
      category?: string;
      q?: string;
    },
  ) {
    // Public lists: one request can't hand over the whole directory (?limit=100000).
    ({ page, limit } = publicPageArgs(page, limit));
    const skip = (page - 1) * limit;
    const stateFilter = String(options?.state || "").trim();
    const districtFilter = String(options?.district || "").trim();
    const creatorTypeFilter = String(options?.creatorType || "").trim();
    const viewerState = String(options?.viewerState || "").trim();
    const viewerDistrict = String(options?.viewerDistrict || "").trim();
    const viewerCountry = String(options?.viewerCountry || "").trim();
    const categoryFilter = String(options?.category || "").trim();
    const searchQuery = String(options?.q || "").trim();
    const campaignEligibleOnly = !!options?.campaignEligible;
    const hasManualLocationFilter = !!stateFilter || !!districtFilter;
    const viewerContext = await this.resolveViewerLocationContext(viewerId, {
      state: viewerState,
      district: viewerDistrict,
      country: viewerCountry,
      source: viewerId ? "registered_profile" : undefined,
    });
    const useSmartLocationPriority = !hasManualLocationFilter;
    const smartLocationMeta = {
      smartLocationPriorityApplied: useSmartLocationPriority,
      manualLocationFilterApplied: hasManualLocationFilter,
      smartLocationContext: {
        viewerState: viewerContext.state || null,
        viewerDistrict: viewerContext.district || null,
        viewerCountry: viewerContext.country || null,
        source: viewerContext.source || "none",
      },
    };

    const baseFilter: any = { status: "accepted", isDeleted: { $ne: true } };
    const allowSocialLinks =
      await this.plansService.canViewSocialLinks(viewerId);
    if (campaignEligibleOnly) {
      // Campaign invite list: the same account + profile conditions the send check
      // enforces (approved, email AND mobile verified, active, not suspended, photo,
      // location, social tier) — nobody is listed who would then be refused.
      applyDiscoverableProfileFilter(baseFilter, {
        photoField: "profileImages",
        requireSocialTier: true,
        viewerIsAuthenticated: true,
      });
      this.applyExcludedIds(
        baseFilter,
        await this.campaignProfileBlockedIds("Influencer"),
      );
    } else {
      applyDiscoverableProfileFilter(baseFilter, {
        photoField: "profileImages",
        requireSocialTier: true,
        viewerIsAuthenticated: !!viewerId,
      });
      this.applyExcludedIds(
        baseFilter,
        await this.publicProfileBlockedIds("Influencer"),
      );
    }
    if (stateFilter) {
      baseFilter["location.state"] = new RegExp(
        `^${this.escapeRegex(stateFilter)}$`,
        "i",
      );
    }
    if (districtFilter) {
      baseFilter["location.district"] = new RegExp(
        `^${this.escapeRegex(districtFilter)}$`,
        "i",
      );
    }
    if (creatorTypeFilter) {
      // Creator types show on cards only for professional creators, so only they match.
      baseFilter.professionalStatus = true;
      if (creatorTypeFilter.toLowerCase() !== ALL_PROFESSIONAL_CREATORS) {
        baseFilter.creatorTypes = new RegExp(
          `^${this.escapeRegex(creatorTypeFilter)}$`,
          "i",
        );
      }
    }
    if (categoryFilter) {
      const cats = categoryFilter
        .split(",")
        .map((c) => c.trim())
        .filter(Boolean);
      baseFilter.categories =
        cats.length === 1
          ? new RegExp(`^${this.escapeRegex(cats[0])}$`, "i")
          : {
              $in: cats.map((c) => new RegExp(`^${this.escapeRegex(c)}$`, "i")),
            };
    }
    if (searchQuery) {
      const re = new RegExp(this.escapeRegex(searchQuery), "i");
      baseFilter.$and = [
        ...(Array.isArray(baseFilter.$and) ? baseFilter.$and : []),
        {
          $or: [
            { name: re },
            { username: re },
            { email: re },
            { phoneNumber: re },
            { "location.state": re },
            { categories: re },
          ],
        },
      ];
    }

    if (lite) {
      const selection =
        "name username profileImage profileImages categories influencerCategory creatorTypes professionalStatus verificationStatus verifiedByTrendStarz location socialMedia collaborationAvailability isPremium premiumEnd promotionalPrice dateOfBirth firstRegisteredAt createdAt lastLoginAt";
      const projection = this.selectStringToProjection(selection);
      const [pagedRows, total] = await Promise.all([
        this.influencerModel
          .aggregate([
            { $match: baseFilter },
            ...buildSearchRankingStages(viewerContext, {
              invitesCollection: "campaigninvites",
              inviteMatchField: "influencerId",
              reviewsCollection: "reviews",
              reviewTargetType: "influencer",
            }),
            { $skip: skip },
            { $limit: limit },
            { $project: projection },
          ])
          .exec(),
        this.influencerModel.countDocuments(baseFilter),
      ]);

      const auditByUserId = await this.collaborationAuditSummaryMap(
        (pagedRows || []).map((inf: any) => inf?._id),
      );

      const data = await Promise.all(
        (pagedRows || []).map(async (inf: any) => {
          const hideGallery = await this.hasOpenGalleryBlock(
            inf._id,
            "Influencer",
          );
          const visibleProfileImages = this.visibleInfluencerProfileImages(
            inf?.profileImages,
            hideGallery,
          );
          const audit = auditByUserId.get(String(inf._id));
          return {
            ...inf,
            profileImages: visibleProfileImages,
            // Recompute from the live array — the stored singular field is legacy
            // and goes stale the moment profileImages[0] changes (re-upload/recrop).
            profileImage: visibleProfileImages[0]?.url || null,
            isPremium: this.isCurrentlyPremium(inf),
            ageRange: this.computeAgeRangeFromDob(inf?.dateOfBirth),
            // Restricted viewers get platform + tier only (the Follower Tier
            // filter needs it); handles/links/rates stay gated.
            socialMedia: allowSocialLinks
              ? inf?.socialMedia || []
              : restrictedSocialSummary(inf?.socialMedia),
            socialMediaRestricted: !allowSocialLinks,
            dateOfBirth: undefined,
            gender: undefined,
            email: undefined,
            phoneNumber: undefined,
            website: undefined,
            contactRestricted: true,
            ...publicScoreFields(audit, !!viewerId),
          };
        }),
      );

      return { data, total, page, limit, ...smartLocationMeta };
    }

    const receiveCapFor = await this.influencerReceiveCapFor();
    // Never load private fields for another user's list (payout/UPI, documents, admin data).
    const all = await this.influencerModel
      .find(baseFilter)
      // dateOfBirth only to compute ageRange — the output blanks it.
      .select(privateProfileExclusion(["dateOfBirth"]))
      .lean();

    // Invite lists hide creators whose monthly slots are all used (the send check refuses them).
    const fullyBooked = await fullyBookedCreatorIds(
      this.campaignInviteModel,
      all,
      receiveCapFor,
    );
    const eligible = all.filter((inf: any) => !fullyBooked.has(String(inf._id)));

    eligible.sort((a: any, b: any) => this.compareSearchRank(a, b, viewerContext));

    const total = eligible.length;
    const pageItems = eligible.slice(skip, skip + limit);
    const data = await Promise.all(
      pageItems.map(async (inf: any) => {
        const isPremium = this.isCurrentlyPremium(inf);
        const allowContact = await this.canViewInfluencerContact(inf, viewerId);
        const hideGallery = await this.hasOpenGalleryBlock(
          inf._id,
          "Influencer",
        );
        const ageRange = this.computeAgeRangeFromDob(inf?.dateOfBirth);
        const visibleProfileImages = this.visibleInfluencerProfileImages(
          inf?.profileImages,
          hideGallery,
        );
        return {
          ...inf,
          profileImages: visibleProfileImages,
          // Recompute from the live array — the stored singular field is legacy
          // and goes stale the moment profileImages[0] changes (re-upload/recrop).
          profileImage: visibleProfileImages[0]?.url || null,
          isPremium,
          // Restricted viewers get platform + tier only (the Follower Tier
          // filter needs it); handles/links/rates stay gated.
          socialMedia: allowSocialLinks
            ? inf?.socialMedia || []
            : restrictedSocialSummary(inf?.socialMedia),
          socialMediaRestricted: !allowSocialLinks,
          ageRange,
          gender: undefined,
          verificationDocuments: undefined,
          verificationAdminNotes: undefined,
          verificationAuditLog: undefined,
          verificationDisclaimerAccepted: undefined,
          email: allowContact && inf?.isEmailVerified ? inf.email : undefined,
          phoneNumber:
            allowContact && inf?.isMobileVerified ? inf.phoneNumber : undefined,
          website: allowContact ? inf.website : undefined,
          dateOfBirth: undefined,
          contactRestricted: !allowContact,
        };
      }),
    );
    return { data, total, page, limit, ...smartLocationMeta };
  }

  private computeAgeRangeFromDob(dob: unknown): string | null {
    if (!dob) return null;
    const birth = new Date(String(dob));
    if (Number.isNaN(birth.getTime())) return null;

    const now = new Date();
    let age = now.getFullYear() - birth.getFullYear();
    const monthDiff = now.getMonth() - birth.getMonth();
    if (monthDiff < 0 || (monthDiff === 0 && now.getDate() < birth.getDate())) {
      age--;
    }

    if (age < 0) return null;
    if (age <= 24) return "18-24";
    if (age <= 34) return "25-34";
    if (age <= 44) return "35-44";
    return "45+";
  }

  private extractTopFollowersCount(user: any): number {
    const platforms = Array.isArray(user?.socialMedia) ? user.socialMedia : [];
    return platforms.reduce((max: number, sm: any) => {
      const followers = Number(sm?.followersCount || 0);
      return followers > max ? followers : max;
    }, 0);
  }

  /**
   * Monthly invite cap per influencer (free vs pro plan — plans looked up by type,
   * since the free plan's code changed from influencer-free to influencer-starter;
   * own key first, else the shared per-campaign value). -1 = unlimited.
   */
  private async influencerReceiveCapFor(): Promise<(inf: any) => number> {
    let freeReceiveCap = 1;
    let proReceiveCap = 10;
    try {
      const [freePlan, proPlan] = await Promise.all([
        this.plansService.findFreePlanForUserType("Influencer"),
        this.plansService.findProPlanForUserType("Influencer"),
      ]);
      freeReceiveCap =
        receivedInvitesPerMonthFrom(freePlan?.limits) ?? freeReceiveCap;
      proReceiveCap =
        receivedInvitesPerMonthFrom(proPlan?.limits) ?? proReceiveCap;
    } catch {
      // fall back to the defaults above
    }
    return (inf: any) =>
      this.isCurrentlyPremium(inf) ? proReceiveCap : freeReceiveCap;
  }

  async searchInfluencers(query: {
    q?: string;
    category?: string;
    creatorType?: string;
    state?: string;
    page?: number;
    limit?: number;
    viewerId?: string | null;
  }) {
    const filter: any = { status: "accepted" };
    // This endpoint is JwtAuthGuard-protected — caller is always logged in.
    this.applyPublicDiscoveryEligibilityFilter(filter, true);
    this.applyExcludedIds(
      filter,
      await this.publicProfileBlockedIds("Influencer"),
    );
    if (query.q) {
      const escaped = this.escapeRegex(query.q);
      filter.$or = [
        { name: new RegExp(escaped, "i") },
        { username: new RegExp(escaped, "i") },
      ];
    }
    if (query.category) {
      filter.categories = query.category;
    }
    if (query.creatorType) {
      filter.creatorTypes = new RegExp(
        `^${this.escapeRegex(query.creatorType)}$`,
        "i",
      );
    }
    if (query.state) {
      filter["location.state"] = new RegExp(
        `^${this.escapeRegex(query.state)}$`,
        "i",
      );
    }
    const page = Math.max(1, Number(query.page) || 1);
    const limit = Math.min(50, Math.max(1, Number(query.limit) || 20));
    const skip = (page - 1) * limit;
    // Public card fields only — never email, phone, payout/UPI, documents or admin data.
    const [data, total, allowSocial] = await Promise.all([
      this.influencerModel
        .find(filter)
        .select(PUBLIC_INFLUENCER_CARD_FIELDS)
        .lean()
        .skip(skip)
        .limit(limit),
      this.influencerModel.countDocuments(filter),
      this.plansService.canViewSocialLinks(query.viewerId ?? null),
    ]);
    const normalized = await Promise.all(
      (data || []).map(async (inf: any) => {
        const hideGallery = await this.hasOpenGalleryBlock(
          inf._id,
          "Influencer",
        );
        const { isPremium, premiumEnd, ...card } = inf;
        return {
          ...card,
          profileImages: this.visibleInfluencerProfileImages(
            inf?.profileImages,
            hideGallery,
          ),
          isPremium: this.isCurrentlyPremium(inf),
          // Same as Search/profile: restricted viewers get platform + tier only.
          socialMedia: allowSocial ? inf.socialMedia : restrictedSocialSummary(inf.socialMedia),
          socialMediaRestricted: !allowSocial,
        };
      }),
    );
    return { data: normalized, total, page, limit };
  }

  // Place this inside UsersService class
  async getInfluencerByUsername(username: string, viewerId?: string | null, viewer?: ProfileViewer | null) {
    const user: any = await this.influencerModel.findOne({ username }).lean();
    if (!canOpenProfile(user, viewer ?? null)) return null;
    if (await this.hasOpenPublicProfileBlock(user._id, "Influencer"))
      return null;
    const [allowContact, allowGender, allowSocial] = await Promise.all([
      this.canViewInfluencerContact(user, viewerId),
      this.canViewInfluencerGender(user, viewerId),
      this.plansService.canViewSocialLinks(viewerId),
    ]);
    const hideGallery = await this.hasOpenGalleryBlock(user._id, "Influencer");
    const isPremium = this.isCurrentlyPremium(user);
    const {
      _id,
      name,
      username: userUsername,
      profileImage,
      profileImages,
      email,
      phoneNumber,
      website,
      categories,
      influencerCategory,
      creatorTypes,
      professionalStatus,
      expertiseArea,
      verificationStatus,
      verifiedByTrendStarz,
      location,
      socialMedia,
      collaborationAvailability,
      promotionalPrice,
      profileTraffic,
    } = user;
    const visibleProfileImages =
      hideGallery && Array.isArray(profileImages)
        ? profileImages.slice(0, 1)
        : profileImages || [];
    return {
      _id,
      name,
      username: userUsername,
      // Recompute from the live array — the stored singular field is legacy
      // and goes stale the moment profileImages[0] changes (re-upload/recrop).
      profileImage: visibleProfileImages[0]?.url || profileImage || null,
      profileImages: visibleProfileImages,
      email: allowContact && user?.isEmailVerified ? email : undefined,
      phoneNumber:
        allowContact && user?.isMobileVerified ? phoneNumber : undefined,
      website: allowContact ? website : undefined,
      contactRestricted: !allowContact,
      categories,
      influencerCategory: influencerCategory || "",
      creatorTypes: Array.isArray(creatorTypes) ? creatorTypes : [],
      professionalStatus: !!professionalStatus,
      expertiseArea: expertiseArea || "",
      verificationStatus: verificationStatus || "not_submitted",
      verifiedByTrendStarz: !!verifiedByTrendStarz,
      location: location || { state: "" },
      // Restricted viewers get platform + tier only (no handles, links or rates) —
      // same as Search, so the profile's TIER and platform count aren't empty.
      socialMedia: allowSocial
        ? socialMedia
        : restrictedSocialSummary(socialMedia),
      socialMediaRestricted: !allowSocial,
      collaborationAvailability: collaborationAvailability || null,
      isPremium,
      gender: allowGender ? user.gender || undefined : undefined,
      promotionalPrice,
      profileTraffic: profileTraffic || {
        impressions: 0,
        clicks: 0,
        lastImpressionAt: null,
        lastClickAt: null,
      },
    };
  }
  async getInfluencerById(id: string, viewerId?: string | null, viewer?: ProfileViewer | null) {
    const user: any = await this.influencerModel.findById(id).lean();
    if (!canOpenProfile(user, viewer ?? null)) return null;
    if (await this.hasOpenPublicProfileBlock(user._id, "Influencer"))
      return null;
    const [allowContact, allowGender, allowSocial] = await Promise.all([
      this.canViewInfluencerContact(user, viewerId),
      this.canViewInfluencerGender(user, viewerId),
      this.plansService.canViewSocialLinks(viewerId),
    ]);
    const hideGallery = await this.hasOpenGalleryBlock(user._id, "Influencer");
    const isPremium = this.isCurrentlyPremium(user);
    const {
      _id,
      name,
      username,
      profileImage,
      profileImages,
      email,
      phoneNumber,
      website,
      promotionalPrice,
      categories,
      influencerCategory,
      creatorTypes,
      professionalStatus,
      expertiseArea,
      verificationStatus,
      verifiedByTrendStarz,
      location,
      socialMedia,
      collaborationAvailability,
      profileTraffic,
    } = user;
    const visibleProfileImagesById =
      hideGallery && Array.isArray(profileImages)
        ? profileImages.slice(0, 1)
        : profileImages || [];
    return {
      _id,
      name,
      username,
      // Recompute from the live array — the stored singular field is legacy
      // and goes stale the moment profileImages[0] changes (re-upload/recrop).
      profileImage: visibleProfileImagesById[0]?.url || profileImage || null,
      profileImages: visibleProfileImagesById,
      email: allowContact && user?.isEmailVerified ? email : undefined,
      phoneNumber:
        allowContact && user?.isMobileVerified ? phoneNumber : undefined,
      website: allowContact ? website : undefined,
      contactRestricted: !allowContact,
      categories,
      influencerCategory: influencerCategory || "",
      creatorTypes: Array.isArray(creatorTypes) ? creatorTypes : [],
      professionalStatus: !!professionalStatus,
      expertiseArea: expertiseArea || "",
      verificationStatus: verificationStatus || "not_submitted",
      verifiedByTrendStarz: !!verifiedByTrendStarz,
      location: location || { state: "" },
      // Restricted viewers get platform + tier only (no handles, links or rates) —
      // same as Search, so the profile's TIER and platform count aren't empty.
      socialMedia: allowSocial
        ? socialMedia
        : restrictedSocialSummary(socialMedia),
      socialMediaRestricted: !allowSocial,
      collaborationAvailability: collaborationAvailability || null,
      isPremium,
      gender: allowGender ? user.gender || undefined : undefined,
      promotionalPrice,
      profileTraffic: profileTraffic || {
        impressions: 0,
        clicks: 0,
        lastImpressionAt: null,
        lastClickAt: null,
      },
    };
  }

  // Public homepage stats are identical for every visitor and take ~1s of
  // counting to compute, so serve a cached copy and refresh it in the
  // background once it's older than the TTL (stale-while-revalidate).
  private static readonly PLATFORM_STATS_TTL_MS = 10 * 60 * 1000;
  private platformStatsCache: { value: any; at: number } | null = null;
  private platformStatsInflight: Promise<any> | null = null;

  async getPlatformStats() {
    const cached = this.platformStatsCache;
    if (cached && Date.now() - cached.at < UsersService.PLATFORM_STATS_TTL_MS) {
      return cached.value;
    }
    const refresh = this.refreshPlatformStats();
    if (cached) {
      refresh.catch(() => {}); // keep serving the last good copy if a refresh fails
      return cached.value;
    }
    return refresh;
  }

  onModuleInit(): void {
    this.warmPlatformStats();
  }

  /** Warms the cache so the first homepage visit after a restart is fast too. */
  warmPlatformStats(): void {
    this.refreshPlatformStats().catch(() => {});
  }

  private refreshPlatformStats(): Promise<any> {
    if (!this.platformStatsInflight) {
      this.platformStatsInflight = this.computePlatformStats()
        .then((value) => {
          this.platformStatsCache = { value, at: Date.now() };
          return value;
        })
        .finally(() => {
          this.platformStatsInflight = null;
        });
    }
    return this.platformStatsInflight;
  }

  private async computePlatformStats() {
    const influencerFilter: any = { status: "accepted" };
    this.applyPublicDiscoveryEligibilityFilter(influencerFilter);
    this.applyExcludedIds(
      influencerFilter,
      await this.publicProfileBlockedIds("Influencer"),
    );

    const verifiedInfluencerFilter = {
      ...influencerFilter,
      $or: [{ verifiedByTrendStarz: true }, { verificationStatus: "approved" }],
    };

    const photographerFilter: any = {
      status: "accepted",
      isDeleted: { $ne: true },
    };
    this.applyPublicDiscoveryEligibilityFilter(photographerFilter);
    this.applyExcludedIds(
      photographerFilter,
      await this.publicProfileBlockedIds("Photographer"),
    );

    const verifiedPhotographerFilter = {
      ...photographerFilter,
      $or: [{ verifiedByTrendStarz: true }, { verificationStatus: "approved" }],
    };

    const brandFilter: any = { status: "accepted" };
    this.applyBrandDiscoveryEligibilityFilter(brandFilter);
    this.applyExcludedIds(
      brandFilter,
      await this.publicProfileBlockedIds("Brand"),
    );

    const verifiedBrandFilter = {
      ...brandFilter,
      $or: [{ verifiedByTrendStarz: true }, { verificationStatus: "approved" }],
    };

    const [
      totalInfluencers,
      verifiedInfluencers,
      totalPhotographers,
      verifiedPhotographers,
      totalBrands,
      verifiedBrands,
      totalCampaigns,
      ratingAgg,
      escrowAgg,
      influencerDistricts,
      photographerDistricts,
      brandDistricts,
      influencerCategoryAgg,
      creatorTypeAgg,
    ] = await Promise.all([
      this.influencerModel.countDocuments(influencerFilter),
      this.influencerModel.countDocuments(verifiedInfluencerFilter),
      this.photographerModel.countDocuments(photographerFilter),
      this.photographerModel.countDocuments(verifiedPhotographerFilter),
      this.brandModel.countDocuments(brandFilter),
      this.brandModel.countDocuments(verifiedBrandFilter),
      this.campaignModel.countDocuments({}),
      this.reviewModel.aggregate([
        { $match: { status: "approved" } },
        { $group: { _id: null, avg: { $avg: "$rating" }, count: { $sum: 1 } } },
      ]),
      // Brand money actually collected and held for creators.
      this.campaignTransactionModel.aggregate([
        { $match: { collectionStatus: "verified" } },
        { $group: { _id: null, total: { $sum: "$agreedAmount" } } },
      ]),
      this.influencerModel.distinct("location.district", influencerFilter),
      this.photographerModel.distinct("location.district", photographerFilter),
      this.brandModel.distinct("location.district", brandFilter),
      // Same public filter as totalInfluencers, so each niche count matches what Search shows.
      this.influencerModel.aggregate([
        { $match: influencerFilter },
        { $unwind: "$categories" },
        { $group: { _id: "$categories", count: { $sum: 1 } } },
      ]),
      // Creator types count only professional creators — the same rule as the filter.
      this.influencerModel.aggregate([
        { $match: { ...influencerFilter, professionalStatus: true } },
        {
          $facet: {
            total: [{ $count: "n" }],
            types: [
              { $unwind: "$creatorTypes" },
              { $group: { _id: "$creatorTypes", count: { $sum: 1 } } },
            ],
          },
        },
      ]),
    ]);

    const influencerCreatorTypeCounts: Record<string, number> = {};
    for (const row of creatorTypeAgg[0]?.types || []) {
      const name = String(row?._id || "").trim();
      if (name) influencerCreatorTypeCounts[name] = (influencerCreatorTypeCounts[name] || 0) + row.count;
    }
    const professionalCreatorCount = creatorTypeAgg[0]?.total?.[0]?.n || 0;

    const influencerCategoryCounts: Record<string, number> = {};
    for (const row of influencerCategoryAgg) {
      const name = String(row?._id || "").trim();
      if (name) influencerCategoryCounts[name] = (influencerCategoryCounts[name] || 0) + row.count;
    }

    // Cities = distinct districts across all publicly visible profiles.
    const totalCities = new Set(
      [...influencerDistricts, ...photographerDistricts, ...brandDistricts]
        .map((d: any) => String(d || "").trim().toLowerCase())
        .filter(Boolean),
    ).size;

    return {
      totalInfluencers,
      verifiedInfluencers,
      totalPhotographers,
      verifiedPhotographers,
      totalBrands,
      verifiedBrands,
      totalCampaigns,
      averageRating: ratingAgg[0]?.avg
        ? Math.round(ratingAgg[0].avg * 10) / 10
        : 0,
      ratingCount: ratingAgg[0]?.count || 0,
      // Rupees (rows store paise), and public only once it's big enough to be a
      // homepage stat — below that the exact business figure stays private.
      creatorEscrowTotal: publicEscrowRupees(escrowAgg[0]?.total || 0),
      totalCities,
      influencerCategoryCounts,
      influencerCreatorTypeCounts,
      professionalCreatorCount,
    };
  }

  private static readonly FEATURED_INFLUENCER_FIELDS =
    "name username profileImage profileImages categories influencerCategory creatorTypes professionalStatus isPremium promotionalPrice verificationStatus verifiedByTrendStarz location socialMedia";

  private static readonly FEATURED_BRAND_FIELDS =
    "brandName brandUsername brandLogo categories isPremium promotionalPrice verificationStatus verifiedByTrendStarz location adminTags";

  /** Eligible-only, weighted-score selection for the Welcome Page "Featured Influencers" section. */
  async getFeaturedInfluencers(
    limit = 8,
    viewerIsAuthenticated = false,
    viewerLocation?: ViewerLocationContext,
  ) {
    const filter: any = {};
    applyApprovedEligibilityFilter(filter, {
      photoField: "profileImages",
      requireSocialTier: true,
      viewerIsAuthenticated,
      // Featured creators are available when the profile is Public, approved,
      // complete, and Premium is active.
      requirePremium: true,
      requirePublic: true,
    });
    this.applyExcludedIds(
      filter,
      await this.publicProfileBlockedIds("Influencer"),
    );
    return fetchFeaturedProfilesByScore(
      this.influencerModel,
      filter,
      UsersService.FEATURED_INFLUENCER_FIELDS,
      limit,
      {
        from: "campaigninvites",
        matchField: "influencerId",
        statusIn: [
          "accepted",
          "payment_confirmed",
          "working",
          "submitted",
          "completed",
        ],
        dateField: "updatedAt",
        windowDays: 30,
      },
      viewerLocation,
    );
  }

  /** Eligible-only, weighted-score selection for the Welcome Page "Featured Brands" section. */
  async getFeaturedBrands(
    limit = 6,
    viewerIsAuthenticated = false,
    viewerLocation?: ViewerLocationContext,
  ) {
    const filter: any = {};
    applyApprovedEligibilityFilter(filter, {
      photoField: "brandLogo",
      requireSocialTier: false,
      viewerIsAuthenticated,
      requirePremium: true,
      requirePublic: true,
    });
    this.applyExcludedIds(filter, await this.publicProfileBlockedIds("Brand"));
    const featured: any[] = await fetchFeaturedProfilesByScore(
      this.brandModel,
      filter,
      UsersService.FEATURED_BRAND_FIELDS,
      limit,
      {
        from: "campaigns",
        matchField: "brandId",
        statusIn: ["active", "completed"],
        dateField: "createdAt",
        windowDays: 60,
      },
      viewerLocation,
    );
    // Shown on the public homepage: internal tags (partner, early access, test) stay private.
    return featured.map((brand) => ({ ...brand, adminTags: publicAdminTags(brand.adminTags) }));
  }

  async getBrands(
    page = 1,
    limit = 20,
    viewerId?: string | null,
    lite = false,
  ) {
    // Public lists: one request can't hand over the whole directory (?limit=100000).
    ({ page, limit } = publicPageArgs(page, limit));
    const skip = (page - 1) * limit;
    const filter: any = { status: "accepted" };
    this.applyBrandDiscoveryEligibilityFilter(filter, !!viewerId);
    this.applyExcludedIds(filter, await this.publicProfileBlockedIds("Brand"));

    if (lite) {
      const [rows, total] = await Promise.all([
        this.brandModel
          .find(filter)
          .select(
            "brandName brandLogo categories location isPremium premiumEnd promotionalPrice adminTags socialMedia verifiedByTrendStarz verificationStatus",
          )
          .sort({ updatedAt: -1 })
          .skip(skip)
          .limit(limit)
          .lean(),
        this.brandModel.countDocuments(filter),
      ]);

      const data = (rows || []).map((brand: any) => ({
        ...brand,
        adminTags: publicAdminTags(brand.adminTags),
        isPremium: this.isCurrentlyPremium(brand),
        socialMedia: Array.isArray(brand?.socialMedia)
          ? brand.socialMedia.map((sm: any) => ({
              platform: sm?.platform || "",
            }))
          : [],
        socialMediaRestricted: true,
        email: undefined,
        phoneNumber: undefined,
        website: undefined,
        contactRestricted: true,
      }));

      return { data, total, page, limit };
    }
    const [data, total] = await Promise.all([
      this.brandModel
        .find(filter)
        // Other users' view: no payout, admin notes, commission, verification
        // documents or account-activity fields (this returned whole records).
        .select(BRAND_LIST_EXCLUSION)
        .lean()
        .skip(skip)
        .limit(limit),
      this.brandModel.countDocuments(filter),
    ]);
    const filtered = await Promise.all(
      (data || []).map(async (rawBrand: any) => {
        const brand = { ...rawBrand, adminTags: publicAdminTags(rawBrand.adminTags) };
        const { foundedYear, companySize, ...brandForList } = brand;
        const isPremium = this.isCurrentlyPremium(brand);
        const hideGallery = await this.hasOpenGalleryBlock(brand._id, "Brand");
        const visibleBrand = {
          ...brandForList,
          products: hideGallery ? [] : brandForList.products,
        };
        const allow = await this.canViewBrandSocialMedia(brand, viewerId);
        if (!allow) {
          return {
            ...visibleBrand,
            isPremium,
            socialMedia: [],
            socialMediaRestricted: true,
            email: undefined,
            phoneNumber: undefined,
            website: undefined,
            contactRestricted: true,
          };
        }
        return {
          ...visibleBrand,
          isPremium,
          email: brand?.isEmailVerified ? brand?.email : undefined,
          phoneNumber: brand?.isMobileVerified ? brand?.phoneNumber : undefined,
          socialMediaRestricted: false,
          contactRestricted: false,
        };
      }),
    );
    return { data: filtered, total, page, limit };
  }

  async acceptUser(id: string) {
    const update = { status: "accepted", declineReason: "" };
    const influencer = await this.influencerModel.findByIdAndUpdate(id, update, {
      new: true,
    });
    if (influencer) return { message: "User accepted", user: influencer };
    const brand = await this.brandModel.findByIdAndUpdate(id, update, {
      new: true,
    });
    if (brand) return { message: "User accepted", user: brand };
    const photographer = await this.photographerModel.findByIdAndUpdate(
      id,
      update,
      { new: true },
    );
    if (photographer) return { message: "User accepted", user: photographer };
    return { message: "User not found", id };
  }

  async declineUser(id: string, reason?: string) {
    const update = { status: "declined", declineReason: String(reason || "").trim() };
    const influencer = await this.influencerModel.findByIdAndUpdate(id, update, {
      new: true,
    });
    if (influencer) return { message: "User declined", user: influencer };
    const brand = await this.brandModel.findByIdAndUpdate(id, update, {
      new: true,
    });
    if (brand) return { message: "User declined", user: brand };
    const photographer = await this.photographerModel.findByIdAndUpdate(
      id,
      update,
      { new: true },
    );
    if (photographer) return { message: "User declined", user: photographer };
    return { message: "User not found", id };
  }

  /**
   * Undo a soft/self delete: the account returns to the status it had (an approved
   * creator stays approved), else "pending" for older rows that didn't record it.
   */
  async restoreUser(id: string) {
    for (const model of [this.influencerModel, this.brandModel, this.photographerModel]) {
      const current: any = await model.findById(id).select("statusBeforeDeletion").lean();
      if (!current) continue;
      const previous = String(current.statusBeforeDeletion || "");
      const status =
        previous && !["deleted", "deletion_pending"].includes(previous) ? previous : "pending";
      const user = await model.findByIdAndUpdate(
        id,
        {
          status,
          isDeleted: false,
          deletedAt: null,
          declineReason: "",
          statusBeforeDeletion: "",
          restoredAt: new Date(),
        },
        { new: true },
      );
      invalidateAccountStatusCache(id);
      return { message: "User restored", user };
    }
    return { message: "User not found", id };
  }

  async deleteUser(id: string, status: "deleted" | "deletion_pending" = "deleted") {
    // Try influencer first
    let user: any = await this.influencerModel.findById(id);
    let userType: "Influencer" | "Brand" | "Photographer" | null = user
      ? "Influencer"
      : null;
    if (!user) {
      user = await this.brandModel.findById(id);
      userType = user ? "Brand" : null;
    }
    if (!user) {
      user = await this.photographerModel.findById(id);
      userType = user ? "Photographer" : null;
    }
    if (!user || !userType) return { message: "User not found", id };

    // --- SNAPSHOT LOGIC: Only if user has at least one payment, and only if deleting (soft delete) ---
    const paymentModel =
      (this as any).paymentModel || (global as any).paymentModel;
    if (paymentModel) {
      // Find all payments for this user
      const payments = await paymentModel.find({ userId: id });
      if (payments.length > 0) {
        // Build snapshot
        const userSnapshot = {
          name: user.name || user.brandName,
          email: user.email,
        };
        for (const payment of payments) {
          if (
            !payment.userSnapshot ||
            !payment.userSnapshot.name ||
            !payment.userSnapshot.email
          ) {
            payment.userSnapshot = userSnapshot;
            await payment.save();
          }
        }
      }
    }

    const publicIds = this.prepareSoftDeletedMediaSnapshot(user, userType);

    // Soft delete — saved BEFORE any media is removed, so a failed save can
    // never leave an active account with its images already gone.
    if (!user.isDeleted && !["deleted", "deletion_pending"].includes(String(user.status))) {
      user.statusBeforeDeletion = String(user.status || "");
    }
    user.isDeleted = true;
    user.deletedAt = new Date();
    user.status = status;
    user.featuredInMarketing = false;
    await user.save();
    invalidateAccountStatusCache(id);
    await this.removeStoredMedia(publicIds);

    return {
      message:
        "User soft deleted; profile image retained and gallery/product media cleaned",
      removedImages: publicIds.length,
    };
  }

  /**
   * Self-service "Delete Account" (Settings → Delete Account). Verifies the
   * caller's password, then soft-deletes with status "deletion_pending" —
   * distinct from admin's "deleted" so the account can still log back in
   * during the grace period specifically to cancel (see JwtAuthGuard +
   * @AllowPendingDeletion, and cancelSelfDeletion below). Hard-delete runs
   * automatically once the grace period passes — see
   * cleanupExpiredSelfDeletionRequests.
   */
  /**
   * "Email me a code instead" — for a signed-in user who forgot their password.
   * A 6-digit code (5 minutes, single use, rate-limited by the OTP store) goes to
   * the account's own email; entering it confirms the deletion like the password.
   */
  async sendSelfDeletionCode(id: string): Promise<{ sentTo: string }> {
    let user: any = await this.influencerModel.findById(id).select("email").lean();
    if (!user) user = await this.brandModel.findById(id).select("email").lean();
    if (!user) user = await this.photographerModel.findById(id).select("email").lean();
    if (!user?.email) throw new NotFoundException("User not found");
    // Say why now, rather than after they've typed the code.
    const blocker = await this.selfDeletionBlocker(id);
    if (blocker) throw new BadRequestException(blocker);
    const code = await this.otpStore.issueCode(selfDeletionCodeKey(id));
    await sendAppEmail({
      to: String(user.email),
      ...deleteAccountCodeTemplate({ otp: code, expiryMinutes: 5 }),
      requestedByUser: true,
    });
    return { sentTo: maskEmail(String(user.email)) };
  }

  async requestSelfDeletion(id: string, password: string, code = "") {
    let user: any = await this.influencerModel.findById(id, "+password");
    if (!user) user = await this.brandModel.findById(id, "+password");
    if (!user) user = await this.photographerModel.findById(id, "+password");
    if (!user) throw new NotFoundException("User not found");

    // Either the password or the emailed code confirms it.
    if (String(code || "").trim()) {
      const result = await this.otpStore.verifyCode(
        "self-delete",
        selfDeletionCodeKey(id),
        String(code).trim(),
      );
      if (!result.ok) {
        throw new BadRequestException("That code is wrong or has expired. Request a new one.");
      }
    } else {
      const isMatch = await bcrypt.compare(password || "", user.password);
      if (!isMatch) throw new BadRequestException("Incorrect password");
    }

    const blocker = await this.selfDeletionBlocker(id);
    if (blocker) throw new BadRequestException(blocker);

    await this.deleteUser(id, "deletion_pending");
    return {
      message: "Account scheduled for deletion",
      gracePeriodDays: SELF_DELETION_GRACE_PERIOD_DAYS,
    };
  }

  /**
   * Open work or money stops a self-deletion: anonymizing would erase the creator's
   * UPI (unpayable) or leave creators/refunds with a host that's gone.
   */
  async selfDeletionBlocker(id: string): Promise<string | null> {
    const work = await this.campaignInviteModel
      .findOne(openWorkFilter(id))
      .select("_id")
      .lean();
    if (work) {
      return "You have a campaign in progress. Finish it, or ask the other side to end it, before deleting your account.";
    }
    const money = await this.campaignTransactionModel
      .findOne(openMoneyFilter(id))
      .select("_id")
      .lean();
    if (money) {
      return "A payment, payout or refund involving you isn't settled yet. Please wait until it's done, or contact TrendStarZ support.";
    }
    return null;
  }

  /** Cancels a pending self-deletion request — same reset as admin restoreUser. */
  async cancelSelfDeletion(id: string) {
    return this.restoreUser(id);
  }

  async getSelfDeletionStatus(id: string): Promise<{
    deletionPending: boolean;
    deletedAt: Date | null;
    gracePeriodEndsAt: Date | null;
  }> {
    let user: any = await this.influencerModel
      .findById(id)
      .select("isDeleted status deletedAt");
    if (!user)
      user = await this.brandModel
        .findById(id)
        .select("isDeleted status deletedAt");
    if (!user)
      user = await this.photographerModel
        .findById(id)
        .select("isDeleted status deletedAt");
    if (!user) throw new NotFoundException("User not found");

    const pending = user.status === "deletion_pending";
    const deletedAt = user.deletedAt ? new Date(user.deletedAt) : null;
    const gracePeriodEndsAt =
      pending && deletedAt
        ? new Date(
            deletedAt.getTime() +
              SELF_DELETION_GRACE_PERIOD_DAYS * 24 * 60 * 60 * 1000,
          )
        : null;

    return { deletionPending: pending, deletedAt, gracePeriodEndsAt };
  }

  /**
   * Automatically anonymizes (see anonymizeUser) accounts whose self-requested
   * deletion grace period has passed — PII and media are stripped, but the
   * row is kept so Payment/Campaign/CampaignInvite records that reference it
   * still resolve for reporting/audit. Admin-initiated deletions (status
   * "deleted") are anonymized the same way once they have stayed deleted for
   * ADMIN_SOFT_DELETE_RETENTION_DAYS (retention decision 2026-10-26); a genuine
   * hard delete is still the Deleted Users → Delete Permanently flow.
   */
  @Cron("0 1 * * *", { timeZone: "Asia/Kolkata" })
  @SingleInstance()
  async cleanupExpiredSelfDeletionRequestsCron() {
    try {
      const result = await this.cleanupExpiredSelfDeletionRequests();
      if (result.deleted > 0) {
        console.log(
          `[cleanupExpiredSelfDeletionRequestsCron] Anonymized ${result.deleted} account(s) past their self-deletion grace period.`,
        );
      }
      const stale = await this.anonymizeStaleSoftDeleted();
      const flags = await this.deleteOldResolvedFlags();
      if (stale.anonymized || flags.deleted) {
        console.log(
          `[retention] Anonymized ${stale.anonymized} long-deleted account(s); removed ${flags.deleted} old resolved flag(s).`,
        );
      }
    } catch (e) {
      console.error("cleanupExpiredSelfDeletionRequestsCron failed:", e);
    }
  }

  /**
   * Retention (decided 2026-10-26): an account an admin soft-deleted and nobody
   * restored for ADMIN_SOFT_DELETE_RETENTION_DAYS is anonymized — personal data
   * gone, payment/collaboration history kept. Waits while work or money is open.
   */
  async anonymizeStaleSoftDeleted(now = new Date()): Promise<{ anonymized: number; waiting: number }> {
    const cutoff = new Date(now.getTime() - ADMIN_SOFT_DELETE_RETENTION_DAYS * 24 * 60 * 60 * 1000);
    const query = { isDeleted: true, status: "deleted", anonymized: { $ne: true }, deletedAt: { $lte: cutoff } };
    const rows = (
      await Promise.all(
        [this.influencerModel, this.brandModel, this.photographerModel].map((m) => m.find(query).select("_id").lean()),
      )
    ).flat();
    let anonymized = 0;
    let waiting = 0;
    for (const row of rows as any[]) {
      const id = String(row._id);
      try {
        const blocker = await this.selfDeletionBlocker(id);
        if (blocker) {
          waiting += 1;
          console.warn(`[retention] ${id} not anonymized yet: ${blocker}`);
          continue;
        }
        await this.anonymizeUser(id);
        anonymized += 1;
      } catch (e) {
        console.error(`[retention] Failed to anonymize ${id}:`, e);
      }
    }
    return { anonymized, waiting };
  }

  /** Retention (decided 2026-10-26): resolved or ignored profile flags go after a year. */
  async deleteOldResolvedFlags(now = new Date()): Promise<{ deleted: number }> {
    const cutoff = new Date(now.getTime() - RESOLVED_FLAG_RETENTION_DAYS * 24 * 60 * 60 * 1000);
    const res = await this.profileFlagModel.deleteMany({
      status: { $in: ["Resolved", "Ignored"] },
      updatedAt: { $lte: cutoff },
    });
    return { deleted: res.deletedCount || 0 };
  }

  async cleanupExpiredSelfDeletionRequests(): Promise<{ deleted: number }> {
    const cutoff = new Date(
      Date.now() - SELF_DELETION_GRACE_PERIOD_DAYS * 24 * 60 * 60 * 1000,
    );
    const query = { status: "deletion_pending", deletedAt: { $lte: cutoff } };
    const [influencers, brands, photographers] = await Promise.all([
      this.influencerModel.find(query).select("_id").lean(),
      this.brandModel.find(query).select("_id").lean(),
      this.photographerModel.find(query).select("_id").lean(),
    ]);
    const ids = [...influencers, ...brands, ...photographers].map((d: any) =>
      String(d._id),
    );

    let deleted = 0;
    for (const id of ids) {
      try {
        // Asked before open work/money blocked it: wait until that's settled.
        const blocker = await this.selfDeletionBlocker(id);
        if (blocker) {
          console.warn(`[selfDeletion] ${id} not anonymized yet: ${blocker}`);
          continue;
        }
        await this.anonymizeUser(id);
        deleted++;
      } catch (e) {
        console.error(
          `Failed to anonymize expired self-deletion request ${id}:`,
          e,
        );
      }
    }
    return { deleted };
  }

  async setPremium(
    id: string,
    isPremium: boolean,
    premiumDuration?: string,
    type?: "influencer" | "brand" | "photographer",
  ) {
    if (isPremium && !premiumDuration) {
      throw new BadRequestException(
        "premiumDuration is required when setting Premium",
      );
    }
    // Admin grants are 1 or 3 months only (1 year removed 2026-11-10 — keep
    // grants short so they work as a trial). Paid purchases don't come
    // through here, so paid yearly plans are unaffected.
    if (isPremium && premiumDuration !== "1m" && premiumDuration !== "3m") {
      throw new BadRequestException(
        "Admin Premium grants can be 1 month or 3 months only",
      );
    }

    const update: any = { isPremium };
    if (isPremium && premiumDuration) {
      update.premiumDuration = premiumDuration;
      // Set premiumStart to now, premiumEnd based on duration
      const now = new Date();
      update.premiumStart = now;
      const end = new Date(now);
      if (premiumDuration === "1m") end.setMonth(end.getMonth() + 1);
      else if (premiumDuration === "3m") end.setMonth(end.getMonth() + 3);
      else if (premiumDuration === "1y") end.setFullYear(end.getFullYear() + 1);
      update.premiumEnd = end;
      update.premiumSource = "admin";
    } else {
      update.premiumDuration = null;
      update.premiumStart = null;
      update.premiumEnd = null;
      update.premiumSource = null;
      try {
        await this.plansService.cancelActiveSubscriptionsForUser(id);
      } catch (e) {
        console.error(
          "[ADMIN][setPremium] Failed to cancel active subscriptions:",
          e,
        );
      }
    }
    // What the profile said before, so a failed grant can put it back exactly
    // (switching Premium off would also hit a user who is paying).
    const premiumFields = "isPremium premiumDuration premiumStart premiumEnd premiumSource";
    const previousModel =
      type === "brand" ? this.brandModel : type === "photographer" ? this.photographerModel : this.influencerModel;
    const previous: any = await previousModel.findById(id).select(premiumFields).lean();
    let user = null;
    let userType: "Influencer" | "Brand" | "Photographer" = "Influencer";
    if (type === "brand") {
      user = await this.brandModel.findByIdAndUpdate(id, update, { new: true });
      userType = "Brand";
    } else if (type === "photographer") {
      user = await this.photographerModel.findByIdAndUpdate(id, update, {
        new: true,
      });
      userType = "Photographer";
    } else {
      user = await this.influencerModel.findByIdAndUpdate(id, update, {
        new: true,
      });
      userType = "Influencer";
    }
    if (user && isPremium && premiumDuration) {
      // Also create/renew Subscription for plan enforcement
      try {
        const proPlan =
          await this.plansService.findProPlanForUserType(userType);
        const subscription = await this.plansService.activateSubscription(
          String(user._id),
          userType,
          String(proPlan._id),
          premiumDuration as "1m" | "3m" | "1y",
          "admin",
        );
        // Sync legacy premiumEnd to the subscription's exact endDate so
        // isCurrentlyPremium() stays accurate for admin-granted access.
        if (subscription?.endDate) {
          const syncUpdate = { premiumEnd: subscription.endDate };
          if (userType === "Brand") {
            await this.brandModel.findByIdAndUpdate(id, syncUpdate);
          } else if (userType === "Photographer") {
            await this.photographerModel.findByIdAndUpdate(id, syncUpdate);
          } else {
            await this.influencerModel.findByIdAndUpdate(id, syncUpdate);
          }
        }
      } catch (e) {
        // Put the profile back exactly as it was before this grant.
        const rollback = {
          isPremium: !!previous?.isPremium,
          premiumDuration: previous?.premiumDuration ?? null,
          premiumStart: previous?.premiumStart ?? null,
          premiumEnd: previous?.premiumEnd ?? null,
          premiumSource: previous?.premiumSource ?? null,
        };
        if (userType === "Brand") {
          await this.brandModel.findByIdAndUpdate(id, rollback);
        } else if (userType === "Photographer") {
          await this.photographerModel.findByIdAndUpdate(id, rollback);
        } else {
          await this.influencerModel.findByIdAndUpdate(id, rollback);
        }
        console.error(
          "[ADMIN][setPremium] Failed to activate subscription:",
          e,
        );
        throw new BadRequestException(
          "Could not grant premium. Please ensure an active Pro plan exists.",
        );
      }
      void this.plansService.notifyPremiumActivated(String(user._id), userType);
      // Optionally: log somewhere that this was admin-given
    }
    if (user) return { message: "Premium status updated", user };
    return { message: "User not found", id };
  }

  async cancelPendingMobile(userId: string, role: string) {
    const r = role.toLowerCase();
    const model =
      r === "brand" ? this.brandModel : r === "photographer" ? this.photographerModel : r === "influencer" ? this.influencerModel : null;
    if (!model) throw new BadRequestException("Not available for this account");
    await model.updateOne(
      { _id: userId },
      { $set: { pendingPhoneNumber: "", pendingPhoneRequestedAt: null } },
    );
    return { pendingPhoneNumber: "" };
  }

  async getInfluencerProfileById(userId: string) {
    let user = await this.influencerModel.findById(userId).lean();
    if (!user || Array.isArray(user)) return null;
    if (!user.lastLoginAt) {
      const now = new Date();
      const firstRegisteredAt = user.firstRegisteredAt || user.createdAt || now;
      await this.influencerModel.updateOne(
        { _id: user._id },
        { $set: { lastLoginAt: now, firstRegisteredAt } },
      );
      user = {
        ...user,
        lastLoginAt: now,
        firstRegisteredAt,
      };
    }
    const isPremium = this.isCurrentlyPremium(user);
    // Usual-range rule (2026-11-15): the tier each account's new prices are checked against, by
    // socialAccountId — so the profile can warn before saving (same rule as the save).
    const rateApprovalTiers = Object.fromEntries(
      await this.rateApprovalTiers(user._id, Array.isArray(user.socialMedia) ? user.socialMedia : []),
    );
    return {
      _id: user._id?.toString() || user.id?.toString() || "",
      username: user.username,
      rateApprovalTiers,
      phoneNumber: user.phoneNumber,
      name: user.name,
      email: user.email,
      paymentOption: isPremium ? "premium" : "free",
      location: user.location || { state: "" },
      languages: user.languages || [],
      categories: user.categories || [],
      creatorTypes: user.creatorTypes || [],
      influencerCategory: user.influencerCategory || "",
      professionalStatus: !!user.professionalStatus,
      expertiseArea: user.expertiseArea || "",
      verificationDocuments: user.verificationDocuments || [],
      verificationStatus: user.verificationStatus || "not_submitted",
      verificationDisclaimerAccepted: !!user.verificationDisclaimerAccepted,
      verificationAdminNotes: user.verificationAdminNotes || "",
      verifiedByTrendStarz: !!user.verifiedByTrendStarz,
      verificationAuditLog: user.verificationAuditLog || [],
      adminTags: user.adminTags || [],
      dateOfBirth: user.dateOfBirth || null,
      gender: user.gender || "",
      website: user.website || "",
      googleMapAddress: user.googleMapAddress || "",
      profileImages: user.profileImages || [],
      socialMedia: user.socialMedia || [],
      adminSocialNotifications: (user.adminSocialNotifications || []).filter(
        (n: any) => !n.seen,
      ),
      collaborationAvailability: user.collaborationAvailability || null,
      contact: user.contact || { whatsapp: false, email: false, call: false },
      isPremium,
      premiumDuration: user.premiumDuration || null,
      premiumStart: user.premiumStart || null,
      premiumEnd: user.premiumEnd || null,
      firstRegisteredAt: user.firstRegisteredAt || user.createdAt || null,
      lastLoginAt: user.lastLoginAt || null,
      lastOpenedAt: user.lastOpenedAt || null,
      // The dashboard shows the one-time welcome popup only while this is empty
      // (a view from before the current offer started reads as empty).
      founderOfferSeenAt: await this.plansService.founderOfferSeenAtFor(
        "Influencer",
        user.founderOfferSeenAt,
      ),
      promotionalPrice: user.promotionalPrice,
      payout: user.payout || {
        upiId: "",
        mobile: "",
        accountHolderName: "",
      },
      isEmailVerified: user.isEmailVerified || false,
      isMobileVerified: user.isMobileVerified || false,
    };
  }

  async dismissAdminSocialNotifications(
    userId: string,
    action?: "confirmed" | "cancelled",
  ): Promise<void> {
    const set: any = { "adminSocialNotifications.$[].seen": true };
    if (action === "confirmed" || action === "cancelled") {
      set["adminSocialNotifications.$[].userAction"] = action;
      set["adminSocialNotifications.$[].respondedAt"] = new Date();
    }
    await this.influencerModel.updateOne({ _id: userId }, { $set: set });
  }

  async getBrandProfileById(userId: string) {
    let user = await this.brandModel.findById(userId).lean();
    if (!user || Array.isArray(user)) return null;
    if (!user.lastLoginAt) {
      const now = new Date();
      const firstRegisteredAt = user.firstRegisteredAt || user.createdAt || now;
      await this.brandModel.updateOne(
        { _id: user._id },
        { $set: { lastLoginAt: now, firstRegisteredAt } },
      );
      user = {
        ...user,
        lastLoginAt: now,
        firstRegisteredAt,
      };
    }
    const isPremium = this.isCurrentlyPremium(user);
    // Attach planCapabilities from PlansService
    let planCapabilities = null;
    try {
      planCapabilities =
        await this.plansService.getUserPlanCapabilities(userId);
    } catch {
      planCapabilities = null;
    }
    return {
      _id: user._id?.toString() || user.id?.toString() || "",
      brandName: user.brandName,
      description: user.description || "",
      contactPersonName: user.contactPersonName || "",
      foundedYear: user.foundedYear || null,
      companySize: user.companySize || "",
      brandUsername:
        (user as any).brandUsername || (user as any).username || "",
      phoneNumber: user.phoneNumber,
      email: user.email,
      isPremium,
      paymentOption: isPremium ? "premium" : "free",
      location: user.location || { state: "" },
      languages: user.languages || [],
      categories: user.categories || [],
      adminTags: user.adminTags || [],
      website: user.website || "",
      googleMapAddress: user.googleMapAddress || "",
      brandLogo: user.brandLogo || [],
      productImages: user.products || [],
      socialMedia: user.socialMedia || [],
      contact: user.contact || { whatsapp: false, email: false, call: false },
      promotionalPrice:
        (user as any).promotionalPrice ?? (user as any).price ?? null,
      premiumDuration: user.premiumDuration || null,
      premiumStart: user.premiumStart || null,
      premiumEnd: user.premiumEnd || null,
      firstRegisteredAt: user.firstRegisteredAt || user.createdAt || null,
      lastLoginAt: user.lastLoginAt || null,
      lastOpenedAt: user.lastOpenedAt || null,
      // The dashboard shows the one-time welcome popup only while this is empty
      // (a view from before the current offer started reads as empty).
      founderOfferSeenAt: await this.plansService.founderOfferSeenAtFor(
        "Brand",
        user.founderOfferSeenAt,
      ),
      isEmailVerified: user.isEmailVerified || false,
      isMobileVerified: user.isMobileVerified || false,
      planCapabilities,
    };
  }

  /** Emails the owner that their payout UPI ID changed (best effort). */
  private notifyPayoutUpiChanged(user: any, previousUpiId: string) {
    if (!user?.email) return;
    const frontend = process.env.FRONTEND_URL || "https://www.trendstarz.in";
    sendAppEmail({
      to: user.email,
      ...payoutUpiChangedTemplate({
        name: user.name || user.username || "",
        previousMasked: maskUpiId(previousUpiId),
        newMasked: maskUpiId(user.payout?.upiId),
        settingsUrl: `${frontend}/settings`,
      }),
    }).catch((err: unknown) => console.error("[payout] UPI change email failed:", err));
  }

  /**
   * Per social account, the tier whose usual rate range decides whether a new
   * price needs admin approval (2026-11-15): the admin-verified tier, else the
   * tier TrendStarZ's YouTube check found (fresh, same handle), else Starter.
   * Uses the accounts as stored before the save. Best effort: on any failure an
   * account falls back to Starter (the strictest range), never to no check.
   */
  /**
   * The audience tier each account's rates are compared with (2026-12-28):
   * the admin-verified tier, else the tier of verified followers (a connected
   * Instagram/Facebook account, or a fresh YouTube check), else — when
   * `chosenFrom` is given (a save) — the tier the creator picked, else Starter.
   * Without `chosenFrom` (the profile page) unverified accounts are left out:
   * the form then follows its own tier dropdown.
   */
  private async rateApprovalTiers(
    profileId: unknown,
    socialBefore: any[],
    chosenFrom?: any[],
  ): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    const id = String(profileId || "");
    if (chosenFrom) {
      const chosen = new Map(
        [...socialBefore, ...chosenFrom]
          .filter((e) => e?.socialAccountId && String(e?.tier || "").trim())
          .map((e) => [String(e.socialAccountId), String(e.tier)] as [string, string]),
      );
      for (const entry of [...socialBefore, ...chosenFrom]) {
        const sid = String(entry?.socialAccountId || "");
        if (sid) out.set(sid, chosen.get(sid) || "Starter");
      }
    }
    try {
      const statuses = await this.socialAccountVerification.statusesForProfiles(
        "Influencer",
        [{ _id: id, socialMedia: socialBefore }],
      );
      const mine = statuses.get(id);
      const handle = (h: unknown) => String(h ?? "").trim().replace(/^@+/, "").toLowerCase();
      const observations: any[] = await this.influencerModel.db
        .collection("social_account_observations")
        .find(
          { profileType: "Influencer", profileId: id, platformKey: "youtube" },
          { projection: { socialAccountId: 1, observedFollowersCount: 1, observedHandle: 1, capturedAt: 1 } },
        )
        .toArray();
      const obsById = new Map(observations.map((o) => [String(o.socialAccountId), o]));
      // Followers read through Meta login (Instagram / Facebook Page).
      const connections: any[] = await this.influencerModel.db
        .collection("social_oauth_connections")
        .find({ userId: id, revokedAt: null }, { projection: { platform: 1, followersCount: 1 } })
        .toArray();
      const metaFollowers = new Map(
        connections
          .filter((c) => Number(c?.followersCount) > 0)
          .map((c) => [String(c.platform || "").toLowerCase(), Number(c.followersCount)] as [string, number]),
      );
      const now = Date.now();
      const beforeIds = new Set(socialBefore.map((e) => String(e?.socialAccountId || "")));
      const added = (chosenFrom || []).filter((e) => !beforeIds.has(String(e?.socialAccountId || "")));
      for (const entry of [...socialBefore, ...added]) {
        const sid = String(entry?.socialAccountId || "");
        if (!sid) continue;
        if (beforeIds.has(sid) && mine?.get(sid)?.tier === "verified" && entry?.tier) {
          out.set(sid, String(entry.tier));
          continue;
        }
        const connected = metaFollowers.get(String(entry?.platform || "").toLowerCase());
        const byLogin = connected ? tierForFollowers(connected) : null;
        if (byLogin) {
          out.set(sid, byLogin.label);
          continue;
        }
        const o = obsById.get(sid);
        const fresh =
          o?.capturedAt &&
          now - new Date(o.capturedAt).getTime() <= 30 * 24 * 60 * 60 * 1000 && // same 30 days as AUTO_TIER.maxAgeDays
          Number(o.observedFollowersCount) > 0 &&
          handle(o.observedHandle) === handle(entry?.handle);
        const checked = fresh ? tierForFollowers(o.observedFollowersCount) : null;
        if (checked) out.set(sid, checked.label);
      }
    } catch {
      // keep Starter for everyone
    }
    return out;
  }

  async updateInfluencerProfile(
    userId: string,
    update: any,
    localAuthBypass = false,
  ) {
    if (update.password) delete update.password;

    // Cleanup old images if profileImages is being replaced
    if (update.profileImages) {
      const user = await this.influencerModel.findById(userId);
      if (user && user.profileImages && Array.isArray(user.profileImages)) {
        for (const oldImg of user.profileImages) {
          if (
            oldImg &&
            oldImg.public_id &&
            !update.profileImages.some(
              (img: any) => img.public_id === oldImg.public_id,
            )
          ) {
            try {
              const result = await this.cloudinaryService.deleteImage(
                oldImg.public_id,
              );
            } catch (err) {
              console.error(
                "[PATCH][ERROR] Failed to delete influencer image:",
                oldImg.public_id,
                err,
              );
            }
          } else {
          }
        }
      }
    }

    const allowedFields = [
      "name",
      "username",
      "phoneNumber",
      "email",
      "dateOfBirth",
      "gender",
      "location",
      "languages",
      "categories",
      "influencerCategory",
      "creatorTypes",
      "professionalStatus",
      "expertiseArea",
      "verificationDocuments",
      "verificationDisclaimerAccepted",
      "profileImages",
      "socialMedia",
      "collaborationAvailability",
      "contact",
      "promotionalPrice",
    ];
    const updateData: any = {};
    for (const key of allowedFields) {
      if (key === "collaborationAvailability") {
        // Normalized (with its server-owned date) once the stored profile is loaded below.
        continue;
      }
      if (key === "categories") {
        if (update[key] !== undefined) {
          updateData.categories = normalizeSelectionList(
            update[key],
            PROFILE_SELECTION_LIMITS.influencer.categories,
          );
        }
        continue;
      }
      if (key === "creatorTypes") {
        if (update[key] !== undefined) {
          updateData.creatorTypes = normalizeSelectionList(
            update[key],
            PROFILE_SELECTION_LIMITS.influencer.creatorTypes,
          );
        }
        continue;
      }
      if (key === "socialMedia") {
        if (update[key] !== undefined) {
          updateData.socialMedia = normalizeSocialMediaList(update[key]);
        }
        continue;
      }
      if (update[key] !== undefined) updateData[key] = update[key];
    }
    if (update.payout !== undefined) {
      const upiError = upiIdError(update?.payout?.upiId);
      if (upiError) throw new BadRequestException(upiError);
      updateData["payout.upiId"] = normalizeUpiId(update?.payout?.upiId);
      updateData["payout.mobile"] = String(update?.payout?.mobile || "").trim();
      updateData["payout.accountHolderName"] = String(
        update?.payout?.accountHolderName || "",
      ).trim();
    }
    // NOTE: isPremium is intentionally excluded — it is only set by a verified payment (payment.service.ts) or admin setPremium
    const userDoc: any = await this.influencerModel.findById(userId);
    if (!userDoc) return { message: "Influencer not found", userId };
    // Main category (matching, 2026-11-15): must be one of the creator's own
    // categories — spelled as in that list — else it's cleared. Re-checked when
    // the categories change, so removing a category drops it as main too.
    if (
      updateData.influencerCategory !== undefined ||
      updateData.categories !== undefined
    ) {
      updateData.influencerCategory = mainCategoryWithin(
        updateData.influencerCategory !== undefined
          ? updateData.influencerCategory
          : userDoc.influencerCategory,
        updateData.categories ?? userDoc.categories,
      );
    }
    if (updateData.username !== undefined) {
      // The username is the profile link: right form, and not someone else's.
      updateData.username = await checkedProfileName(this.influencerModel, userId, "username", updateData.username);
    }
    if (update.collaborationAvailability !== undefined) {
      updateData.collaborationAvailability = availabilityUpdate(
        update.collaborationAvailability,
        "influencer",
        userDoc.collaborationAvailability,
      );
    }
    const socialBefore: any[] = Array.isArray(userDoc.socialMedia)
      ? userDoc.socialMedia.map((e: any) => (e?.toObject ? e.toObject() : e))
      : [];
    if (updateData.socialMedia) {
      updateData.socialMedia = mergeSocialMediaEntries(
        socialBefore,
        updateData.socialMedia,
      );
    }
    // Price changes are recorded; a price that doubles or more waits for admin approval
    // (the current price stays live). No re-verification — see price-changes.util.
    let priceHold: { applied: PriceChange[]; held: PriceChange[] } | null = null;
    if (updateData.socialMedia) {
      // Usual-range rule (2026-11-15): a raise or new rate above the usual range
      // for the account's APPROVAL tier waits for admin approval. Approval tier =
      // the admin-verified tier as stored BEFORE this save, else TrendStarZ's
      // checked YouTube tier, else Starter — a tier picked in this same save
      // never unlocks a higher range.
      const approvalTiers = await this.rateApprovalTiers(
        userDoc._id,
        socialBefore,
        Array.isArray(updateData.socialMedia) ? updateData.socialMedia : [],
      );
      const held = holdSocialRates(socialBefore, updateData.socialMedia, approvalTiers);
      updateData.socialMedia = held.socialMedia;
      priceHold = held;
    }
    // Admin "updated since review" signal — which sections this save really changes.
    const changedSections = changedProfileSections(
      userDoc.toObject ? userDoc.toObject() : userDoc,
      updateData,
    );
    const shouldReviewPhoto = Object.prototype.hasOwnProperty.call(
      updateData,
      "profileImages",
    )
      ? this.hasPrimaryProfileImageChanged(
          userDoc.profileImages,
          updateData.profileImages,
        )
      : false;
    const shouldClearGallery = Object.prototype.hasOwnProperty.call(
      updateData,
      "profileImages",
    )
      ? Array.isArray(updateData.profileImages) &&
        updateData.profileImages.length > 1
      : false;

    // One email/phone per account across all roles (registration checks the same).
    await this.assertEmailPhoneFree(updateData, userDoc);
    if (Object.prototype.hasOwnProperty.call(updateData, "phoneNumber")) {
      // A verified number stays in use; a new one waits for admin verification
      // (utils/pending-mobile.util).
      const plan = planMobileChange(userDoc, updateData.phoneNumber);
      for (const [k, v] of Object.entries(plan.set)) userDoc.set(k, v);
      if (!plan.applyPhone) delete updateData.phoneNumber;
    }

    let emailChangedFrom = "";
    const emailChangePassword = updateData.currentPassword;
    delete updateData.currentPassword;
    if (Object.prototype.hasOwnProperty.call(updateData, "email")) {
      const existingEmail = this.normalizeEmail(userDoc.email);
      const incomingEmail = this.normalizeEmail(updateData.email);
      if (existingEmail !== incomingEmail) {
        await assertPasswordForEmailChange(this.influencerModel, String(userDoc._id), emailChangePassword, localAuthBypass);
        emailChangedFrom = existingEmail;
        if (userDoc.isEmailVerified) {
          userDoc.set("previousVerifiedEmail", existingEmail);
        }
        if (localAuthBypass) {
          // Local dev convenience: mirrors the registration/login bypass —
          // no real email provider locally, so trust the change immediately.
          userDoc.set("isEmailVerified", true);
          userDoc.set("emailVerifiedAt", new Date());
        } else {
          userDoc.set("isEmailVerified", false);
        }
      }
    }

    // A changed payout UPI ID is recorded (admins see it) and the owner is told.
    const upiChange =
      updateData["payout.upiId"] !== undefined
        ? upiChangeFields(userDoc.payout?.upiId, updateData["payout.upiId"])
        : {};
    Object.assign(updateData, upiChange);

    // Read before the loop below copies the incoming fields onto the document.
    const eligibilityBefore = currentEligibilityProfile(userDoc);
    const previousDocs = userDoc.verificationDocuments;
    const previousVerificationStatus = String(userDoc.verificationStatus || "not_submitted");
    const previousDisclaimer = userDoc.verificationDisclaimerAccepted === true;

    for (const [key, value] of Object.entries(updateData)) {
      userDoc.set(key, value);
    }

    // Open campaigns judge state/district/niches as of their go-live time.
    const eligibilityChanged = eligibilityChanges(eligibilityBefore, currentEligibilityProfile(userDoc));
    if (eligibilityChanged.length) {
      const history = (Array.isArray(userDoc.eligibilityHistory) ? userDoc.eligibilityHistory : [])
        .map((h: any) => (h?.toObject ? h.toObject() : h));
      userDoc.set("eligibilityHistory", [...history, ...eligibilityChanged].slice(-ELIGIBILITY_HISTORY_LIMIT));
    }

    // The profile form sends verificationDocuments on EVERY save. Re-deciding the
    // verification status each time un-approved creators approved without
    // documents (13 on prod, 2026-10-25). Only an actual change of documents, or
    // a first submission (documents + declaration while not yet submitted), counts.
    const docIds = (docs: any) =>
      (Array.isArray(docs) ? docs : [])
        .map((d: any) => String(d?.public_id || ""))
        .filter(Boolean)
        .sort()
        .join("|");
    const docsChanged =
      updateData.verificationDocuments !== undefined &&
      docIds(updateData.verificationDocuments) !== docIds(previousDocs);
    const firstSubmission =
      updateData.verificationDocuments !== undefined &&
      !docsChanged &&
      docIds(updateData.verificationDocuments) !== "" &&
      previousVerificationStatus === "not_submitted" &&
      (updateData.verificationDisclaimerAccepted === true || previousDisclaimer);
    if (docsChanged || firstSubmission) {
      const sanitizedDocs = Array.isArray(updateData.verificationDocuments)
        ? updateData.verificationDocuments
            .filter((doc: any) => doc?.url && doc?.public_id)
            .map((doc: any) => ({
              url: String(doc.url),
              public_id: String(doc.public_id),
              originalName: String(doc.originalName || ""),
              mimeType: String(doc.mimeType || ""),
              uploadedAt: doc.uploadedAt
                ? new Date(doc.uploadedAt)
                : new Date(),
            }))
        : [];

      userDoc.set("verificationDocuments", sanitizedDocs);

      const disclaimerAccepted =
        updateData.verificationDisclaimerAccepted === true ||
        userDoc.get("verificationDisclaimerAccepted") === true;

      const status =
        sanitizedDocs.length > 0 && disclaimerAccepted
          ? "pending"
          : "not_submitted";
      userDoc.set("verificationStatus", status);
      userDoc.set("verifiedByTrendStarz", false);

      const existingLog = Array.isArray(userDoc.get("verificationAuditLog"))
        ? userDoc.get("verificationAuditLog")
        : [];
      existingLog.push({
        action: sanitizedDocs.length > 0 ? "submitted" : "status_changed",
        status,
        note:
          sanitizedDocs.length > 0
            ? "Influencer submitted/updated verification documents"
            : "Influencer removed verification documents",
        actorId: String(userId || "self"),
        actorRole: "influencer",
        actedAt: new Date(),
      });
      userDoc.set("verificationAuditLog", existingLog.slice(-100));
    }

    const updated = await userDoc.save();
    if (priceHold) {
      await this.priceChanges?.record(String(userId), "influencer", priceHold.applied, priceHold.held);
    }
    if (emailChangedFrom) {
      // To the OLD address: a takeover changes the email first.
      sendSecurityAlert(emailChangedFrom, `Your login email was changed to ${maskEmail(updated.email)}.`, updated.name);
      await this.followLoginEmail(this.influencerModel, updated, emailChangedFrom);
    }
    if (upiChange["payout.previousUpiId"]) {
      this.notifyPayoutUpiChanged(updated, upiChange["payout.previousUpiId"]);
    }
    await recordCreatorUpdate(this.influencerModel, userId, changedSections);
    if (shouldReviewPhoto) {
      await this.clearProfilePhotoFlags(userId, "Influencer");
    }
    if (shouldClearGallery) {
      await this.clearGalleryFlags(userId, "Influencer");
    }
    if (updateData.socialMedia) {
      await this.noteCreatorSocialUpdate(
        userId,
        "Influencer",
        socialBefore,
        updateData.socialMedia,
      );
      // Stage 3A-1: a changed handle/tier resets that account's decision to pending.
      await this.socialAccountVerification.reconcile(
        "Influencer",
        String(userId),
        updateData.socialMedia,
      );
    }
    return { message: "Profile updated", user: updated };
  }
  async updateBrandProfile(
    userId: string,
    update: any,
    localAuthBypass = false,
  ) {
    if (update.password) delete update.password;

    // Cleanup old brandLogo images if replaced
    if (update.brandLogo) {
      const user = await this.brandModel.findById(userId);
      if (user && user.brandLogo && Array.isArray(user.brandLogo)) {
        for (const oldImg of user.brandLogo) {
          if (
            oldImg &&
            oldImg.public_id &&
            !update.brandLogo.some(
              (img: any) => img.public_id === oldImg.public_id,
            )
          ) {
            try {
              const result = await this.cloudinaryService.deleteImage(
                oldImg.public_id,
              );
            } catch (err) {
              console.error(
                "[PATCH][ERROR] Failed to delete brandLogo image:",
                oldImg.public_id,
                err,
              );
            }
          } else {
          }
        }
      }
    }

    // Cleanup old product images if replaced
    if (update.products) {
      const user = await this.brandModel.findById(userId);
      if (user && user.products && Array.isArray(user.products)) {
        for (const oldImg of user.products) {
          if (
            oldImg &&
            oldImg.public_id &&
            !update.products.some(
              (img: any) => img.public_id === oldImg.public_id,
            )
          ) {
            try {
              const result = await this.cloudinaryService.deleteImage(
                oldImg.public_id,
              );
            } catch (err) {
              console.error(
                "[PATCH][ERROR] Failed to delete product image:",
                oldImg.public_id,
                err,
              );
            }
          } else {
          }
        }
      }
    }

    if (Array.isArray(update.categories) && update.categories.length > 5) {
      update.categories = update.categories.slice(0, 5);
    }

    const allowedFields = [
      "brandName",
      "description",
      "contactPersonName",
      "foundedYear",
      "companySize",
      "brandUsername",
      "phoneNumber",
      "email",
      "location",
      "languages",
      "categories",
      "brandLogo",
      "products",
      "website",
      "googleMapAddress",
      "productImages",
      "socialMedia",
      "contact",
      "promotionalPrice",
    ];
    const updateData: any = {};
    for (const key of allowedFields) {
      if (key === "socialMedia") {
        if (update[key] !== undefined) {
          updateData.socialMedia = normalizeSocialMediaList(update[key]);
        }
        continue;
      }
      if (update[key] !== undefined) updateData[key] = update[key];
    }

    const existingBrand: any = await this.brandModel
      .findById(userId)
      .select("phoneNumber pendingPhoneNumber email isMobileVerified isEmailVerified socialMedia")
      .lean();
    if (!existingBrand) return { message: "Brand not found", userId };
    // The brand page is found by name or link name: both must stay this brand's own.
    for (const field of ["brandName", "brandUsername"] as const) {
      if (updateData[field] !== undefined) {
        updateData[field] = await checkedProfileName(this.brandModel, userId, field, updateData[field]);
      }
    }
    if (updateData.socialMedia) {
      updateData.socialMedia = mergeSocialMediaEntries(
        existingBrand.socialMedia,
        updateData.socialMedia,
      );
    }

    // One email/phone per account across all roles (registration checks the same).
    await this.assertEmailPhoneFree(updateData, existingBrand);
    if (Object.prototype.hasOwnProperty.call(updateData, "phoneNumber")) {
      // A verified number stays in use; a new one waits for admin verification
      // (utils/pending-mobile.util).
      const plan = planMobileChange(existingBrand, updateData.phoneNumber);
      Object.assign(updateData, plan.set);
      if (!plan.applyPhone) delete updateData.phoneNumber;
    }

    let brandEmailChangedFrom = "";
    const emailChangePassword = updateData.currentPassword;
    delete updateData.currentPassword;
    if (Object.prototype.hasOwnProperty.call(updateData, "email")) {
      const existingEmail = this.normalizeEmail(existingBrand.email);
      const incomingEmail = this.normalizeEmail(updateData.email);
      if (existingEmail !== incomingEmail) {
        await assertPasswordForEmailChange(this.brandModel, String(existingBrand._id), emailChangePassword, localAuthBypass);
        brandEmailChangedFrom = existingEmail;
        if (existingBrand.isEmailVerified) {
          updateData.previousVerifiedEmail = existingEmail;
        }
        if (localAuthBypass) {
          // Local dev convenience: mirrors the registration/login bypass —
          // no real email provider locally, so trust the change immediately.
          updateData.isEmailVerified = true;
          updateData.emailVerifiedAt = new Date();
        } else {
          updateData.isEmailVerified = false;
        }
      }
    }

    // Remove price if present
    if ("price" in updateData) delete updateData.price;
    // NOTE: isPremium is intentionally excluded — it is only set by a verified payment (payment.service.ts) or admin setPremium
    const shouldClearBrandGallery =
      Array.isArray(updateData.products) && updateData.products.length > 0;
    const brandBefore: any = await this.brandModel
      .findById(userId)
      .select(sectionsProjection(updateData))
      .lean();
    const changedSections = changedProfileSections(brandBefore, updateData);
    const updated = await this.brandModel.findByIdAndUpdate(
      userId,
      updateData,
      { new: true },
    );
    if (!updated) return { message: "Brand not found", userId };
    if (brandEmailChangedFrom) {
      // To the OLD address: a takeover changes the email first.
      sendSecurityAlert(brandEmailChangedFrom, `Your login email was changed to ${maskEmail((updated as any).email)}.`, (updated as any).brandName);
      await this.followLoginEmail(this.brandModel, updated, brandEmailChangedFrom);
    }
    await recordCreatorUpdate(this.brandModel, userId, changedSections);
    if (shouldClearBrandGallery) {
      await this.clearGalleryFlags(userId, "Brand");
    }
    if (updateData.socialMedia) {
      // Stage 3A-1: a changed handle/tier resets that account's decision to pending.
      await this.socialAccountVerification.reconcile(
        "Brand",
        String(userId),
        updateData.socialMedia,
      );
    }
    return { message: "Profile updated", user: updated };
  }
}
