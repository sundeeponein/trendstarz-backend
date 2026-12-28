/**
 * WhatsApp templates added for account, Premium and campaign-money events —
 * the exact text to submit in Meta Business Manager → WhatsApp Manager →
 * Message templates, and the switch that turns each one on.
 *
 * Nothing here sends until BOTH are true:
 *  1. WHATSAPP_CLOUD_API_TOKEN + WHATSAPP_PHONE_NUMBER_ID are set (Railway), and
 *  2. the template's name is listed in WHATSAPP_TEMPLATES (comma-separated, or
 *     "all") — add a name only after Meta shows it as Approved.
 *
 * Older templates (campaign_* alerts, verification reminders) keep their own
 * switches (ENABLE_CAMPAIGN_WHATSAPP / credentials) while WHATSAPP_TEMPLATES is
 * unset; once it is set, it controls every template.
 *
 * Every body ends with the line "– Team TrendStarz": Meta refuses a body that
 * ends (or starts) with a {{n}} variable, and most of ours end with a link.
 *
 * Keep the text purely informational — no prices, offers or discounts — or Meta
 * re-categorises it as Marketing (higher cost, needs opt-in).
 */

export interface WhatsAppTemplateSpec {
  name: string;
  category: "UTILITY";
  /** What each {{n}} is, in order. */
  params: string[];
  /** Body text exactly as it should be submitted to Meta. */
  body: string;
  /** When it is sent. */
  trigger: string;
}

export const NEW_WHATSAPP_TEMPLATES: WhatsAppTemplateSpec[] = [
  {
    name: "campaign_invite_received",
    category: "UTILITY",
    params: [
      "creator name",
      "sender name",
      "sender role (Brand / Photographer / Influencer)",
      "campaign title",
      "location (venue for location visits, else \"No visit needed\")",
      "respond-before date",
      "invite link",
    ],
    trigger: "When a host sends a campaign invite on a live campaign (once per invite).",
    body:
      "Hi {{1}}, you have a new campaign invite from {{2}} ({{3}}) for \"{{4}}\".\n\n📍 Location: {{5}}\n📅 Respond Before: {{6}}\n\nThis is a TrendStarZ campaign invitation, not an Instagram native Collab post invitation.\n\nView the brief and respond here: {{7}}\n\n– Team TrendStarz",
  },
  {
    name: "welcome_user",
    category: "UTILITY",
    params: ["display name", "dashboard link"],
    trigger: "Once, within ~15 minutes of a new account being created (any role).",
    body:
      "Hi {{1}}, welcome to TrendStarz! 👋\n\nYour account is ready. Complete your profile so brands and creators can find you: {{2}}\n\nYou'll get important updates about your account and campaigns on this number.\n\n– Team TrendStarz",
  },
  {
    name: "premium_activated",
    category: "UTILITY",
    params: ["display name", "plan name", "valid until date", "dashboard link"],
    trigger: "When Premium starts: Razorpay payment confirmed, admin approves a UPI/QR payment, or admin grants Premium.",
    body:
      "Hi {{1}}, your {{2}} is now active ✅\n\nValid until: {{3}}\n\nOpen your dashboard: {{4}}\n\n– Team TrendStarz",
  },
  {
    name: "campaign_payment_received_host",
    category: "UTILITY",
    params: ["host name", "campaign title", "creator name", "campaigns link"],
    trigger: "When TrendStarz confirms the host's payment for an accepted creator (UTR verified by admin or Razorpay confirmed).",
    body:
      "Hi {{1}}, we have received your payment for \"{{2}}\" ✅\n\n{{3}} can now start working on the campaign. Track progress here: {{4}}\n\n– Team TrendStarz",
  },
  {
    name: "campaign_start_posting",
    category: "UTILITY",
    params: ["creator name", "campaign title", "dashboard link"],
    trigger: "Same moment as campaign_payment_received_host, to the creator.",
    body:
      "Hi {{1}}, payment for \"{{2}}\" is confirmed ✅\n\nYou can start creating and posting your content now. Details: {{3}}\n\n– Team TrendStarz",
  },
  {
    name: "campaign_product_shipped",
    category: "UTILITY",
    params: [
      "creator name",
      "campaign title",
      "courier",
      "tracking ID",
      "tracking link (or \"Use the tracking ID on the courier's website\")",
      "invite link",
    ],
    trigger: "When the host first marks a product campaign shipped (courier + tracking ID + shipped date saved).",
    body:
      "Hi {{1}}, your product for \"{{2}}\" has been shipped 📦\n\nCourier: {{3}}\nTracking ID: {{4}}\nTrack: {{5}}\n\nWhen it arrives, tap \"I received the product\" here: {{6}}\n\n– Team TrendStarz",
  },
  {
    name: "campaign_post_approved",
    category: "UTILITY",
    params: ["creator name", "campaign title", "dashboard link"],
    trigger: "When the host approves the creator's submitted post.",
    body:
      "Hi {{1}}, your post for \"{{2}}\" was approved 🎉\n\nYour payout is now being processed. Details: {{3}}\n\n– Team TrendStarz",
  },
  {
    name: "campaign_changes_requested",
    category: "UTILITY",
    params: ["creator name", "campaign title", "reason", "dashboard link"],
    trigger: "When the host disputes a submission the first time (creator can fix and resubmit within 12 hours).",
    body:
      "Hi {{1}}, the host asked for changes to your post for \"{{2}}\".\n\nReason: {{3}}\n\nPlease review and resubmit within 12 hours: {{4}}\n\n– Team TrendStarz",
  },
  {
    name: "campaign_submission_under_review",
    category: "UTILITY",
    params: ["creator name", "campaign title", "dashboard link"],
    trigger: "When the host rejects the resubmission — it goes to TrendStarz review and the payout is on hold.",
    body:
      "Hi {{1}}, the host did not accept your resubmitted post for \"{{2}}\".\n\nThe TrendStarz team will review it and update you. Details: {{3}}\n\n– Team TrendStarz",
  },
  {
    name: "campaign_payout_sent",
    category: "UTILITY",
    params: ["creator name", "payout amount (₹, after fees)", "campaign title", "payout reference (UTR)", "dashboard link"],
    trigger:
      "When the creator's payout is marked paid — admin Mark paid, a RazorpayX payout confirmed, or the automatic payout. Once per invite; the admin's manual Payment message uses the same text and counts as the same send.",
    // A payment receipt for money already earned — transactional, so Utility (not a price or offer).
    body:
      "Hi {{1}}, your payment of {{2}} for \"{{3}}\" has been sent to your UPI ID.\n\nReference: {{4}}\n\nThank you for collaborating with TrendStarz! Details: {{5}}\n\n– Team TrendStarz",
  },
  {
    name: "campaign_completed_host",
    category: "UTILITY",
    params: ["host name", "campaign title", "creator name", "campaigns page link"],
    trigger:
      "When a creator's part of a campaign is completed — post approved (by the host, automatically after 24 hours, or by TrendStarz), a location visit checked in, or a dispute released to the creator. Once per invite.",
    body:
      "Hi {{1}}, your campaign \"{{2}}\" with {{3}} is complete.\n\nLeave a review for the creator: {{4}}\n\n– Team TrendStarz",
  },
];

/**
 * Bodies of older templates whose admin copy button sends the same text
 * (the rest still live as comments in campaign-alert-messages.ts).
 */
const LEGACY_TEMPLATE_BODIES: Record<string, string> = {
  campaign_invite_accepted_owner:
    "Hi {{1}}, {{2}} accepted your invite for \"{{3}}\".\n\nNext step: confirm the creator (complete the payment if it is a paid campaign) so they can start: {{4}}\n\n– Team TrendStarz",
};

/**
 * The exact text a template sends, with its params filled in — used for the
 * admin's manual WhatsApp button so manual and automatic messages never differ.
 */
export function whatsAppTemplateText(name: string, bodyParams: string[]): string {
  const body =
    NEW_WHATSAPP_TEMPLATES.find((t) => t.name === name)?.body ?? LEGACY_TEMPLATE_BODIES[name] ?? "";
  // Cleaned exactly as WhatsAppService does before sending.
  return body.replace(/\{\{(\d+)\}\}/g, (_, n) => whatsAppParam(bodyParams[Number(n) - 1]));
}

/** Creator dashboard link that opens this invite. */
export function creatorInviteLink(role: unknown, inviteId: unknown, env: NodeJS.ProcessEnv = process.env): string {
  const base = (env.FRONTEND_URL || "https://trendstarz.in").replace(/\/+$/, "");
  const page = String(role || "").toLowerCase() === "photographer" ? "/photographer-dashboard" : "/influencer-dashboard";
  const id = String(inviteId || "");
  return id ? `${base}${page}?invite=${id}` : `${base}${page}`;
}

/** Host's campaigns page. */
export function hostCampaignsLink(env: NodeJS.ProcessEnv = process.env): string {
  return `${(env.FRONTEND_URL || "https://trendstarz.in").replace(/\/+$/, "")}/campaigns`;
}

/** campaign_invite_received params, in order. */
export function inviteReceivedParams(f: {
  creatorName: string;
  senderName: string;
  senderRole: unknown;
  campaignTitle: string;
  /** inviteLocationLabel(campaign) */
  location: string;
  /** campaignRespondBeforeLabel(campaign) */
  respondBefore: string;
  inviteUrl: string;
}): string[] {
  return [
    f.creatorName,
    f.senderName,
    campaignSenderRoleLabel(f.senderRole),
    f.campaignTitle,
    f.location,
    f.respondBefore,
    f.inviteUrl,
  ];
}

/** campaign_payment_received_host params, in order. */
export function paymentReceivedHostParams(f: {
  hostName: string;
  campaignTitle: string;
  creatorName: string;
  campaignsUrl: string;
}): string[] {
  return [f.hostName, f.campaignTitle, f.creatorName, f.campaignsUrl];
}

/** campaign_start_posting params, in order. */
export function startPostingParams(f: { creatorName: string; campaignTitle: string; inviteUrl: string }): string[] {
  return [f.creatorName, f.campaignTitle, f.inviteUrl];
}

/** campaign_payout_sent params, in order. */
export function payoutSentParams(f: {
  creatorName: string;
  /** Already formatted, e.g. "₹980". */
  amount: string;
  campaignTitle: string;
  payoutReference?: string;
  inviteUrl: string;
}): string[] {
  return [
    f.creatorName,
    f.amount,
    f.campaignTitle,
    String(f.payoutReference || "").trim() || "Shown in your TrendStarz dashboard",
    f.inviteUrl,
  ];
}

/** campaign_completed_host params, in order. */
export function campaignCompletedHostParams(f: {
  hostName: string;
  campaignTitle: string;
  creatorName: string;
  campaignsUrl: string;
}): string[] {
  return [f.hostName, f.campaignTitle, f.creatorName, f.campaignsUrl];
}

/** campaign_product_shipped params, in order. */
export function productShippedParams(f: {
  creatorName: string;
  campaignTitle: string;
  courier: string;
  trackingId: string;
  trackingUrl?: string;
  inviteUrl: string;
}): string[] {
  return [
    f.creatorName,
    f.campaignTitle,
    f.courier,
    f.trackingId,
    String(f.trackingUrl || "").trim() || "Use the tracking ID on the courier's website",
    f.inviteUrl,
  ];
}

/** "Brand" / "Photographer" / "Influencer" — who sent a campaign invite. */
export function campaignSenderRoleLabel(role: unknown): string {
  const r = String(role || "").toLowerCase();
  return r === "photographer" ? "Photographer" : r === "influencer" ? "Influencer" : "Brand";
}

/** Templates that existed before WHATSAPP_TEMPLATES and keep their old switches while it is unset. */
const LEGACY_TEMPLATES = new Set([
  "campaign_approved_owner",
  "campaign_new_match_open",
  "campaign_new_match_invite",
  "campaign_invite_accepted_owner",
  "campaign_post_submitted_owner",
  "campaign_posting_reminder",
  "email_verification_reminder",
  "profile_photo_not_verified",
  "mobile_otp_verification_reminder",
  "mobile_verification_call_reminder",
]);

/** Names listed in WHATSAPP_TEMPLATES, or "all" / null (unset). */
export function enabledWhatsAppTemplates(env: NodeJS.ProcessEnv = process.env): Set<string> | "all" | null {
  const raw = String(env.WHATSAPP_TEMPLATES || "").trim();
  if (!raw) return null;
  if (raw.toLowerCase() === "all") return "all";
  return new Set(raw.split(",").map((s) => s.trim()).filter(Boolean));
}

/**
 * Whether this template may be sent. `newUse` marks a new automatic use of an
 * older template (e.g. the mobile reminder, until now admin-button only): it
 * needs the template listed too, so turning on credentials alone changes nothing.
 */
export function isWhatsAppTemplateEnabled(
  name: string,
  opts: { newUse?: boolean } = {},
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const enabled = enabledWhatsAppTemplates(env);
  if (enabled === "all") return true;
  if (enabled) return enabled.has(name);
  return LEGACY_TEMPLATES.has(name) && !opts.newUse;
}

/** "31 Oct 2027" in India time. */
export function whatsAppDate(d: Date | string | null | undefined): string {
  if (!d) return "-";
  const date = new Date(d);
  if (!Number.isFinite(date.getTime())) return "-";
  return new Intl.DateTimeFormat("en-IN", { day: "numeric", month: "short", year: "numeric", timeZone: "Asia/Kolkata" }).format(date);
}

/** Meta rejects empty params and params with newlines/tabs or 4+ spaces. */
export function whatsAppParam(value: unknown, fallback = "-"): string {
  const text = String(value ?? "").replace(/[\r\n\t]+/g, " ").replace(/ {4,}/g, " ").trim().slice(0, 300);
  return text || fallback;
}
