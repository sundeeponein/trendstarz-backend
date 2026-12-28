import {
  handleIdentity,
  tierIdentity,
} from "../social-account-verification/social-account-verification.service";
import { derivePlatformKey } from "../utils/social-account.util";
import { tierForFollowers } from "../utils/tier-ranges.util";

/**
 * Automatic verification from a Meta login (pure, 2026-12-28).
 *
 *  - Ownership: the creator logged in to the account through Facebook, which only
 *    lets the account's owner connect it — so the matching profile entry is verified.
 *  - Tier: verified only when the declared tier matches the verified follower count,
 *    clear of tier boundaries (±5%, as YouTube). A different tier is NEVER changed
 *    here: it stays pending for admin, with the suggested tier shown.
 *  - Admin decisions (verified or rejected) are never overridden.
 *  - Disconnecting withdraws these automatic decisions (back to pending).
 */
export const META_AUTO = {
  decidedByName: "Auto (Meta login)",
  margin: 0.05,
} as const;

export type MetaPlatform = "instagram" | "facebook";

export interface MetaConnectionLike {
  platform: MetaPlatform;
  handle?: string | null;
  facebookPageId?: string | null;
}

/** "Dear Chef" and "DearChef" compare equal; null when too short to trust. */
export function nameKey(raw: unknown): string | null {
  const key = String(raw ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "");
  return key.length >= 2 ? key : null;
}

/** Whether a profile entry names the connected account (same rules as connect). */
export function entryMatchesConnection(
  entry: Record<string, any>,
  conn: MetaConnectionLike,
): boolean {
  if (derivePlatformKey(entry?.platform) !== conn.platform) return false;
  const declared = String(entry?.handle ?? "").trim();
  if (!declared) return false;
  if (handleIdentity(declared) === handleIdentity(conn.handle)) return true;
  if (conn.platform === "facebook") {
    if (conn.facebookPageId && declared.includes(conn.facebookPageId)) return true;
    const a = nameKey(declared);
    if (a && a === nameKey(conn.handle)) return true;
  }
  return false;
}

/**
 * The profile entry for a connection. Right after connect (the connect step already
 * checked the profile names this account) a single entry for the platform is enough;
 * otherwise the handle must match.
 */
export function entryForConnection(
  socialMedia: any[],
  conn: MetaConnectionLike,
  justConnected: boolean,
): Record<string, any> | null {
  const list = (Array.isArray(socialMedia) ? socialMedia : []).filter(
    (e) => derivePlatformKey(e?.platform) === conn.platform,
  );
  const matched = list.filter((e) => entryMatchesConnection(e, conn));
  if (matched.length === 1) return matched[0];
  if (!matched.length && justConnected && list.length === 1) return list[0];
  return null;
}

/** The tier these followers clearly fall in, or null near a boundary / no count. */
export function clearTierFor(followers: unknown) {
  const n = Number(followers);
  if (!Number.isFinite(n) || n <= 0) return null;
  const observed = tierForFollowers(n);
  const low = tierForFollowers(Math.floor(n * (1 - META_AUTO.margin)));
  const high = tierForFollowers(Math.ceil(n * (1 + META_AUTO.margin)));
  if (!observed || low?.key !== observed.key || high?.key !== observed.key) return null;
  return observed;
}

export type MetaTierOutcome =
  | { action: "verify"; tier: string }
  | {
      action: "skip";
      reason:
        | "no_count"
        | "near_boundary"
        | "mismatch"
        | "already_verified"
        | "admin_rejected";
      suggestedTier?: string;
    };

export function metaTierDecision(
  entry: Record<string, any>,
  currentTierStatus: string | undefined,
  followers: unknown,
): MetaTierOutcome {
  const n = Number(followers);
  if (!Number.isFinite(n) || n <= 0) return { action: "skip", reason: "no_count" };
  const tier = clearTierFor(n);
  if (!tier) return { action: "skip", reason: "near_boundary" };
  if (tierIdentity(entry?.tier) !== tier.key) {
    return { action: "skip", reason: "mismatch", suggestedTier: tier.label };
  }
  const current = currentTierStatus;
  if (current === "verified") return { action: "skip", reason: "already_verified" };
  if (current === "rejected") return { action: "skip", reason: "admin_rejected" };
  return { action: "verify", tier: tier.label };
}
