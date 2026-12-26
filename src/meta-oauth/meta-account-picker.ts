import { BadRequestException } from "@nestjs/common";
import {
  normalizeFacebookPageRef,
  normalizeInstagramHandle,
} from "../social-account-observation/platform-observers";
import type { MetaOAuthService } from "./meta-oauth.service";

/** Shown to the creator by the dashboard (frontend meta-connect-messages.ts has the texts). */
export type MetaConnectErrorCode =
  | "cancelled"
  | "expired"
  | "no_page"
  | "no_instagram"
  | "account_mismatch"
  | "choose_account"
  | "failed";

export class MetaConnectError extends BadRequestException {
  constructor(
    readonly code: MetaConnectErrorCode,
    message: string,
  ) {
    super(message);
  }
}

export interface PickedMetaAccount {
  facebookPageId: string | null;
  instagramBusinessAccountId: string | null;
  handle: string | null;
  followersCount: number | null;
  /** The person's id for our app, which Meta names when they remove us or ask for deletion. */
  metaUserId: string;
}

/**
 * Which account to connect: always the one on their TrendStarz profile. A
 * Facebook login can hold several Pages (and their linked Instagram accounts). Only when the profile names none is a single available account accepted
 * as is. Anything else is refused with a reason instead of saving a wrong or
 * empty connection.
 */
export async function pickMetaAccount(
  meta: Pick<MetaOAuthService, "fetchFacebookPages" | "fetchInstagramAccounts" | "fetchMetaUserId">,
  platform: "instagram" | "facebook",
  accessToken: string,
  declaredHandles: unknown[],
): Promise<PickedMetaAccount> {
  const normalize = platform === "instagram" ? normalizeInstagramHandle : normalizeFacebookPageRef;
  const declared = declaredHandles.map((h) => normalize(h)).filter((h): h is string => !!h);
  const mismatch = () =>
    new MetaConnectError("account_mismatch", "The connected account is not the one on the profile.");

  if (platform === "instagram") {
    // Instagram comes through Facebook login: the professional accounts linked to the
    // Pages the person shared. The same choosing rules as Pages below.
    const accounts = (await meta.fetchInstagramAccounts(accessToken)).filter((a) => a.id && a.username);
    if (!accounts.length) {
      throw new MetaConnectError("no_instagram", "No Instagram professional account is linked to a shared Facebook Page.");
    }
    const ig = accounts.find((a) => declared.includes(String(a.username).toLowerCase()));
    if (!ig && declared.length) throw mismatch();
    if (!ig && accounts.length > 1) {
      throw new MetaConnectError("choose_account", "Several accounts found and the profile names none.");
    }
    const picked = ig || accounts[0];
    return {
      facebookPageId: null,
      instagramBusinessAccountId: picked.id,
      handle: picked.username,
      followersCount: picked.followersCount,
      metaUserId: await meta.fetchMetaUserId(accessToken),
    };
  }

  const pages = await meta.fetchFacebookPages(accessToken);
  if (!pages.length) throw new MetaConnectError("no_page", "No Facebook Page was shared.");
  const match = pages.find(
    (p) => declared.includes(p.id) || (!!p.username && declared.includes(p.username.toLowerCase())),
  );
  if (!match && declared.length) throw mismatch();
  if (!match && pages.length > 1) {
    throw new MetaConnectError("choose_account", "Several accounts found and the profile names none.");
  }
  const page = match || pages[0];
  return {
    facebookPageId: page.id,
    instagramBusinessAccountId: null,
    handle: page.name || page.username,
    followersCount: page.followersCount,
    metaUserId: await meta.fetchMetaUserId(accessToken),
  };
}
