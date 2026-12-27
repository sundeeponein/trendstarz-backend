import { CollectedPlatformData, CollectedPost } from "./collectors/collector.interface";

/** [lowest engagement rate, score], best first. Starting limits (2026-12-18) — review once ~50 creators have connected. */
const BANDS = {
  Instagram: [[0.06, 100], [0.03, 80], [0.015, 60], [0.005, 40]],
  // Pages usually get less engagement per follower: half of Instagram's limits.
  Facebook: [[0.03, 100], [0.015, 80], [0.0075, 60], [0.0025, 40]],
} as const;

const LOWEST_SCORE = 20;
/** Posts this new are still collecting likes. */
const SETTLING_MS = 2 * 24 * 60 * 60 * 1000;
/** Below this many followers a few likes look like a huge rate, so the score is capped. */
const SMALL_AUDIENCE = 100;
const SMALL_AUDIENCE_CAP = 60;
const LIKES_HIDDEN_SCORE = 50;
const NO_FOLLOWERS_SCORE = 30;

export interface FollowerEngagement {
  score: number;
  /** Shown to the creator, so the score is never unexplained. */
  note: string;
}

/**
 * Engagement of a connected Instagram account or Facebook Page: likes + comments
 * of the middle recent post, compared with followers (Meta gives us no views).
 * null for anything else — YouTube is rated on views, typed-in numbers have a flat score.
 */
export function followerEngagement(platform: CollectedPlatformData): FollowerEngagement | null {
  if (platform.method !== "API") return null;
  if (platform.platform !== "Instagram" && platform.platform !== "Facebook") return null;

  if (!platform.recentPosts.length) {
    return { score: 0, note: "No recent posts to measure engagement from." };
  }
  // Likes are left out (undefined) when the creator hides them: not the same as 0 likes.
  const withLikes = platform.recentPosts.filter((p) => p.likes != null);
  if (!withLikes.length) {
    return {
      score: LIKES_HIDDEN_SCORE,
      note: "Like counts are hidden on your recent posts, so engagement gets a neutral score of 50.",
    };
  }
  const followers = Number(platform.followersOrSubscribers) || 0;
  if (followers <= 0) {
    return { score: NO_FOLLOWERS_SCORE, note: "We could not read a follower count, so engagement could not be measured." };
  }

  const measuredAt = new Date(platform.collectedAt).getTime();
  const settled = withLikes.filter((p) => measuredAt - new Date(p.publishedAt).getTime() >= SETTLING_MS);
  const rate = median((settled.length ? settled : withLikes).map(interactions)) / followers;

  const band = BANDS[platform.platform].find(([from]) => rate >= from);
  const score = band ? band[1] : LOWEST_SCORE;
  const note = `Your typical post gets likes and comments equal to ${Number((rate * 100).toFixed(2))}% of your followers.`;
  if (followers < SMALL_AUDIENCE && score > SMALL_AUDIENCE_CAP) {
    return {
      score: SMALL_AUDIENCE_CAP,
      note: `${note} Engagement is capped at ${SMALL_AUDIENCE_CAP} until you have ${SMALL_AUDIENCE} followers.`,
    };
  }
  return { score, note };
}

function interactions(post: CollectedPost): number {
  return (post.likes || 0) + (post.comments || 0);
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/** The engagement rate (as a percent) that scores 80 on this platform; null where engagement is rated on views. */
export function engagementTargetPercent(platform: string): number | null {
  const bands = (BANDS as Record<string, ReadonlyArray<readonly [number, number]>>)[platform];
  const band = bands?.find(([, score]) => score === 80);
  return band ? Number((band[0] * 100).toFixed(2)) : null;
}
