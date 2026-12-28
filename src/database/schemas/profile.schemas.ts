import { phoneSetter } from "../../utils/phone.util";
import { externalUrlSetter } from "../../utils/external-url.util";
import { Schema, model } from "mongoose";
import { WORKFLOW_TIMING_DEFAULTS } from "../../utils/workflow-timing.util";

/** Stamps passwordChangedAt whenever an existing account's password is saved. */
function stampPasswordChanges(schema: Schema) {
  schema.pre("save", function stampPasswordChange() {
    const doc: any = this;
    if (!doc.isNew && doc.isModified("password")) {
      doc.passwordChangedAt = new Date();
      doc.$locals.passwordJustChanged = true;
    }
  });
  // Devices signed out by the change must stop getting this account's push
  // notifications too. The device that changed it re-subscribes on its own.
  schema.post("save", async function forgetPushDevices() {
    const doc: any = this;
    if (!doc.$locals?.passwordJustChanged) return;
    doc.$locals.passwordJustChanged = false;
    try {
      await (doc.constructor as any).db
        .collection("pushsubscriptions")
        .deleteMany({ userId: String(doc._id) });
    } catch {
      // Best effort: the password change itself has already been saved.
    }
  });
}

/**
 * Every new account gets its INF / BRD / PHO public ID, whichever path creates
 * it (sign-up sets it itself; the admin Firebase import did not, 2026-10-25).
 * Same counters and +100000 offset as AuthService.nextPublicId.
 */
function assignPublicIdOnCreate(schema: Schema, prefix: string, counterKey: string) {
  schema.pre("save", async function assignPublicId() {
    const doc: any = this;
    if (!doc.isNew || doc.publicId) return;
    const counter: any = await (doc.constructor as any).db
      .collection("counters")
      .findOneAndUpdate({ _id: counterKey }, { $inc: { seq: 1 } }, { upsert: true, returnDocument: "after" });
    const seq = (counter?.value ?? counter)?.seq;
    if (seq) doc.publicId = `${prefix}${100000 + seq}`;
  });
}

const ProfileVerificationFields = {
  emailVerifiedAt: { type: Date, default: null },
  // When the last verification-email link was sent; drives the one-time
  // 30-minutes-later WhatsApp reminder (the link itself expires after 1h).
  emailVerificationSentAt: { type: Date, default: null },
  // Stamped once the reminder cron has sent (or attempted to send) the
  // WhatsApp nudge for the *current* emailVerificationSentAt, so it only
  // ever fires once per verification email.
  emailVerificationWhatsappReminderSentAt: { type: Date, default: null },
  // One-time automatic WhatsApp messages (whatsapp-lifecycle.service.ts): set
  // only once actually delivered, so turning WhatsApp on later still reaches
  // accounts created in the last couple of days.
  welcomeWhatsappSentAt: { type: Date, default: null },
  mobileReminderWhatsappSentAt: { type: Date, default: null },
  // Snapshot of the last email that was actually verified, kept when the user
  // changes their email so admins can see what changed (fraud/support signal).
  previousVerifiedEmail: { type: String, default: "" },
  // When the password last changed: login tokens issued before this stop working
  // (a stolen session ends when the owner changes or resets the password).
  passwordChangedAt: { type: Date, default: null },
  // Consent at sign-up (DPDP): when, and which Terms / Privacy versions.
  termsAcceptedAt: { type: Date, default: null },
  termsVersion: { type: String, default: "" },
  privacyVersion: { type: String, default: "" },
  // "Log out of all devices": login tokens issued before this stop working.
  sessionsRevokedAt: { type: Date, default: null },
  mobileVerified: { type: Boolean, default: false },
  mobileVerifiedAt: { type: Date, default: null },
  mobileVerificationMethod: { type: String, default: "" },
  mobileVerificationDate: { type: Date, default: null },
  mobileVerifiedBy: { type: String, default: "" },
  // Snapshot of the last mobile number that was actually verified, kept when
  // the user changes their number so admins can see what changed (fraud/support signal).
  previousVerifiedMobile: { type: String, default: "" },
  // A new number the owner asked for while their current one is verified: it
  // waits here until an admin verifies it; the current number stays in use.
  // Server-owned (utils/pending-mobile.util).
  pendingPhoneNumber: { type: String, default: "" },
  pendingPhoneRequestedAt: { type: Date, default: null },
  identityVerified: { type: Boolean, default: false },
  identityVerifiedAt: { type: Date, default: null },
  identityConfirmed: { type: Boolean, default: false },
  verifiedByAdmin: { type: String, default: "" },
  verificationCallCompleted: { type: Boolean, default: false },
  verificationCallCompletedAt: { type: Date, default: null },
  locationVerified: { type: Boolean, default: false },
  locationVerifiedAt: { type: Date, default: null },
  socialVerified: { type: Boolean, default: false },
  socialVerifiedAt: { type: Date, default: null },
  socialProfilesReviewed: { type: Boolean, default: false },
  socialProfilesReviewedAt: { type: Date, default: null },
  paymentVerified: { type: Boolean, default: false },
  paymentVerifiedAt: { type: Date, default: null },
  panVerified: { type: Boolean, default: false },
  panVerifiedAt: { type: Date, default: null },
  // Admin-set verification flags. The real source of truth for these three
  // is the ProfileFlag-derived checklist (see profile-verification.service.ts),
  // but the explicit toggle action also persists a direct boolean here so it
  // survives a plain document save/fetch instead of silently no-op-ing.
  profilePhotoVerified: { type: Boolean, default: false },
  // LEGACY (Stage 3A-0): profile-level flag that used to conflate profile approval,
  // social-account ownership and tier correctness. Kept for compatibility until
  // Stage 3A-1's per-account verification replaces it. Written ONLY by the explicit
  // admin "Social Profile & Creator Tier" toggle — never by profile approval and
  // never by a creator's own save. Values set before Stage 3A-0 may come from
  // approval, so they are not evidence that an admin reviewed each account.
  creatorTierVerified: { type: Boolean, default: false },
  // Admin "updated since review" signal (see utils/creator-update.util.ts).
  // select:false — admin-only metadata, never part of public/brand responses.
  creatorUpdatedAt: { type: Date, default: null, select: false },
  creatorUpdatedFields: { type: [String], default: undefined, select: false },
  creatorUpdatesReviewedAt: { type: Date, default: null, select: false },
  galleryImagesVerified: { type: Boolean, default: false },
  lastReviewedAt: { type: Date, default: null },
  reviewedBy: { type: String, default: "" },
  profileCompletion: { type: Number, default: 0, min: 0, max: 100 },
  profileQualityScore: { type: Number, default: 0, min: 0, max: 100 },
  profileQualityLabel: { type: String, default: "Not Calculated" },
  /** Profile data-quality tier only — never admin approval. See verificationStatus/verifiedByTrendStarz for that. */
  profileTier: {
    type: String,
    enum: [
      "Draft",
      "Under Review",
      "Needs Attention",
      "Good Profile",
      "Brand Ready",
      "Outstanding Profile",
    ],
    default: "Draft",
    index: true,
  },
  adminReviewPending: { type: Boolean, default: false },
  profileModerationNotes: { type: String, default: "" },
  verificationAdminNotes: { type: String, default: "" },
  verificationAuditLog: [
    {
      action: {
        type: String,
        enum: [
          "submitted",
          "approved",
          "rejected",
          "removed",
          "status_changed",
          "notes_updated",
        ],
        required: true,
      },
      status: {
        type: String,
        enum: ["not_submitted", "pending", "approved", "rejected", "removed"],
        default: "not_submitted",
      },
      note: { type: String, default: "" },
      actorId: { type: String, default: "" },
      actorRole: { type: String, default: "" },
      actedAt: { type: Date, default: Date.now },
    },
  ],
};

const LEGACY_VERIFICATION_AUDIT_ACTIONS: Record<string, string> = {
  approve: "approved",
  reject: "rejected",
  request_changes: "status_changed",
};

function normalizeVerificationAuditLog(doc: any) {
  const log = doc?.verificationAuditLog;
  if (!Array.isArray(log)) return;
  let changed = false;
  for (const entry of log) {
    if (!entry) continue;
    const action = String(entry.action || "");
    if (LEGACY_VERIFICATION_AUDIT_ACTIONS[action]) {
      entry.action = LEGACY_VERIFICATION_AUDIT_ACTIONS[action];
      changed = true;
    }
  }
  if (changed && typeof doc.markModified === "function") {
    doc.markModified("verificationAuditLog");
  }
}

export const TierSchema = new Schema({
  name: { type: String, required: true },
  icon: { type: String },
  desc: { type: String },
  showInFrontend: { type: Boolean, default: true },
  // Stage 3A-0, additive: numeric bounds matching utils/tier-ranges.util.ts
  // (maxFollowers null = no upper bound). Filled by the identity backfill.
  key: { type: String },
  minFollowers: { type: Number },
  maxFollowers: { type: Number, default: undefined },
});
export const TierModel = model("Tier", TierSchema);

// Language schema
export const LanguageSchema = new Schema({
  name: { type: String, required: true },
  showInFrontend: { type: Boolean, default: true },
});
export const LanguageModel = model("Language", LanguageSchema);

// User schema (for admin and future users)
export const UserSchema = new Schema(
  {
    name: { type: String, required: true },
    email: { type: String, required: true, unique: true },
    publicId: { type: String, unique: true, sparse: true, index: true },
    firebaseUid: { type: String, default: null, index: true },
    // Never returned unless a query asks for it with .select("+password") (login, password
    // change, self-delete) — no endpoint can leak the hash by returning a whole profile.
    password: { type: String, required: true, select: false },
    role: { type: String, enum: ["admin", "subadmin", "user"], default: "user" },
    firstRegisteredAt: { type: Date, default: Date.now },
    lastLoginAt: { type: Date, default: null },
    lastOpenedAt: { type: Date, default: null },
    communityJoined: { type: Boolean, default: false },
    communityState: { type: String, default: "" },
    communityName: { type: String, default: "" },
    communityJoinedAt: { type: Date, default: null },
    communityJoinedDate: { type: Date, default: null },
    isEmailVerified: { type: Boolean, default: false },
    isMobileVerified: { type: Boolean, default: false },
    ...ProfileVerificationFields,
    resetToken: { type: String, default: null, select: false }, // sha256 of the emailed token
    resetTokenExpires: { type: Number, default: null, select: false },
  },
  { timestamps: true },
);
UserSchema.index({ resetToken: 1 }, { sparse: true });
stampPasswordChanges(UserSchema);
export const UserModel = model("User", UserSchema);

// All schema definitions go here (LanguageSchema, UserSchema, etc.)
export const InfluencerSchema = new Schema(
  {
    // Never returned unless a query asks for it with .select("+password") (login, password
    // change, self-delete) — no endpoint can leak the hash by returning a whole profile.
    password: { type: String, required: true, select: false },
    name: { type: String, required: true },
    email: { type: String, required: true, unique: true },
    firebaseUid: { type: String, default: null, index: true },
    phoneNumber: { type: String, required: true, set: phoneSetter },
    username: { type: String, required: true, unique: true },
    publicId: { type: String, unique: true, sparse: true, index: true },
    isEmailVerified: { type: Boolean, default: false },
    isMobileVerified: { type: Boolean, default: false },
    ...ProfileVerificationFields,
    firstRegisteredAt: { type: Date, default: Date.now },
    lastLoginAt: { type: Date, default: null },
    lastOpenedAt: { type: Date, default: null },
    /** First-login Founder Launch Offer modal — set once shown so it never re-shows full-screen after dismissal. */
    founderOfferSeenAt: { type: Date, default: null },
    // "Stop offer emails" link in Premium offer emails; account emails still go out.
    offerEmailsOptOut: { type: Boolean, default: false },
    // Own-profile changes to state/district/niches — open campaigns judge the
    // profile as it was at go-live (campaigns/campaign-eligibility-history.util).
    eligibilityHistory: [
      {
        _id: false,
        field: { type: String, enum: ["state", "district", "categories"] },
        from: { type: Schema.Types.Mixed },
        to: { type: Schema.Types.Mixed },
        changedAt: { type: Date },
      },
    ],
    communityJoined: { type: Boolean, default: false },
    communityState: { type: String, default: "" },
    communityName: { type: String, default: "" },
    communityJoinedAt: { type: Date, default: null },
    communityJoinedDate: { type: Date, default: null },
    profileImages: [
      {
        url: { type: String, required: true },
        public_id: { type: String, required: true },
      },
    ], // Cloudinary image objects
    // Soft delete and media fields
    isDeleted: { type: Boolean, default: false },
    deletedAt: { type: Date },
    // Status before a soft/self delete, so a restore brings the account back as it was.
    statusBeforeDeletion: { type: String, default: "" },
    // Last restore — the pending-user cleanup counts its age from here, not signup.
    restoredAt: { type: Date, default: null },
    profileImage: { type: String },
    profileImagePublicId: { type: String },
    galleryImages: [
      {
        url: String,
        publicId: String,
      },
    ],
    isPremium: { type: Boolean, default: false },
    // Self-service opt-in: user must explicitly enable this before their
    // profile photo/logo can appear in public marketing surfaces (e.g. the
    // homepage hero banner). Being premium/verified is NOT sufficient consent.
    featuredInMarketing: { type: Boolean, default: false },
    // Who can view this profile at all — see applySearchEligibilityFilter /
    // applyApprovedEligibilityFilter in profile-eligibility.util.ts. Missing
    // (undefined, e.g. pre-existing accounts) is treated as PUBLIC everywhere
    // that filters on this field — no migration needed.
    profileVisibility: {
      type: String,
      enum: ["PUBLIC", "MEMBERS_ONLY", "PRIVATE"],
      default: "PUBLIC",
    },
    // Set by anonymizeUser() once a self-requested deletion's grace period
    // expires — distinguishes "PII stripped, row kept for referential
    // integrity" from a manual admin hard-delete (which removes the row
    // entirely). See cleanupExpiredSelfDeletionRequests.
    anonymized: { type: Boolean, default: false },
    premiumDuration: {
      type: String,
      enum: ["1m", "3m", "1y", null],
      default: null,
    }, // 1 month, 3 months, 1 year
    premiumStart: { type: Date, default: null },
    premiumEnd: { type: Date, default: null },
    // Who granted the current isPremium period — distinguishes an admin's
    // manual grant (PATCH /users/:id/premium) from a real payment
    // (payment.service.ts), so both the admin's View
    // User panel and the user's own dashboard can show "Granted by Admin"
    // instead of implying a paid subscription. null once isPremium is false.
    premiumSource: {
      type: String,
      enum: ["admin", "payment", null],
      default: null,
    },
    categories: [{ type: String }],
    influencerCategory: { type: String, default: "" },
    creatorTypes: [{ type: String }],
    professionalStatus: { type: Boolean, default: false },
    expertiseArea: { type: String, default: "" },
    verificationDocuments: [
      {
        url: { type: String, required: true },
        public_id: { type: String, required: true },
        originalName: { type: String, default: "" },
        mimeType: { type: String, default: "" },
        uploadedAt: { type: Date, default: Date.now },
      },
    ],
    verificationStatus: {
      type: String,
      enum: ["not_submitted", "pending", "approved", "rejected", "removed"],
      default: "not_submitted",
    },
    verificationDisclaimerAccepted: { type: Boolean, default: false },
    verificationAdminNotes: { type: String, default: "" },
    verifiedByTrendStarz: { type: Boolean, default: false },
    // Set once when an admin approves the profile (action: "approve"/"approve_warning").
    // Lets "recently approved" queries sort/filter at the DB level instead of
    // scanning verificationAuditLog, independent of total collection size.
    approvedAt: { type: Date, default: null, index: true },
    verificationAuditLog: [
      {
        action: {
          type: String,
          enum: [
            "submitted",
            "approved",
            "rejected",
            "removed",
            "status_changed",
            "notes_updated",
          ],
          required: true,
        },
        status: {
          type: String,
          enum: ["not_submitted", "pending", "approved", "rejected", "removed"],
          default: "not_submitted",
        },
        note: { type: String, default: "" },
        actorId: { type: String, default: "" },
        actorRole: { type: String, default: "" },
        actedAt: { type: Date, default: Date.now },
      },
    ],
    languages: [{ type: String }],
    adminTags: [{ type: String }],
    dateOfBirth: { type: Date, default: null },
    gender: { type: String, default: "" },
    location: {
      state: { type: String },
      district: { type: String },
    },
    socialMedia: [
      {
        // Stage 3A-0: server-generated stable account id (survives array
        // rebuilds/reorders) and canonical platform key. Never taken from the
        // browser — see mergeSocialMediaEntries (utils/social-account.util.ts).
        socialAccountId: { type: String },
        platformKey: { type: String },
        platform: { type: String },
        handle: { type: String },
        tier: { type: String },
        // When an admin or the automatic YouTube correction last changed the tier
        // (server-owned) — rates confirmed before it are flagged for review.
        tierChangedAt: { type: Date, default: null },
        // Server-owned permanent platform id (YouTube channel id, "UC…") learned from
        // an observation of this exact handle — links built from it survive renames.
        // Cleared when the handle is changed to another account.
        platformAccountId: { type: String, default: null },
        followersCount: { type: Number },
        contentTypes: [
          {
            name: { type: String },
            enabled: { type: Boolean, default: false },
            price: { type: Number, min: 0, default: 0 },
            // 3D-1d: server-set when the creator last set this rate (new row,
            // price or on/off changed). Null = never confirmed since tracking began.
            priceConfirmedAt: { type: Date, default: null },
            // Server-set on save (2026-12-28): live rate above the usual range for the
            // account's audience tier — brands see "Higher than usual" (price-changes.util).
            aboveUsualRange: { type: Boolean, default: false },
          },
        ],
        // Additive, optional — used by Collaboration Score for platforms
        // without an official no-login API (Instagram/Facebook/LinkedIn)
        // until real OAuth connect ships. Flagged as unverified in the score.
        selfReportedStats: {
          avgLikes: { type: Number, default: null },
          avgComments: { type: Number, default: null },
          postFrequencyPerWeek: { type: Number, default: null },
          lastUpdatedAt: { type: Date, default: null },
        },
      },
    ],
    // Periodic "are these still your accounts?" check (every 90 days).
    socialConfirmedAt: { type: Date, default: null },
    socialConfirmPromptedAt: { type: Date, default: null },
    socialMediaEditLog: [
      {
        platformIdx: { type: Number },
        socialAccountId: { type: String },
        platform: { type: String },
        oldHandle: { type: String },
        newHandle: { type: String },
        oldTier: { type: String },
        newTier: { type: String },
        changedBy: { type: String },
        changedByName: { type: String },
        changedAt: { type: Date, default: Date.now },
      },
    ],
    adminSocialNotifications: [
      {
        platformIdx: { type: Number },
        socialAccountId: { type: String },
        platform: { type: String },
        oldHandle: { type: String },
        newHandle: { type: String },
        oldTier: { type: String },
        newTier: { type: String },
        changedByName: { type: String },
        changedAt: { type: Date, default: Date.now },
        seen: { type: Boolean, default: false },
        userAction: { type: String, enum: ["confirmed", "cancelled"] },
        respondedAt: { type: Date },
      },
    ],
    collaborationAvailability: {
      // Kept in sync with `state` (true only when "available") — existing readers use it.
      enabled: { type: Boolean, default: false },
      // 3D-1d: explicit choice; null = the creator never set it.
      state: {
        type: String,
        enum: ["available", "not_available", null],
        default: null,
      },
      stateUpdatedAt: { type: Date, default: null },
      // Option B: "not available" always ends; then back to never set + one reminder.
      notAvailableUntil: { type: Date, default: null },
      collaborationTypes: [{ type: String }],
      preference: { type: String, default: "" },
      availableFor: [{ type: String }],
      openToTravel: { type: Boolean, default: false },
    },
    contact: {
      whatsapp: { type: Boolean, default: false },
      email: { type: Boolean, default: false },
      call: { type: Boolean, default: false },
    },
    signupAttribution: {
      source: { type: String },
      audience: { type: String },
      campaign: { type: String },
      content: { type: String },
      referrerPath: { type: String },
      referrerUrl: { type: String },
      capturedAt: { type: Date },
    },
    profileTraffic: {
      impressions: { type: Number, default: 0 },
      clicks: { type: Number, default: 0 },
      lastImpressionAt: { type: Date, default: null },
      lastClickAt: { type: Date, default: null },
    },
    promotionalPrice: { type: Number, min: 0 },
    website: { type: String, set: externalUrlSetter },
    // Payout details (where admin sends earned money)
    payout: {
      upiId: { type: String, default: "" },
      mobile: { type: String, default: "" },
      accountHolderName: { type: String, default: "" },
      lastConfirmedAt: { type: Date, default: null },
      // When the UPI ID last changed and what it was — admins see "changed
      // recently" before paying, and the creator is emailed about the change.
      upiChangedAt: { type: Date, default: null },
      previousUpiId: { type: String, default: "" },
    },
    // Self-service "please call me to verify my mobile" ask — cleared once
    // the number is verified. Surfaced to admins in the Admin Users table.
    mobileCallbackRequestedAt: { type: Date, default: null },
    // Set alongside status: "declined" — shown back to the user so they know
    // what to fix instead of just seeing "Declined". Cleared on re-decline
    // with a new reason, or when the account is restored/re-accepted.
    declineReason: { type: String, default: "" },
    // Guards against re-sending the same incomplete-registration nudge every
    // day once its threshold is crossed — see PendingUserCleanupService.sendVerificationReminders.
    reminderDay7SentAt: { type: Date, default: null },
    reminderDay15SentAt: { type: Date, default: null },
    reminderDay30SentAt: { type: Date, default: null },
    // Commission override for early access, partners, premium creators
    commissionOverride: {
      enabled: { type: Boolean, default: false },
      overrideType: {
        type: String,
        enum: ["waiver", "discount", "fixed"],
        default: "discount",
      },
      value: { type: Number, default: 0 }, // For discount/fixed: percentage or amount
      validFrom: { type: Date, default: null },
      validUntil: { type: Date, default: null },
      notes: { type: String, default: "" },
      source: { type: String, default: "" },
      assignedBy: { type: String, default: "" },
      autoGenerated: { type: Boolean, default: false },
      assignedAt: { type: Date, default: null },
    },
    // Commission badge/tag for categorization
    // When this account got the automatic Early Access (0% commission) — once per account.
    earlyAccessGrantedAt: { type: Date, default: null },
    commissionBadge: {
      type: String,
      enum: [
        "early_access_creator",
        "zero_commission_creator",
        "premium_creator",
        "partner_creator",
        "featured_creator",
        "internal_test_creator",
        null,
      ],
      default: null,
    },
    status: {
      type: String,
      // deletion_pending = the user asked to delete their account and is in the
      // grace period (see UsersService.selfDeleteAccount / JwtAuthGuard).
      enum: ["pending", "accepted", "declined", "deleted", "deletion_pending"],
      default: "pending",
    },
    resetToken: { type: String, default: null, select: false }, // sha256 of the emailed token
    resetTokenExpires: { type: Number, default: null, select: false },
    // Admin-issued temporary password (support for users locked out after a reset).
    // While mustChangePassword is set, login succeeds only until tempPasswordExpiresAt
    // and the app forces a password change; any real password change clears these.
    mustChangePassword: { type: Boolean, default: false },
    tempPasswordExpiresAt: { type: Date, default: null },
    tempPasswordIssuedAt: { type: Date, default: null },
    tempPasswordIssuedBy: { type: String, default: null },
    // Last time the user clicked "Forgot password". Admins can issue a temporary
    // password only within 24h of this, and only once per request.
    passwordResetRequestedAt: { type: Date, default: null },
  },
  { timestamps: true },
);
InfluencerSchema.index({ categories: 1 });
InfluencerSchema.index({ verificationStatus: 1 });
InfluencerSchema.index({ "location.state": 1 });
InfluencerSchema.index({ "location.district": 1 });
InfluencerSchema.index({ resetToken: 1 }, { sparse: true });
InfluencerSchema.index({ commissionBadge: 1 });
// Partial index — only the small opted-in minority is indexed, since default is false.
InfluencerSchema.index(
  { featuredInMarketing: 1 },
  { partialFilterExpression: { featuredInMarketing: true } },
);
InfluencerSchema.pre("validate", function (next) {
  normalizeVerificationAuditLog(this);
  next();
});

stampPasswordChanges(InfluencerSchema);
assignPublicIdOnCreate(InfluencerSchema, "INF", "influencer_public_id");
export const InfluencerModel = model("Influencer", InfluencerSchema);

export const BrandSchema = new Schema(
  {
    socialMedia: [
      {
        // Stage 3A-0: server-generated stable account id (survives array
        // rebuilds/reorders) and canonical platform key. Never taken from the
        // browser — see mergeSocialMediaEntries (utils/social-account.util.ts).
        socialAccountId: { type: String },
        platformKey: { type: String },
        platform: { type: String },
        handle: { type: String },
        tier: { type: String },
        // When an admin or the automatic YouTube correction last changed the tier
        // (server-owned) — rates confirmed before it are flagged for review.
        tierChangedAt: { type: Date, default: null },
        // Server-owned permanent platform id (YouTube channel id, "UC…") learned from
        // an observation of this exact handle — links built from it survive renames.
        // Cleared when the handle is changed to another account.
        platformAccountId: { type: String, default: null },
        followersCount: { type: Number },
        contentTypes: [
          {
            name: { type: String },
            enabled: { type: Boolean, default: false },
            price: { type: Number, min: 0, default: 0 },
            // 3D-1d: server-set when the creator last set this rate (new row,
            // price or on/off changed). Null = never confirmed since tracking began.
            priceConfirmedAt: { type: Date, default: null },
          },
        ],
        selfReportedStats: {
          avgLikes: { type: Number, default: null },
          avgComments: { type: Number, default: null },
          postFrequencyPerWeek: { type: Number, default: null },
          lastUpdatedAt: { type: Date, default: null },
        },
      },
    ],
    // Periodic "are these still your accounts?" check (every 90 days).
    socialConfirmedAt: { type: Date, default: null },
    socialConfirmPromptedAt: { type: Date, default: null },
    socialMediaEditLog: [
      {
        platformIdx: { type: Number },
        socialAccountId: { type: String },
        platform: { type: String },
        oldHandle: { type: String },
        newHandle: { type: String },
        oldTier: { type: String },
        newTier: { type: String },
        changedBy: { type: String },
        changedByName: { type: String },
        changedAt: { type: Date, default: Date.now },
      },
    ],
    adminSocialNotifications: [
      {
        platformIdx: { type: Number },
        socialAccountId: { type: String },
        platform: { type: String },
        oldHandle: { type: String },
        newHandle: { type: String },
        oldTier: { type: String },
        newTier: { type: String },
        changedByName: { type: String },
        changedAt: { type: Date, default: Date.now },
        seen: { type: Boolean, default: false },
        userAction: { type: String, enum: ["confirmed", "cancelled"] },
        respondedAt: { type: Date },
      },
    ],
    googleMapAddress: { type: String },
    // Never returned unless a query asks for it with .select("+password") (login, password
    // change, self-delete) — no endpoint can leak the hash by returning a whole profile.
    password: { type: String, required: true, select: false },
    brandName: { type: String, required: true },
    description: { type: String, default: "" },
    contactPersonName: { type: String, default: "" },
    foundedYear: { type: Number, default: null },
    companySize: { type: String, default: "" },
    brandUsername: { type: String },
    email: { type: String, required: true, unique: true },
    publicId: { type: String, unique: true, sparse: true, index: true },
    firebaseUid: { type: String, default: null, index: true },
    phoneNumber: { type: String, required: true, set: phoneSetter },
    isEmailVerified: { type: Boolean, default: false },
    isMobileVerified: { type: Boolean, default: false },
    ...ProfileVerificationFields,
    firstRegisteredAt: { type: Date, default: Date.now },
    lastLoginAt: { type: Date, default: null },
    lastOpenedAt: { type: Date, default: null },
    /** First-login Founder Launch Offer modal — set once shown so it never re-shows full-screen after dismissal. */
    founderOfferSeenAt: { type: Date, default: null },
    // "Stop offer emails" link in Premium offer emails; account emails still go out.
    offerEmailsOptOut: { type: Boolean, default: false },
    communityJoined: { type: Boolean, default: false },
    communityState: { type: String, default: "" },
    communityName: { type: String, default: "" },
    communityJoinedAt: { type: Date, default: null },
    communityJoinedDate: { type: Date, default: null },
    brandLogo: [
      {
        url: { type: String, required: true },
        public_id: { type: String, required: true },
      },
    ], // Cloudinary image objects
    // Soft delete and media fields
    isDeleted: { type: Boolean, default: false },
    deletedAt: { type: Date },
    // Status before a soft/self delete, so a restore brings the account back as it was.
    statusBeforeDeletion: { type: String, default: "" },
    // Last restore — the pending-user cleanup counts its age from here, not signup.
    restoredAt: { type: Date, default: null },
    profileImage: { type: String },
    profileImagePublicId: { type: String },
    galleryImages: [
      {
        url: String,
        publicId: String,
      },
    ],
    isPremium: { type: Boolean, default: false },
    // Self-service opt-in: user must explicitly enable this before their
    // profile photo/logo can appear in public marketing surfaces (e.g. the
    // homepage hero banner). Being premium/verified is NOT sufficient consent.
    featuredInMarketing: { type: Boolean, default: false },
    // Who can view this profile at all — see applySearchEligibilityFilter /
    // applyApprovedEligibilityFilter in profile-eligibility.util.ts. Missing
    // (undefined, e.g. pre-existing accounts) is treated as PUBLIC everywhere
    // that filters on this field — no migration needed.
    profileVisibility: {
      type: String,
      enum: ["PUBLIC", "MEMBERS_ONLY", "PRIVATE"],
      default: "PUBLIC",
    },
    // Set by anonymizeUser() once a self-requested deletion's grace period
    // expires — distinguishes "PII stripped, row kept for referential
    // integrity" from a manual admin hard-delete (which removes the row
    // entirely). See cleanupExpiredSelfDeletionRequests.
    anonymized: { type: Boolean, default: false },
    premiumDuration: {
      type: String,
      enum: ["1m", "3m", "1y", null],
      default: null,
    },
    premiumStart: { type: Date, default: null },
    premiumEnd: { type: Date, default: null },
    // Who granted the current isPremium period — distinguishes an admin's
    // manual grant (PATCH /users/:id/premium) from a real payment
    // (payment.service.ts), so both the admin's View
    // User panel and the user's own dashboard can show "Granted by Admin"
    // instead of implying a paid subscription. null once isPremium is false.
    premiumSource: {
      type: String,
      enum: ["admin", "payment", null],
      default: null,
    },
    categories: [{ type: String }],
    languages: [{ type: String }],
    adminTags: [{ type: String }],
    website: { type: String, set: externalUrlSetter },
    location: {
      state: { type: String },
      district: { type: String },
      googleMapLink: { type: String },
    },
    products: [
      {
        url: { type: String, required: true },
        public_id: { type: String, required: true },
      },
    ], // For premium brands, up to 3 product images
    contact: {
      whatsapp: { type: Boolean, default: false },
      email: { type: Boolean, default: false },
      call: { type: Boolean, default: false },
    },
    signupAttribution: {
      source: { type: String },
      audience: { type: String },
      campaign: { type: String },
      content: { type: String },
      referrerPath: { type: String },
      referrerUrl: { type: String },
      capturedAt: { type: Date },
    },
    profileTraffic: {
      impressions: { type: Number, default: 0 },
      clicks: { type: Number, default: 0 },
      lastImpressionAt: { type: Date, default: null },
      lastClickAt: { type: Date, default: null },
    },
    promotionalPrice: { type: Number, min: 0 },
    // Admin verification decision (approve/reject/remove/pending). Added to the brand
    // schema 2026-10-18 — before that it was written but silently dropped;
    // cron/backfillBrandVerificationStatus.js restores it from verificationAuditLog.
    verificationStatus: {
      type: String,
      enum: ["not_submitted", "pending", "approved", "rejected", "removed"],
      default: "not_submitted",
    },
    verifiedByTrendStarz: { type: Boolean, default: false },
    // Set once when an admin approves the profile (action: "approve"/"approve_warning").
    // Lets "recently approved" queries sort/filter at the DB level instead of
    // scanning verificationAuditLog, independent of total collection size.
    approvedAt: { type: Date, default: null, index: true },
    // Self-service "please call me to verify my mobile" ask — cleared once
    // the number is verified. Surfaced to admins in the Admin Users table.
    mobileCallbackRequestedAt: { type: Date, default: null },
    // Set alongside status: "declined" — shown back to the user so they know
    // what to fix instead of just seeing "Declined". Cleared on re-decline
    // with a new reason, or when the account is restored/re-accepted.
    declineReason: { type: String, default: "" },
    // Guards against re-sending the same incomplete-registration nudge every
    // day once its threshold is crossed — see PendingUserCleanupService.sendVerificationReminders.
    reminderDay7SentAt: { type: Date, default: null },
    reminderDay15SentAt: { type: Date, default: null },
    reminderDay30SentAt: { type: Date, default: null },
    // Commission override for early access, partners, premium creators
    commissionOverride: {
      enabled: { type: Boolean, default: false },
      overrideType: {
        type: String,
        enum: ["waiver", "discount", "fixed"],
        default: "discount",
      },
      value: { type: Number, default: 0 }, // For discount/fixed: percentage or amount
      validFrom: { type: Date, default: null },
      validUntil: { type: Date, default: null },
      notes: { type: String, default: "" },
      source: { type: String, default: "" },
      assignedBy: { type: String, default: "" },
      autoGenerated: { type: Boolean, default: false },
      assignedAt: { type: Date, default: null },
    },
    // Commission badge/tag for categorization
    // When this account got the automatic Early Access (0% commission) — once per account.
    earlyAccessGrantedAt: { type: Date, default: null },
    commissionBadge: {
      type: String,
      enum: [
        "early_access_brand",
        "launch_partner",
        "zero_commission_brand",
        "partner_brand",
        "verified_brand",
        "premium_brand",
        "internal_test_brand",
        null,
      ],
      default: null,
    },
    status: {
      type: String,
      // deletion_pending = the user asked to delete their account and is in the
      // grace period (see UsersService.selfDeleteAccount / JwtAuthGuard).
      enum: ["pending", "accepted", "declined", "deleted", "deletion_pending"],
      default: "pending",
    },
    // Growth: 1 free contact-unlock per brand before requiring premium/payment
    freeUnlocksUsed: { type: Number, default: 0 },
    resetToken: { type: String, default: null, select: false }, // sha256 of the emailed token
    resetTokenExpires: { type: Number, default: null, select: false },
    // Admin-issued temporary password (support for users locked out after a reset).
    // While mustChangePassword is set, login succeeds only until tempPasswordExpiresAt
    // and the app forces a password change; any real password change clears these.
    mustChangePassword: { type: Boolean, default: false },
    tempPasswordExpiresAt: { type: Date, default: null },
    tempPasswordIssuedAt: { type: Date, default: null },
    tempPasswordIssuedBy: { type: String, default: null },
    // Last time the user clicked "Forgot password". Admins can issue a temporary
    // password only within 24h of this, and only once per request.
    passwordResetRequestedAt: { type: Date, default: null },
  },
  { timestamps: true },
);
BrandSchema.index({ status: 1 });
BrandSchema.index({ brandName: 1 });
BrandSchema.index({ resetToken: 1 }, { sparse: true });
BrandSchema.index({ commissionBadge: 1 });
// Partial index — only the small opted-in minority is indexed, since default is false.
BrandSchema.index(
  { featuredInMarketing: 1 },
  { partialFilterExpression: { featuredInMarketing: true } },
);
BrandSchema.pre("validate", function (next) {
  normalizeVerificationAuditLog(this);
  next();
});

stampPasswordChanges(BrandSchema);
assignPublicIdOnCreate(BrandSchema, "BRD", "brand_public_id");
export const BrandModel = model("Brand", BrandSchema);

// Photographer / Videographer schema
export const PhotographerSchema = new Schema(
  {
    // Never returned unless a query asks for it with .select("+password") (login, password
    // change, self-delete) — no endpoint can leak the hash by returning a whole profile.
    password: { type: String, required: true, select: false },
    name: { type: String, required: true },
    username: { type: String, default: "" },
    email: { type: String, required: true, unique: true },
    publicId: { type: String, unique: true, sparse: true, index: true },
    firebaseUid: { type: String, default: null, index: true },
    phoneNumber: { type: String, required: true, set: phoneSetter },
    isEmailVerified: { type: Boolean, default: false },
    isMobileVerified: { type: Boolean, default: false },
    ...ProfileVerificationFields,
    firstRegisteredAt: { type: Date, default: Date.now },
    lastLoginAt: { type: Date, default: null },
    lastOpenedAt: { type: Date, default: null },
    /** First-login Founder Launch Offer modal — set once shown so it never re-shows full-screen after dismissal. */
    founderOfferSeenAt: { type: Date, default: null },
    // "Stop offer emails" link in Premium offer emails; account emails still go out.
    offerEmailsOptOut: { type: Boolean, default: false },
    communityJoined: { type: Boolean, default: false },
    communityState: { type: String, default: "" },
    communityName: { type: String, default: "" },
    communityJoinedAt: { type: Date, default: null },
    communityJoinedDate: { type: Date, default: null },
    profileImages: [
      {
        url: { type: String, required: true },
        public_id: { type: String, required: true },
      },
    ],
    profileImage: { type: String },
    profileImagePublicId: { type: String },
    dateOfBirth: { type: Date, default: null },
    gender: { type: String, default: "" },
    portfolio: { type: String, default: "" }, // optional website/portfolio URL
    location: {
      state: { type: String, default: "" },
      district: { type: String, default: "" },
    },
    // Skill chips: e.g. "Fashion Photography", "Reels", "Drone"
    skills: [{ type: String }],
    // Pricing options: each entry has name, enabled flag, and price
    pricing: [
      {
        name: { type: String }, // e.g. "Starting Price", "Per Reel", "Per Shoot", "Hourly", "Equipment"
        enabled: { type: Boolean, default: false },
        price: { type: Number, min: 0, default: 0 },
      },
    ],
    // Equipment chips: e.g. "Sony", "Canon", "DJI", "iPhone Creator"
    equipment: [{ type: String }],
    // Social platforms for trust (at least one required before inviting/hiring)
    socialMedia: [
      {
        // Stage 3A-0: server-generated stable account id (survives array
        // rebuilds/reorders) and canonical platform key. Never taken from the
        // browser — see mergeSocialMediaEntries (utils/social-account.util.ts).
        socialAccountId: { type: String },
        platformKey: { type: String },
        platform: { type: String },
        handle: { type: String },
        tier: { type: String },
        // When an admin or the automatic YouTube correction last changed the tier
        // (server-owned) — rates confirmed before it are flagged for review.
        tierChangedAt: { type: Date, default: null },
        // Server-owned permanent platform id (YouTube channel id, "UC…") learned from
        // an observation of this exact handle — links built from it survive renames.
        // Cleared when the handle is changed to another account.
        platformAccountId: { type: String, default: null },
        followersCount: { type: Number },
        selfReportedStats: {
          avgLikes: { type: Number, default: null },
          avgComments: { type: Number, default: null },
          postFrequencyPerWeek: { type: Number, default: null },
          lastUpdatedAt: { type: Date, default: null },
        },
      },
    ],
    // Periodic "are these still your accounts?" check (every 90 days).
    socialConfirmedAt: { type: Date, default: null },
    socialConfirmPromptedAt: { type: Date, default: null },
    socialMediaEditLog: [
      {
        platformIdx: { type: Number },
        socialAccountId: { type: String },
        platform: { type: String },
        oldHandle: { type: String },
        newHandle: { type: String },
        oldTier: { type: String },
        newTier: { type: String },
        changedBy: { type: String },
        changedByName: { type: String },
        changedAt: { type: Date, default: Date.now },
      },
    ],
    adminSocialNotifications: [
      {
        platformIdx: { type: Number },
        socialAccountId: { type: String },
        platform: { type: String },
        oldHandle: { type: String },
        newHandle: { type: String },
        oldTier: { type: String },
        newTier: { type: String },
        changedByName: { type: String },
        changedAt: { type: Date, default: Date.now },
        seen: { type: Boolean, default: false },
        userAction: { type: String, enum: ["confirmed", "cancelled"] },
        respondedAt: { type: Date },
      },
    ],
    collaborationAvailability: {
      // Kept in sync with `state` (true only when "available") — existing readers use it.
      enabled: { type: Boolean, default: false },
      // 3D-1d: explicit choice; null = the creator never set it.
      state: {
        type: String,
        enum: ["available", "not_available", null],
        default: null,
      },
      stateUpdatedAt: { type: Date, default: null },
      // Option B: "not available" always ends; then back to never set + one reminder.
      notAvailableUntil: { type: Date, default: null },
      availableFor: [{ type: String }],
      preference: { type: String, default: "" },
      openToTravel: { type: Boolean, default: false },
    },
    contact: {
      whatsapp: { type: Boolean, default: false },
      email: { type: Boolean, default: false },
      call: { type: Boolean, default: false },
    },
    payout: {
      upiId: { type: String, default: "" },
      mobile: { type: String, default: "" },
      accountHolderName: { type: String, default: "" },
      lastConfirmedAt: { type: Date, default: null },
      // When the UPI ID last changed and what it was — admins see "changed
      // recently" before paying, and the creator is emailed about the change.
      upiChangedAt: { type: Date, default: null },
      previousUpiId: { type: String, default: "" },
    },
    // Self-service "please call me to verify my mobile" ask — cleared once
    // the number is verified. Surfaced to admins in the Admin Users table.
    mobileCallbackRequestedAt: { type: Date, default: null },
    // Set alongside status: "declined" — shown back to the user so they know
    // what to fix instead of just seeing "Declined". Cleared on re-decline
    // with a new reason, or when the account is restored/re-accepted.
    declineReason: { type: String, default: "" },
    // Guards against re-sending the same incomplete-registration nudge every
    // day once its threshold is crossed — see PendingUserCleanupService.sendVerificationReminders.
    reminderDay7SentAt: { type: Date, default: null },
    reminderDay15SentAt: { type: Date, default: null },
    reminderDay30SentAt: { type: Date, default: null },
    isDeleted: { type: Boolean, default: false },
    deletedAt: { type: Date },
    // Status before a soft/self delete, so a restore brings the account back as it was.
    statusBeforeDeletion: { type: String, default: "" },
    // Last restore — the pending-user cleanup counts its age from here, not signup.
    restoredAt: { type: Date, default: null },
    status: {
      type: String,
      // deletion_pending = the user asked to delete their account and is in the
      // grace period (see UsersService.selfDeleteAccount / JwtAuthGuard).
      enum: ["pending", "accepted", "declined", "deleted", "deletion_pending"],
      default: "pending",
    },
    signupAttribution: {
      source: { type: String },
      audience: { type: String },
      campaign: { type: String },
      content: { type: String },
      referrerPath: { type: String },
      referrerUrl: { type: String },
      capturedAt: { type: Date },
    },
    profileTraffic: {
      impressions: { type: Number, default: 0 },
      clicks: { type: Number, default: 0 },
      lastImpressionAt: { type: Date, default: null },
      lastClickAt: { type: Date, default: null },
    },
    resetToken: { type: String, default: null, select: false }, // sha256 of the emailed token
    resetTokenExpires: { type: Number, default: null, select: false },
    // Admin-issued temporary password (support for users locked out after a reset).
    // While mustChangePassword is set, login succeeds only until tempPasswordExpiresAt
    // and the app forces a password change; any real password change clears these.
    mustChangePassword: { type: Boolean, default: false },
    tempPasswordExpiresAt: { type: Date, default: null },
    tempPasswordIssuedAt: { type: Date, default: null },
    tempPasswordIssuedBy: { type: String, default: null },
    // Last time the user clicked "Forgot password". Admins can issue a temporary
    // password only within 24h of this, and only once per request.
    passwordResetRequestedAt: { type: Date, default: null },
    isPremium: { type: Boolean, default: false },
    // Self-service opt-in: user must explicitly enable this before their
    // profile photo/logo can appear in public marketing surfaces (e.g. the
    // homepage hero banner). Being premium/verified is NOT sufficient consent.
    featuredInMarketing: { type: Boolean, default: false },
    // Who can view this profile at all — see applySearchEligibilityFilter /
    // applyApprovedEligibilityFilter in profile-eligibility.util.ts. Missing
    // (undefined, e.g. pre-existing accounts) is treated as PUBLIC everywhere
    // that filters on this field — no migration needed.
    profileVisibility: {
      type: String,
      enum: ["PUBLIC", "MEMBERS_ONLY", "PRIVATE"],
      default: "PUBLIC",
    },
    // Set by anonymizeUser() once a self-requested deletion's grace period
    // expires — distinguishes "PII stripped, row kept for referential
    // integrity" from a manual admin hard-delete (which removes the row
    // entirely). See cleanupExpiredSelfDeletionRequests.
    anonymized: { type: Boolean, default: false },
    premiumDuration: {
      type: String,
      enum: ["1m", "3m", "1y", null],
      default: null,
    },
    premiumStart: { type: Date, default: null },
    premiumEnd: { type: Date, default: null },
    // Who granted the current isPremium period — distinguishes an admin's
    // manual grant (PATCH /users/:id/premium) from a real payment
    // (payment.service.ts), so both the admin's View
    // User panel and the user's own dashboard can show "Granted by Admin"
    // instead of implying a paid subscription. null once isPremium is false.
    premiumSource: {
      type: String,
      enum: ["admin", "payment", null],
      default: null,
    },
    adminTags: [{ type: String }],
    commissionOverride: {
      enabled: { type: Boolean, default: false },
      overrideType: {
        type: String,
        enum: ["waiver", "discount", "fixed"],
        default: "discount",
      },
      value: { type: Number, default: 0 },
      validFrom: { type: Date, default: null },
      validUntil: { type: Date, default: null },
      notes: { type: String, default: "" },
      source: { type: String, default: "" },
      assignedBy: { type: String, default: "" },
      autoGenerated: { type: Boolean, default: false },
      assignedAt: { type: Date, default: null },
    },
    // When this account got the automatic Early Access (0% commission) — once per account.
    earlyAccessGrantedAt: { type: Date, default: null },
    commissionBadge: {
      type: String,
      enum: [
        "early_access_creator",
        "zero_commission_creator",
        "premium_creator",
        "partner_creator",
        "featured_creator",
        "internal_test_creator",
        null,
      ],
      default: null,
    },
    verificationDocuments: [
      {
        url: { type: String, required: true },
        public_id: { type: String, required: true },
        originalName: { type: String, default: "" },
        mimeType: { type: String, default: "" },
        uploadedAt: { type: Date, default: Date.now },
      },
    ],
    verificationStatus: {
      type: String,
      enum: ["not_submitted", "pending", "approved", "rejected", "removed"],
      default: "not_submitted",
    },
    verificationDisclaimerAccepted: { type: Boolean, default: false },
    verificationAdminNotes: { type: String, default: "" },
    verifiedByTrendStarz: { type: Boolean, default: false },
    // Set once when an admin approves the profile (action: "approve"/"approve_warning").
    // Lets "recently approved" queries sort/filter at the DB level instead of
    // scanning verificationAuditLog, independent of total collection size.
    approvedAt: { type: Date, default: null, index: true },
    verificationAuditLog: [
      {
        action: {
          type: String,
          enum: [
            "submitted",
            "approved",
            "rejected",
            "removed",
            "status_changed",
            "notes_updated",
          ],
          required: true,
        },
        status: {
          type: String,
          enum: ["not_submitted", "pending", "approved", "rejected", "removed"],
          default: "not_submitted",
        },
        note: { type: String, default: "" },
        actorId: { type: String, default: "" },
        actorRole: { type: String, default: "" },
        actedAt: { type: Date, default: Date.now },
      },
    ],
  },
  { timestamps: true },
);
PhotographerSchema.index({ status: 1 });
PhotographerSchema.index({ skills: 1 });
PhotographerSchema.index({ "location.state": 1 });
PhotographerSchema.index({ resetToken: 1 }, { sparse: true });
PhotographerSchema.index({ commissionBadge: 1 });
// Partial index — only the small opted-in minority is indexed, since default is false.
PhotographerSchema.index(
  { featuredInMarketing: 1 },
  { partialFilterExpression: { featuredInMarketing: true } },
);
PhotographerSchema.pre("validate", function (next) {
  normalizeVerificationAuditLog(this);
  next();
});

stampPasswordChanges(PhotographerSchema);
assignPublicIdOnCreate(PhotographerSchema, "PHO", "photographer_public_id");
export const PhotographerModel = model("Photographer", PhotographerSchema);

export const AppSettingsSchema = new Schema({
  preApproveInfluencers: { type: Boolean, default: false },
  influencerRequireEmailVerified: { type: Boolean, default: true },
  influencerRequireMobileVerified: { type: Boolean, default: false },
  preApproveBrands: { type: Boolean, default: false },
  brandRequireEmailVerified: { type: Boolean, default: true },
  brandRequireMobileVerified: { type: Boolean, default: false },
  preApprovePhotographers: { type: Boolean, default: false },
  photographerRequireEmailVerified: { type: Boolean, default: true },
  photographerRequireMobileVerified: { type: Boolean, default: false },
  pendingUserAutoDeleteEnabled: { type: Boolean, default: false },
  pendingUserAutoDeleteDays: { type: Number, default: 45 },
  pendingUserAutoDeleteLastRunAt: { type: Date, default: null },
  pendingUserAutoDeleteLastRunCount: { type: Number, default: 0 },
  pendingUserAutoDeleteLastRunBy: { type: String, default: "" },
  // Last "sync email verification from Firebase" run (shown on admin Settings).
  firebaseEmailSyncLastRunAt: { type: Date, default: null },
  firebaseEmailSyncLastRunCount: { type: Number, default: 0 },
  firebaseEmailSyncLastRunBy: { type: String, default: "" },
  firebaseEmailSyncLastRunCounts: { type: Schema.Types.Mixed, default: null },
  // Cleans up orphaned Cloudinary uploads left in `_pending/*` folders when a
  // registration attempt uploads a photo/doc but never completes (abandoned
  // tab, failed validation) — those assets never get relocated to a real
  // entity folder and would otherwise sit in storage forever.
  pendingUploadAutoDeleteEnabled: { type: Boolean, default: false },
  pendingUploadAutoDeleteHours: { type: Number, default: 48 },
  pendingUploadAutoDeleteLastRunAt: { type: Date, default: null },
  pendingUploadAutoDeleteLastRunCount: { type: Number, default: 0 },
  pendingUploadAutoDeleteLastRunBy: { type: String, default: "" },
  // Nightly sweep of unused profile media (replaced photos, abandoned gallery
  // uploads) — admin/profile-media-cleanup.service.ts.
  profileMediaCleanupEnabled: { type: Boolean, default: true },
  profileMediaCleanupLastRunAt: { type: Date, default: null },
  profileMediaCleanupLastRunCount: { type: Number, default: 0 },
  profileMediaCleanupLastRunNote: { type: String, default: "" },
  campaignApprovalMode: {
    type: String,
    enum: ["manual", "auto_live"],
    default: "manual",
  },
  collaborationApprovalMode: {
    type: String,
    enum: ["manual", "auto_live"],
    default: "manual",
  },
  paymentGatewayMode: {
    type: String,
    enum: ["manual", "razorpay_fallback", "razorpay_only"],
    default: "razorpay_fallback",
  },
  platformFeeEnabled: { type: Boolean, default: false },
  platformFeePercent: { type: Number, default: 5 },
  brandFeePercent: { type: Number, default: null },
  influencerFeePercent: { type: Number, default: 0 },
  photographerFeePercent: { type: Number, default: 0 },
  influencerRecipientFeePercent: { type: Number, default: 0 },
  photographerRecipientFeePercent: { type: Number, default: 0 },
  brandRecipientFeePercent: { type: Number, default: 0 },
  // Premium rates (null = same as the Free rate above) — see payments-payouts/fee-rates.util.
  brandFeePercentPremium: { type: Number, default: null },
  influencerFeePercentPremium: { type: Number, default: null },
  photographerFeePercentPremium: { type: Number, default: null },
  influencerRecipientFeePercentPremium: { type: Number, default: null },
  photographerRecipientFeePercentPremium: { type: Number, default: null },
  platformCommissionPercent: { type: Number, default: 12 },
  inviteUnlockFee: { type: Number, default: 499 },
  // Fixed platform fee (₹, + GST) per confirmed creator on unpaid campaigns; 0 = off.
  barterPlatformFee: { type: Number, default: 0 },
  locationPlatformFee: { type: Number, default: 0 },
  minimumCampaignFee: { type: Number, default: 1000 },
  gstPercent: { type: Number, default: 0 },
  // TrendStarZ's GST registration number. No GST is charged without a valid one
  // (payments-payouts/fee-rates.util effectiveGstPercent), whatever gstPercent says.
  gstin: { type: String, default: "", trim: true, uppercase: true },
  // Also charge GST on the creator payout fee (deducted from the payout). Off
  // until the accountant confirms; while off the creator fee is GST-inclusive.
  creatorFeeGstEnabled: { type: Boolean, default: false },
  submissionApprovalWaitHours: {
    type: Number,
    default: WORKFLOW_TIMING_DEFAULTS.submissionApprovalWaitHours,
  },
  submissionAutoCompleteGraceHours: {
    type: Number,
    default: WORKFLOW_TIMING_DEFAULTS.submissionAutoCompleteGraceHours,
  },
  payoutReleaseWaitHours: {
    type: Number,
    default: WORKFLOW_TIMING_DEFAULTS.payoutReleaseWaitHours,
  },
  disputeResponseWaitHours: {
    type: Number,
    default: WORKFLOW_TIMING_DEFAULTS.disputeResponseWaitHours,
  },
  campaignAutoCloseGraceHours: {
    type: Number,
    default: WORKFLOW_TIMING_DEFAULTS.campaignAutoCloseGraceHours,
  },
  // Paid-collab terms v2 (paid-slot rule + fee credit) start here. Null = not active.
  // Set only after the legal review; applies to payments made from this moment.
  paidCollabTermsV2EffectiveAt: { type: Date, default: null },
  earlyAccessCommissionPercent: { type: Number, default: 0 },
  partnerCommissionPercent: { type: Number, default: 2 },
  internalTestCommissionPercent: { type: Number, default: 0 },
  earlyAccessAssignmentMode: {
    type: String,
    enum: ["manual", "auto"],
    default: "manual",
  },
  earlyAccessLastRunAt: { type: Date, default: null },
  earlyAccessLastRunStatus: { type: String, default: "" },
  earlyAccessLastRunDetails: { type: String, default: "" },
  earlyAccessLastRunMode: { type: String, default: "" },
  feeActivationDate: { type: Date },
  // Support contact — admin-managed, surfaced as banner on campaign management page
  // and (post-Razorpay launch) kept as a "Need help?" channel for queries.
  supportContactEnabled: { type: Boolean, default: true },
  supportContactEmail: { type: String, default: "support@trendstarz.in" },
  // Video (File Share): creators also share the file with this address so admin can settle disputes.
  fileShareReviewEmail: { type: String, default: "sundeep.oneinfo+admin@gmail.com" },
  supportContactPhone: { type: String, default: "" },
  supportContactWhatsapp: { type: String, default: "" },
  verificationCallNumber: { type: String, default: "" },
  otpVerificationEnabled: { type: Boolean, default: false },
  supportContactMessage: {
    type: String,
    default:
      "For now, please contact our team to complete campaign payments. Our admin will update the payment status once received.",
  },
  // Campaign payment UPI address shown to brands on the payment screen
  paymentUpiId: { type: String, default: "trendstarzin@kotak" },
  // Navbar link visibility controls (admin-managed)
  showSearchLink: { type: Boolean, default: true },
  showRegisterInfluencerLink: { type: Boolean, default: true },
  showRegisterBrandLink: { type: Boolean, default: true },
  showRegisterPhotographerLink: { type: Boolean, default: true },
  // Search page tab visibility controls (admin-managed)
  showInfluencerSearchTab: { type: Boolean, default: true },
  showPhotographerSearchTab: { type: Boolean, default: true },
  campaignTypeConfigs: {
    type: [Schema.Types.Mixed],
    default: () => [],
  },
  campaignAccessModeConfigs: {
    type: [Schema.Types.Mixed],
    default: () => [],
  },
  // Minimum number of days a campaign's start date must be from today.
  minCampaignStartDays: { type: Number, default: 3 },
  // Maximum allowed campaign duration (start to end date), in days.
  maxCampaignDurationDays: { type: Number, default: 15 },
  // Barter / location: days the creator has to post after the product is delivered
  // or the visit is checked in (capped at maxCampaignDurationDays from the start).
  postAfterDeliveryDays: { type: Number, default: 7 },
  // Product campaigns that ship (campaigns/product-timeline.util): days after the
  // start to accept, days after accept-by for the host to ship, and the shipping
  // days that set the earliest post date (accept-by + this).
  productAcceptanceDays: { type: Number, default: 2 },
  productShipByDays: { type: Number, default: 2 },
  productShippingDays: { type: Number, default: 5 },
});
export const AppSettingsModel = model("AppSettings", AppSettingsSchema);

export const CategorySchema = new Schema({
  name: { type: String, required: true },
  role: {
    type: String,
    enum: ["influencer", "brand", "photographer", "both"],
    default: "both",
  },
  showInFrontend: { type: Boolean, default: true },
  sortIndex: { type: Number, default: 0 },
});
export const CategoryModel = model("Category", CategorySchema);

export const StateSchema = new Schema({
  name: { type: String, required: true },
  showInFrontend: { type: Boolean, default: true },
});
export const StateModel = model("State", StateSchema);

export const DistrictSchema = new Schema({
  name: { type: String, required: true },
  state: { type: String, required: true },
  showInFrontend: { type: Boolean, default: true },
});
DistrictSchema.index({ state: 1 });
export const DistrictModel = model("District", DistrictSchema);

export const WhatsAppCommunitySchema = new Schema(
  {
    state: { type: String, required: true, trim: true },
    stateKey: { type: String, required: true, trim: true },
    communityName: { type: String, required: true, trim: true },
    communityLink: { type: String, required: true, trim: true },
    qrCode: { type: String, default: "", trim: true },
    isActive: { type: Boolean, default: true },
  },
  { timestamps: true },
);
WhatsAppCommunitySchema.index({ stateKey: 1 }, { unique: true });
export const WhatsAppCommunityModel = model(
  "WhatsAppCommunity",
  WhatsAppCommunitySchema,
);

export const SocialMediaSchema = new Schema({
  name: { type: String, required: true },
  showInFrontend: { type: Boolean, default: true },
  // Stable id for entries the code relies on (e.g. "file_share_video").
  key: { type: String },
  // Campaign deliverable only (not a social account): kept out of signup,
  // profile and Search lists. See utils/file-share-video.util.ts.
  campaignOnly: { type: Boolean, default: false },
  icon: { type: String },
  color: { type: String },
  handleLabel: { type: String, default: "Handle" },
  followersLabel: { type: String, default: "Followers" },
  contentTypes: [
    {
      name: { type: String, required: true },
      visible: { type: Boolean, default: true },
    },
  ],
});
export const SocialMediaModel = model("SocialMedia", SocialMediaSchema);

// Campaign schema
export const CampaignSchema = new Schema(
  {
    // Owner id as a 24-hex string (brand or photographer). Type locked 2026-10-17 to what every stored row already holds (cron/auditIdTypes.js).
    brandId: {
      type: String,
      ref: "Brand",
      required: true,
      index: true,
    },
    title: { type: String, required: true },
    description: { type: String },
    // Suggested reel/short script or key talking points for creators — optional, adaptable guide.
    script: { type: String },
    campaignType: {
      type: String,
      enum: [
        // Brand-led campaign types
        "paid_collab",
        "product",
        "invite_location",
        // Photographer-led collaboration types
        "portfolio_collab",
        "reel_collab",
        "creative_project",
      ],
      default: "paid_collab",
      index: true,
    },
    // Logistics discriminator — derived from campaignType + ownerType + shoot/shipping flags.
    // Additive: existing consumers still use campaignType. New consumers can branch on this
    // to keep downstream logic (fulfilment, dashboards, analytics) decoupled from
    // creator-facing campaign labels.
    logisticsType: {
      type: String,
      enum: [
        "none",
        "ship_to_creator",
        "in_person_event",
        "on_location_shoot",
        "remote_delivery",
      ],
      default: "none",
      index: true,
    },
    campaignMode: {
      type: String,
      enum: ["invite_only", "tier_filtered_open"],
      default: "invite_only",
      index: true,
    },
    // grace_24h = late submissions allowed up to 24h after selectedPostDate; strict = no grace at all.
    postingDeadlineMode: {
      type: String,
      enum: ["grace_24h", "strict"],
      default: "grace_24h",
    },
    ownerType: {
      type: String,
      enum: ["brand", "photographer"],
      default: "brand",
      index: true,
    },
    inviteRecipientRole: {
      type: String,
      enum: ["influencer", "photographer"],
      default: "influencer",
      index: true,
    },
    /**
     * Multi-role invite slots (additive). Models campaigns that need more than
     * one creator role on the same shoot/event, e.g. "1 photographer + 2
     * influencers". When empty, the legacy single-role `inviteRecipientRole`
     * + `maxInfluencers` flow is used. Consumers MUST treat absence as the
     * legacy single-role mode for backwards-compatibility.
     */
    inviteSlots: [
      {
        role: {
          type: String,
          enum: ["influencer", "photographer"],
          required: true,
        },
        count: { type: Number, required: true, min: 1 },
        // Compensation override per slot (paise). Optional — falls back to
        // campaign-level `pricePerInfluencer` when not set.
        comp: { type: Number, min: 0, default: null },
        // Free-text role notes (e.g. "fashion creator", "reel specialist").
        notes: { type: String, default: "" },
      },
    ],
    requestKind: {
      type: String,
      enum: [
        "brand_campaign",
        "creative_requirement",
        "photographer_collaboration",
      ],
      default: "brand_campaign",
      index: true,
    },
    image: {
      url: { type: String },
      public_id: { type: String },
    },
    status: {
      type: String,
      enum: [
        "draft",
        "pending",
        "pending_review",
        "needs_changes",
        "active",
        "rejected",
        "completed",
        "cancelled",
      ],
      default: "draft",
    },
    moderationNote: { type: String, default: "" },
    moderatedBy: { type: String, default: "" },
    moderatedAt: { type: Date, default: null },
    // First time the campaign went active — open campaigns judge creators'
    // state/district/niches as of this moment (campaign-eligibility-history.util).
    liveAt: { type: Date, default: null },
    // Who/what actually completed the campaign — distinguishes a host's manual
    // "End campaign" from the hourly auto-complete safety-net cron from an
    // admin emergency override (see force-complete below).
    completedBy: { type: String, enum: ["host", "auto", "admin"], default: null },
    completedAt: { type: Date, default: null },
    // Emergency admin-only overrides (force-complete / cancel-participation).
    // Kept separate from the moderation fields above since these apply to
    // live/active campaigns, not the approve/reject review workflow.
    adminOverrideAction: {
      type: String,
      enum: ["force_complete", "cancel_participation", "extend_end_date"],
      default: null,
    },
    adminOverrideReason: { type: String, default: "" },
    adminOverrideBy: { type: String, default: "" },
    adminOverrideAt: { type: Date, default: null },
    budgetMin: { type: Number, min: 0 },
    budgetMax: { type: Number, min: 0 },
    pricePerInfluencer: { type: Number, min: 0 }, // paise
    maxInfluencers: { type: Number },
    minInfluencers: { type: Number },
    acceptanceDeadline: { type: Date },
    // Product campaigns that ship, created from 2026-11-11: accept-by = start + 2,
    // ship-by and earliest post date stored here (campaigns/product-timeline.util).
    // Older campaigns have none and keep their own dates.
    productTimeline: { type: Boolean, default: undefined },
    shipByDate: { type: Date, default: undefined },
    earliestPostDate: { type: Date, default: undefined },
    estimatedBudget: { type: Number, min: 0 }, // paise
    timelineStart: { type: Date },
    timelineEnd: { type: Date },
    startDate: { type: Date },
    endDate: { type: Date },
    // Set when the host uses their one post-approval date change (see CampaignsService.assertDateChangeAllowed).
    datesChangedAt: { type: Date, default: null },
    // When the campaign took one of the host's monthly campaign slots (left draft/rejected).
    slotUsedAt: { type: Date, default: null },
    platforms: [{ type: String }],
    categories: [{ type: String }],
    deliverables: [{ type: String }],
    socialMedia: [
      {
        platform: { type: String },
        contentTypes: [
          {
            name: { type: String },
            enabled: { type: Boolean, default: false },
            price: { type: Number, min: 0, default: 0 },
            // 3D-1d: server-set when the creator last set this rate (new row,
            // price or on/off changed). Null = never confirmed since tracking began.
            priceConfirmedAt: { type: Date, default: null },
            // Video (File Share) formats only.
            aspectRatio: { type: String, enum: ["9:16", "16:9", "both"] },
          },
        ],
      },
    ],
    // Video (File Share): email the creator shares the file with (empty = host's login email).
    fileShareAccessEmail: { type: String, trim: true, lowercase: true },
    minFollowerCount: { type: Number },
    maxFollowerCount: { type: Number },
    minInfluencerTier: { type: String },
    targetTiers: [{ type: String }],
    targetState: { type: String },
    targetDistrict: { type: String },
    targetCities: [{ type: String }],
    // Stage 3B-1: optional creator-language requirement (names from the
    // `languages` master list). Stored for future matching only — nothing
    // filters on it yet, and campaigns without it remain fully valid.
    languages: { type: [String], default: undefined },
    platformPreference: { type: String },
    specialInstructions: { type: String },
    // photographer collaboration location fields
    shootLocationType: { type: String },
    shootLocationAddress: { type: String },
    shootLocationMapUrl: { type: String, set: externalUrlSetter },
    shootLocationNotes: { type: String },
    // invite_location specific fields
    venueName: { type: String },
    venueAddress: { type: String },
    venueCity: { type: String },
    venueDistrict: { type: String },
    venueState: { type: String },
    venueGoogleMapUrl: { type: String, set: externalUrlSetter },
    productValue: { type: Number, min: 0 },
    productDescription: { type: String },
    productPaymentMode: { type: String },
    productPaymentAmount: { type: Number, min: 0 },
    productShippingRequired: { type: Boolean, default: false },
    // Product shipping: what the creator must tell the host when accepting
    // (e.g. "Shirt size (Men)"), and optional fixed choices ("S, M, L, XL").
    // Empty question = nothing asked. See campaigns/product-option.util.
    productOptionQuestion: { type: String, default: "" },
    productOptionChoices: { type: [String], default: undefined },
    inviteBenefits: { type: String },
    // Campaign Resources — assets/links shared with the influencer once they accept.
    promotionUrlType: {
      type: String,
      enum: [
        "website",
        "app_store",
        "play_store",
        "instagram",
        "facebook",
        "youtube",
        "whatsapp",
        "other",
      ],
    },
    promotionUrl: { type: String, set: externalUrlSetter },
    suggestedCaption: { type: String },
    hashtags: { type: String },
    resourceImages: [
      {
        url: { type: String, required: true },
        public_id: { type: String, required: true },
      },
    ],
  },
  { timestamps: true },
);
// Human-readable sequential display ID (e.g. 1001, 1002 → shown as CMP-1001)
// Sparse unique so existing documents without the field are unaffected until backfilled.
CampaignSchema.add({
  campaignNumber: { type: Number, index: true, unique: true, sparse: true },
});
CampaignSchema.index({ status: 1 });
CampaignSchema.pre("validate", function (this: any) {
  if (this.status === "active" && !this.liveAt) this.liveAt = new Date();
});
export const CampaignModel = model("Campaign", CampaignSchema);

// Atomic sequence counter — one document per named counter (e.g. { _id: 'campaign' })
export const CounterSchema = new Schema({
  _id: { type: String, required: true },
  seq: { type: Number, default: 1000 },
});
export const CounterModel = model("Counter", CounterSchema);
