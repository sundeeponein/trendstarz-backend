import { RawInsights } from "../meta-oauth/meta-oauth.service";

const DAY_MS = 86400000;
/** Posts younger than this are still collecting reach (same rule as engagement). */
const SETTLE_MS = 2 * DAY_MS;
export const FOLLOWER_HISTORY_MAX = 6;

export interface InsightSummary {
  avgReachPerPost: number | null;
  postsMeasured: number;
  reach30d: number | null;
  views30d: number | null;
  bestPost: { kind: string; postedAt: Date | null; reach: number; permalink: string | null } | null;
}

/** Averages reach over settled posts (all posts if none settled); best = most reached. */
export function summarizeInsights(raw: RawInsights, now: Date = new Date()): InsightSummary {
  const posts = raw.posts.filter((p) => Number.isFinite(p.reach) && p.reach >= 0);
  const settled = posts.filter((p) => !p.postedAt || now.getTime() - p.postedAt.getTime() >= SETTLE_MS);
  const measured = settled.length ? settled : posts;
  const avg = measured.length ? Math.round(measured.reduce((s, p) => s + p.reach, 0) / measured.length) : null;
  const best = posts.reduce<(typeof posts)[number] | null>((b, p) => (!b || p.reach > b.reach ? p : b), null);
  return {
    avgReachPerPost: avg,
    postsMeasured: measured.length,
    reach30d: raw.reach30d,
    views30d: raw.views30d,
    bestPost: best ? { kind: best.kind, postedAt: best.postedAt, reach: best.reach, permalink: best.permalink } : null,
  };
}

/** Adds this week's follower count, one point per 6 days at most, keeping the newest few. */
export function nextFollowerHistory(
  history: Array<{ at: Date; followers: number }>,
  followers: number | null,
  now: Date = new Date(),
): Array<{ at: Date; followers: number }> {
  const list = [...(history || [])].sort((a, b) => new Date(a.at).getTime() - new Date(b.at).getTime());
  if (followers == null || !Number.isFinite(followers)) return list;
  const last = list[list.length - 1];
  if (last && now.getTime() - new Date(last.at).getTime() < 6 * DAY_MS) {
    list[list.length - 1] = { at: now, followers }; // same week: update, don't add
  } else {
    list.push({ at: now, followers });
  }
  return list.slice(-FOLLOWER_HISTORY_MAX);
}

/** Change against the oldest point within ~35 days: { change, since } or null until we have two points. */
export function followerChange(
  history: Array<{ at: Date; followers: number }>,
  now: Date = new Date(),
): { change: number; since: Date } | null {
  const list = [...(history || [])].sort((a, b) => new Date(a.at).getTime() - new Date(b.at).getTime());
  if (list.length < 2) return null;
  const latest = list[list.length - 1];
  const base = list.find((p) => now.getTime() - new Date(p.at).getTime() <= 35 * DAY_MS && p !== latest);
  if (!base) return null;
  return { change: latest.followers - base.followers, since: new Date(base.at) };
}

/** YouTube data is public API data: nothing older than this is kept (policy III.E.4.d). */
export const YOUTUBE_KEEP_MS = 30 * DAY_MS;

export interface YoutubeVideo {
  title: string;
  publishedAt: Date;
  views?: number;
  url?: string;
}

/** Average views per settled video, uploads in the last 30 days, best recent video. */
export function summarizeYoutube(videos: YoutubeVideo[], now: Date = new Date()) {
  const withViews = (videos || []).filter((v) => Number.isFinite(Number(v.views)));
  const settled = withViews.filter((v) => now.getTime() - new Date(v.publishedAt).getTime() >= SETTLE_MS);
  const measured = settled.length ? settled : withViews;
  const avg = measured.length ? Math.round(measured.reduce((s, v) => s + Number(v.views), 0) / measured.length) : null;
  const best = withViews.reduce<YoutubeVideo | null>((b, v) => (!b || Number(v.views) > Number(b.views) ? v : b), null);
  return {
    avgReachPerPost: avg,
    postsMeasured: measured.length,
    recentUploads: (videos || []).filter((v) => now.getTime() - new Date(v.publishedAt).getTime() <= YOUTUBE_KEEP_MS).length,
    reach30d: null,
    views30d: null,
    bestPost: best
      ? { kind: "VIDEO", postedAt: new Date(best.publishedAt), reach: Number(best.views), permalink: best.url || null, title: best.title || "" }
      : null,
  };
}
