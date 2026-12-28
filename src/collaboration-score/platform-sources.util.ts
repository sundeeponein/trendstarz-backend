/**
 * Where each platform's figures in a TrendScore came from, for creators and
 * brands alike. Read from the stored audit at answer time, so old audits get
 * labels too (without a follower number).
 *
 *  - "connected": Instagram/Facebook read through the creator's own Meta login,
 *    which also proves the account is theirs.
 *  - "public":    YouTube read from the public channel the creator linked
 *    (real figures, but a link alone does not prove ownership).
 *  - "self_reported": figures the creator typed in.
 *
 * A follower number is given only for figures we read ourselves, and for
 * YouTube only while under 30 days old (YouTube API policy III.E.4.d; the
 * nightly job also clears them). Disconnected Meta entries (handle cleared by
 * meta-data-purge) and platforms with nothing to show are left out.
 *
 * With liveMeta (the creator's current Instagram/Facebook connections), Meta
 * labels follow the connection instead of the stored score: they appear as
 * soon as someone connects and go when they disconnect.
 *
 * ownershipVerified: Meta login proves ownership by itself; for the others it
 * comes from an admin ownership check (social-account-verification).
 */
export type PlatformSourceKind = "connected" | "public" | "self_reported";

export interface PlatformSource {
  platform: string;
  source: PlatformSourceKind;
  followers: number | null;
  checkedAt: Date | null;
  /** An admin confirmed this account belongs to the creator (handle unchanged since). */
  ownershipVerified: boolean;
}

const META_PLATFORMS = new Set(["Instagram", "Facebook"]);

/** A live Instagram/Facebook connection: its label follows the connection, not the score. */
export interface LiveMetaConnection {
  platform: "Instagram" | "Facebook";
  followers: number | null;
  checkedAt: Date | null;
}
const YOUTUBE_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * The YouTube channel on the profile now, and the latest nightly check of it. When the
 * score read a different channel (the creator changed it since), its count is not shown:
 * the nightly check is used if it read the current channel, otherwise no count.
 */
export interface CurrentYoutube {
  profileHandle: string | null;
  observation?: { handle: string; followers: number | null; capturedAt: Date | null } | null;
}

/** "@RebuildWithSundeep", "youtube.com/@rebuildwithsundeep" → "rebuildwithsundeep". */
export function youtubeHandleKey(raw: unknown): string {
  const text = String(raw ?? "").trim().toLowerCase().replace(/[?#].*$/, "").replace(/\/+$/, "");
  const last = text.split("/").pop() || "";
  return last.replace(/^@+/, "");
}

export function platformSources(
  audit: any,
  now: Date = new Date(),
  ownershipVerified: Set<string> = new Set(),
  liveMeta?: LiveMetaConnection[],
  youtube?: CurrentYoutube,
): PlatformSource[] {
  const out: PlatformSource[] = [];
  const useLive = Array.isArray(liveMeta);
  const liveSet = new Set((liveMeta || []).map((c) => c.platform as string));
  for (const p of audit?.platformsCollected || []) {
    const platform = String(p?.platform || "");
    if (!platform) continue;
    const checkedAt = p?.collectedAt ? new Date(p.collectedAt) : null;
    const rawFollowers = Number(p?.followers);
    const followers = Number.isFinite(rawFollowers) && p?.followers != null && rawFollowers >= 0 ? rawFollowers : null;
    if (p?.method === "API") {
      if (META_PLATFORMS.has(platform)) {
        if (useLive) continue; // the live connection decides (added below); none means disconnected
        if (!p?.handle) continue; // disconnected: its data was deleted
        out.push({ platform, source: "connected", followers, checkedAt, ownershipVerified: true });
      } else {
        let count = followers;
        let at = checkedAt;
        if (platform === "YouTube" && youtube) {
          const current = youtubeHandleKey(youtube.profileHandle);
          if (!current) continue; // the channel was removed from the profile
          if (youtubeHandleKey(p?.handle) !== current) {
            const obs = youtube.observation;
            const obsMatches = !!obs && youtubeHandleKey(obs.handle) === current && obs.followers != null && !!obs.capturedAt;
            count = obsMatches ? obs!.followers : null;
            at = obsMatches ? new Date(obs!.capturedAt as Date) : null;
          }
        }
        const fresh = !!at && now.getTime() - at.getTime() <= YOUTUBE_MAX_AGE_MS;
        out.push({ platform, source: "public", followers: fresh ? count : null, checkedAt: at, ownershipVerified: ownershipVerified.has(platform) });
      }
    } else if (liveSet.has(platform)) {
      continue; // typed-in figures give way to the live connection (added below)
    } else if (Number(p?.confidence) > 0) {
      out.push({ platform, source: "self_reported", followers: null, checkedAt, ownershipVerified: ownershipVerified.has(platform) });
    }
  }
  for (const c of liveMeta || []) {
    out.push({ platform: c.platform, source: "connected", followers: c.followers, checkedAt: c.checkedAt, ownershipVerified: true });
  }
  return out;
}
