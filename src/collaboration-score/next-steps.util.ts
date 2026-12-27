import { CollectedPlatformData } from "./collectors/collector.interface";
import { engagementTargetPercent, followerEngagement } from "./follower-engagement.util";

/** The five parts of the score, as the creator's breakdown names them. */
export type ScorePart =
  | "profileCompleteness"
  | "contentQuality"
  | "postingConsistency"
  | "professionalBranding"
  | "campaignReadiness";

/** What the creator can do to raise one part. Fixed rules only, never AI. Owner-only. */
export interface NextStep {
  part: ScorePart;
  actions: string[];
}

export const PROFILE_PHOTO_ISSUE_CODES = new Set([
  "PROFILE_PHOTO_MISSING",
  "PROFILE_PHOTO_SCREENSHOT",
  "PROFILE_PHOTO_LOW_QUALITY",
  "PROFILE_PHOTO_BLURRY",
  "PROFILE_PHOTO_QUALITY",
]);

const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_ACTIONS = 3;

interface NextStepsInput {
  profile: any;
  userType: string;
  flags: any[];
  eligibility: { eligible: boolean; blockers: string[] };
  collectedPlatforms: CollectedPlatformData[];
}

interface PartScores {
  profileCompletenessScore: number;
  contentQualityScore: number;
  postingConsistencyScore: number;
  professionalBrandingScore: number;
  campaignReadinessScore: number;
}

function dateLabel(d: Date): string {
  return d.toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric", timeZone: "Asia/Kolkata" });
}

function openFlags(flags: any[]): any[] {
  return (flags || []).filter((f) => f?.status === "Open");
}

function profileCompletenessActions(input: NextStepsInput): string[] {
  const messages = openFlags(input.flags)
    .map((f) => String(f?.message || "").trim())
    .filter(Boolean);
  const unique = Array.from(new Set(messages)).slice(0, MAX_ACTIONS);
  return unique.length ? unique : ["Fill in the missing details on your profile: photo, bio, location and payout details."];
}

/** Mirrors computeProfessionalBranding: each missing item is one action. */
function professionalBrandingActions(input: NextStepsInput): string[] {
  const { profile, userType } = input;
  const actions: string[] = [];
  const hasPhotoIssue = openFlags(input.flags).some((f) => PROFILE_PHOTO_ISSUE_CODES.has(String(f?.flagCode)));
  const hasAnyPhoto =
    (Array.isArray(profile?.profileImages) && profile.profileImages.length > 0) ||
    !!profile?.profileImage ||
    (Array.isArray(profile?.brandLogo) && profile.brandLogo.length > 0);
  if (!hasAnyPhoto) actions.push("Add a clear profile photo of yourself.");
  else if (hasPhotoIssue) actions.push("Replace your profile photo: it has an open issue on your profile.");

  const bio = String(profile?.description || profile?.expertiseArea || profile?.professionalStatus || "").trim();
  if (bio.length < 30) actions.push("Write a bio of at least 80 characters: what you create and for whom.");
  else if (bio.length < 80) actions.push(`Make your bio a little longer: 80 characters or more (yours is ${bio.length}).`);

  const hasCategories =
    (Array.isArray(profile?.categories) && profile.categories.length > 0) ||
    !!profile?.influencerCategory ||
    (Array.isArray(profile?.skills) && profile.skills.length > 0);
  if (!hasCategories) actions.push("Choose your content categories.");

  const pricing: any[] = userType === "Photographer" ? profile?.pricing || [] : profile?.socialMedia?.[0]?.contentTypes || [];
  if (!pricing.some((p) => p?.enabled && Number(p?.price) > 0)) {
    actions.push(
      userType === "Photographer"
        ? "Add a price for at least one service."
        : "Add a rate for at least one content type on your first social platform.",
    );
  }
  if (userType === "Photographer") {
    const hasPortfolio = Array.isArray(profile?.portfolio) ? profile.portfolio.length > 0 : !!profile?.portfolio;
    if (!hasPortfolio) actions.push("Add at least one portfolio item.");
  }
  return actions.slice(0, MAX_ACTIONS);
}

function campaignReadinessActions(input: NextStepsInput): string[] {
  const { profile, eligibility } = input;
  const actions: string[] = [...(eligibility?.blockers || [])];
  const hasPayout =
    !!profile?.payout?.upiId || (!!profile?.payout?.mobile && !!profile?.payout?.accountHolderName);
  if (!eligibility?.eligible && !hasPayout) actions.push("Add your UPI ID for payouts.");
  if (eligibility?.eligible && openFlags(input.flags).some((f) => f?.severity === "High")) {
    actions.push("Fix the open issues shown on your profile.");
  }
  return Array.from(new Set(actions)).slice(0, MAX_ACTIONS);
}

function contentQualityActions(platforms: CollectedPlatformData[]): string[] {
  const actions: string[] = [];
  for (const p of platforms) {
    if (p.method === "SELF_REPORTED") {
      if (p.platform === "Instagram" || p.platform === "Facebook") {
        actions.push(`Connect ${p.platform} so we can measure your real engagement. Typed-in figures score 50 at most.`);
      }
      continue;
    }
    const byFollowers = followerEngagement(p);
    if (byFollowers) {
      if (byFollowers.score >= 80) continue;
      const target = engagementTargetPercent(p.platform);
      actions.push(`${p.platform}: ${byFollowers.note}${target ? ` Reaching ${target}% scores 80.` : ""}`);
      continue;
    }
    if (!p.recentPosts.length) {
      actions.push(`${p.platform}: no recent posts to measure. Post regularly so engagement can be rated.`);
      continue;
    }
    actions.push(`${p.platform}: likes and comments are a small share of your views. Ask viewers to like and comment, and reply to comments.`);
  }
  return actions.slice(0, MAX_ACTIONS);
}

/** Mirrors postingConsistencyForPlatform: says which limit the creator is hitting. */
function postingConsistencyActions(platforms: CollectedPlatformData[]): string[] {
  const actions: string[] = [];
  for (const p of platforms) {
    if (p.method === "SELF_REPORTED") {
      if (p.platform === "Instagram" || p.platform === "Facebook") {
        actions.push(`Connect ${p.platform} so we can measure how regularly you post.`);
      }
      continue;
    }
    const posts = [...p.recentPosts].sort((a, b) => b.publishedAt.getTime() - a.publishedAt.getTime());
    if (!posts.length) {
      actions.push(`${p.platform}: no recent posts found. Post at least once a week.`);
      continue;
    }
    const days = Math.floor((Date.now() - posts[0].publishedAt.getTime()) / DAY_MS);
    if (days > 60) {
      actions.push(`${p.platform}: your last post was ${days} days ago (${dateLabel(posts[0].publishedAt)}). Post at least once a week.`);
      continue;
    }
    if (posts.length >= 3) {
      const gaps: number[] = [];
      for (let i = 0; i < posts.length - 1; i++) {
        gaps.push((posts[i].publishedAt.getTime() - posts[i + 1].publishedAt.getTime()) / DAY_MS);
      }
      const mean = gaps.reduce((a, b) => a + b, 0) / gaps.length;
      const spread = Math.sqrt(gaps.reduce((a, b) => a + (b - mean) ** 2, 0) / gaps.length);
      if (spread > 7) actions.push(`${p.platform}: the gaps between your posts vary a lot. Post on a steady schedule, for example every week.`);
    }
  }
  return actions.slice(0, MAX_ACTIONS);
}

/**
 * One entry per part that isn't at 100, with what to do about it. Parts with
 * nothing specific to suggest are left out rather than given a vague line.
 */
export function buildNextSteps(input: NextStepsInput, scores: PartScores): NextStep[] {
  const steps: NextStep[] = [];
  const add = (part: ScorePart, score: number, actions: () => string[]) => {
    if (score >= 100) return;
    const list = actions().filter(Boolean);
    if (list.length) steps.push({ part, actions: list });
  };
  add("profileCompleteness", scores.profileCompletenessScore, () => profileCompletenessActions(input));
  add("professionalBranding", scores.professionalBrandingScore, () => professionalBrandingActions(input));
  add("campaignReadiness", scores.campaignReadinessScore, () => campaignReadinessActions(input));
  add("contentQuality", scores.contentQualityScore, () => contentQualityActions(input.collectedPlatforms));
  add("postingConsistency", scores.postingConsistencyScore, () => postingConsistencyActions(input.collectedPlatforms));
  return steps;
}
