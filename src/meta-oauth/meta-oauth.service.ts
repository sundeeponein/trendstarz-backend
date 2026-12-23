import { Injectable, Logger } from "@nestjs/common";
import axios from "axios";
import { createHmac } from "crypto";
import { META_GRAPH_VERSION } from "../utils/meta-graph.util";
import { openSocialToken, socialTokenKeyReady } from "../utils/social-token-crypto.util";

const GRAPH_API_BASE = `https://graph.facebook.com/${META_GRAPH_VERSION}`;
const INSTAGRAM_API_BASE = `https://graph.instagram.com/${META_GRAPH_VERSION}`;
const OAUTH_DIALOG_BASE = `https://www.facebook.com/${META_GRAPH_VERSION}/dialog/oauth`;

/** Instagram connects with Instagram's own login (no Facebook Page); Facebook with Facebook Login. */
export type MetaPlatform = "instagram" | "facebook";

export interface MetaTokenResult {
  accessToken: string;
  expiresInSeconds: number | null;
}

/** A Graph API failure reduced to its codes — deliberately carries no token, URL or Meta message. */
export class MetaGraphError extends Error {
  constructor(
    readonly graphCode: number | null,
    readonly httpStatus: number | null,
  ) {
    super(
      `Meta Graph API error (code ${graphCode ?? "?"}, HTTP ${httpStatus ?? "?"})`,
    );
    this.name = "MetaGraphError";
  }
}

/** The Instagram professional account a token belongs to. */
export interface InstagramAccountRef {
  /** Professional account id; "" when Instagram returns none (a personal account). */
  id: string;
  /** The person's id for our app — the one Meta names in deauthorize/data-deletion calls. */
  appScopedId: string;
  username: string | null;
  followersCount: number | null;
}

/** A Facebook Page as listed for observation — identity fields + follower count only. */
export interface MetaPageRef {
  id: string;
  name: string;
  username: string | null;
  link: string | null;
  followersCount: number | null;
}

function toMetaGraphError(err: unknown): MetaGraphError {
  const e = err as {
    response?: { status?: unknown; data?: { error?: { code?: unknown } } };
  };
  const code = Number(e?.response?.data?.error?.code);
  const status = Number(e?.response?.status);
  return new MetaGraphError(
    Number.isFinite(code) ? code : null,
    Number.isFinite(status) ? status : null,
  );
}

/**
 * Shared Meta Graph API OAuth client — used by
 * InstagramCollectorService/FacebookCollectorService, and reusable later by
 * the WhatsApp Business Embedded Signup callback (whatsapp.controller.ts),
 * which references the same META_APP_ID/META_APP_SECRET but never finished
 * its own token exchange. Mirrors razorpay.service.ts's lazy-credential-
 * check convention — throws a clear error if env vars are missing rather
 * than failing deep inside a Graph API call.
 *
 * Every method taking an access token accepts the stored (encrypted) value as
 * is and opens it here, so callers never handle a readable token.
 */
@Injectable()
export class MetaOAuthService {
  private readonly logger = new Logger(MetaOAuthService.name);

  private getCredentials(platform: MetaPlatform): { appId: string; appSecret: string; redirectUri: string } {
    const prefix = platform === "instagram" ? "INSTAGRAM" : "META";
    const appId = process.env[`${prefix}_APP_ID`];
    const appSecret = process.env[`${prefix}_APP_SECRET`];
    const redirectUri = process.env.META_OAUTH_REDIRECT_URI;
    if (!appId || !appSecret || !redirectUri) {
      throw new Error(
        `Missing ${prefix}_APP_ID, ${prefix}_APP_SECRET, or META_OAUTH_REDIRECT_URI in environment variables. Please check your .env file.`,
      );
    }
    return { appId, appSecret, redirectUri };
  }

  /**
   * The token plus `appsecret_proof` (HMAC-SHA256 of the token, keyed with the
   * app secret), so Meta's "Require app secret" setting can be on: a stolen
   * token is useless without our secret. No proof when the secret is unset.
   */
  private tokenParams(platform: MetaPlatform, storedToken: string): { access_token: string; appsecret_proof?: string } {
    const token = openSocialToken(storedToken);
    const secret = process.env[platform === "instagram" ? "INSTAGRAM_APP_SECRET" : "META_APP_SECRET"];
    return secret ? { access_token: token, appsecret_proof: appSecretProof(token, secret) } : { access_token: token };
  }

  isConfigured(platform: MetaPlatform): boolean {
    const prefix = platform === "instagram" ? "INSTAGRAM" : "META";
    return !!(
      process.env[`${prefix}_APP_ID`] &&
      process.env[`${prefix}_APP_SECRET`] &&
      process.env.META_OAUTH_REDIRECT_URI &&
      // Tokens are never stored readable: no key, no connecting.
      socialTokenKeyReady()
    );
  }

  getAuthorizationUrl(platform: MetaPlatform, state: string, scopes: string[]): string {
    const { appId, redirectUri } = this.getCredentials(platform);
    const params = new URLSearchParams({
      client_id: appId,
      redirect_uri: redirectUri,
      state,
      scope: scopes.join(","),
      response_type: "code",
    });
    const base = platform === "instagram" ? "https://www.instagram.com/oauth/authorize" : OAUTH_DIALOG_BASE;
    return `${base}?${params.toString()}`;
  }

  /** Throws a MetaGraphError (codes only) so callers can tell a dead token from Meta being down. */
  private async requestToken(call: () => Promise<{ data: any }>): Promise<MetaTokenResult> {
    try {
      const body = (await call()).data;
      // Instagram documents its first token as {data: [{…}]}; the other calls answer flat.
      const token = Array.isArray(body?.data) ? body.data[0] : body;
      if (!token?.access_token) throw new Error("no token in the answer");
      return { accessToken: String(token.access_token), expiresInSeconds: token.expires_in ?? null };
    } catch (err) {
      throw toMetaGraphError(err);
    }
  }

  async exchangeCodeForToken(platform: MetaPlatform, code: string): Promise<MetaTokenResult> {
    const { appId, appSecret, redirectUri } = this.getCredentials(platform);
    const params = { client_id: appId, client_secret: appSecret, redirect_uri: redirectUri, code };
    if (platform === "facebook") {
      return this.requestToken(() => axios.get(`${GRAPH_API_BASE}/oauth/access_token`, { params }));
    }
    return this.requestToken(() =>
      axios.post(
        "https://api.instagram.com/oauth/access_token",
        // Instagram appends "#_" to the code; it is not part of it.
        new URLSearchParams({ ...params, code: code.replace(/#_$/, ""), grant_type: "authorization_code" }),
      ),
    );
  }

  async exchangeForLongLivedToken(platform: MetaPlatform, shortLivedToken: string): Promise<MetaTokenResult> {
    const { appId, appSecret } = this.getCredentials(platform);
    const token = openSocialToken(shortLivedToken);
    if (platform === "instagram") {
      const params = { grant_type: "ig_exchange_token", client_secret: appSecret, access_token: token };
      return this.requestToken(() => axios.get("https://graph.instagram.com/access_token", { params }));
    }
    const params = {
      grant_type: "fb_exchange_token",
      client_id: appId,
      client_secret: appSecret,
      fb_exchange_token: token,
    };
    return this.requestToken(() => axios.get(`${GRAPH_API_BASE}/oauth/access_token`, { params }));
  }

  /** Another 60 days. Facebook repeats the long-lived exchange; Instagram has its own call. */
  async refreshLongLivedToken(platform: MetaPlatform, currentToken: string): Promise<MetaTokenResult> {
    if (platform === "facebook") return this.exchangeForLongLivedToken(platform, currentToken);
    const params = { grant_type: "ig_refresh_token", ...this.tokenParams("instagram", currentToken) };
    return this.requestToken(() => axios.get("https://graph.instagram.com/refresh_access_token", { params }));
  }

  /**
   * The person's Facebook id for our app ("app-scoped"). Saved with the connection:
   * Meta names this id when it tells us someone removed the app or asked for
   * their data to be deleted.
   */
  async fetchMetaUserId(accessToken: string): Promise<string> {
    try {
      const resp = await axios.get(`${GRAPH_API_BASE}/me`, {
        params: { ...this.tokenParams("facebook", accessToken), fields: "id" },
      });
      if (!resp.data?.id) throw new Error("no id in the answer");
      return String(resp.data.id);
    } catch (err) {
      throw toMetaGraphError(err);
    }
  }

  async getFacebookPageStats(
    pageId: string,
    accessToken: string,
  ): Promise<{ followersCount: number; posts: Array<{ likes: number; comments: number; createdAt: Date }> } | null> {
    try {
      const [pageResp, postsResp] = await Promise.all([
        axios.get(`${GRAPH_API_BASE}/${pageId}`, {
          params: { ...this.tokenParams("facebook", accessToken), fields: "followers_count" },
        }),
        axios.get(`${GRAPH_API_BASE}/${pageId}/posts`, {
          params: {
            ...this.tokenParams("facebook", accessToken),
            fields: "likes.summary(true),comments.summary(true),created_time",
            limit: 20,
          },
        }),
      ]);
      const posts: any[] = postsResp.data?.data || [];
      return {
        followersCount: Number(pageResp.data?.followers_count || 0),
        posts: posts.map((p) => ({
          likes: Number(p.likes?.summary?.total_count || 0),
          comments: Number(p.comments?.summary?.total_count || 0),
          createdAt: new Date(p.created_time || Date.now()),
        })),
      };
    } catch (err: any) {
      this.logger.warn(`Failed to fetch Facebook page stats for ${pageId}: ${err?.message || err}`);
      return null;
    }
  }

  async getInstagramBusinessAccountStats(
    igAccountId: string,
    accessToken: string,
  ): Promise<{
    username: string | null;
    followersCount: number;
    /** likes is undefined when the creator hides like counts. */
    posts: Array<{ likes?: number; comments: number; createdAt: Date }>;
  } | null> {
    try {
      const [account, mediaResp] = await Promise.all([
        this.fetchInstagramAccount(accessToken),
        axios.get(`${INSTAGRAM_API_BASE}/${igAccountId}/media`, {
          params: { ...this.tokenParams("instagram", accessToken), fields: "like_count,comments_count,timestamp", limit: 20 },
        }),
      ]);
      const media: any[] = mediaResp.data?.data || [];
      return {
        username: account.username,
        followersCount: account.followersCount ?? 0,
        posts: media.map((m) => ({
          likes: m.like_count == null ? undefined : Number(m.like_count),
          comments: Number(m.comments_count || 0),
          createdAt: new Date(m.timestamp || Date.now()),
        })),
      };
    } catch (err: any) {
      this.logger.warn(`Failed to fetch Instagram account stats for ${igAccountId}: ${toMetaGraphError(err).message}`);
      return null;
    }
  }

  /**
   * The Instagram account this token belongs to (one token = one account).
   * Unlike getInstagramBusinessAccountStats this THROWS a MetaGraphError
   * (codes only — never the token or Meta's message) so callers can tell an
   * expired authorization from an API failure.
   */
  async fetchInstagramAccount(accessToken: string): Promise<InstagramAccountRef> {
    try {
      const resp = await axios.get(`${INSTAGRAM_API_BASE}/me`, {
        params: {
          ...this.tokenParams("instagram", accessToken),
          fields: "id,user_id,username,followers_count",
        },
      });
      const me = Array.isArray(resp.data?.data) ? resp.data.data[0] : resp.data;
      const followers = Number(me?.followers_count ?? NaN);
      return {
        id: String(me?.user_id || ""),
        appScopedId: String(me?.id || ""),
        username: me?.username ? String(me.username) : null,
        followersCount: Number.isFinite(followers) ? followers : null,
      };
    } catch (err) {
      throw toMetaGraphError(err);
    }
  }

  /**
   * Stage 3A-2 (observation): every Facebook Page the token can see, with the
   * Page's unique username, so a caller can pick the intended Page explicitly
   * instead of pages[0]. Throws a MetaGraphError like fetchInstagramAccount.
   */
  async fetchFacebookPages(accessToken: string): Promise<MetaPageRef[]> {
    try {
      const resp = await axios.get(`${GRAPH_API_BASE}/me/accounts`, {
        params: {
          ...this.tokenParams("facebook", accessToken),
          fields: "id,name,username,link,followers_count",
          limit: 100,
        },
      });
      const pages: any[] = resp.data?.data || [];
      return pages.map((p) => {
        const followers = Number(p?.followers_count);
        return {
          id: String(p?.id || ""),
          name: String(p?.name || ""),
          username: p?.username ? String(p.username) : null,
          link: p?.link ? String(p.link) : null,
          followersCount: Number.isFinite(followers) ? followers : null,
        };
      });
    } catch (err) {
      throw toMetaGraphError(err);
    }
  }

  /**
   * Weekly insights for a connected Instagram account (creator-only display,
   * never scored). Per recent post: reach and views; account: reach and views
   * over the last 30 days. Posts Meta has no insights for (too new, stories,
   * missing permission) are skipped. Throws a MetaGraphError when the account
   * call itself fails, so the caller can say why.
   */
  async getInstagramInsights(igAccountId: string, accessToken: string, now = new Date()): Promise<RawInsights> {
    const params = this.tokenParams("instagram", accessToken);
    const until = Math.floor(now.getTime() / 1000);
    const since = until - 30 * 86400;
    let account: any;
    try {
      account = await axios.get(`${INSTAGRAM_API_BASE}/${igAccountId}/insights`, {
        params: { ...params, metric: "reach,views", period: "day", metric_type: "total_value", since, until },
      });
    } catch (err) {
      throw toMetaGraphError(err);
    }
    const totals = totalValues(account.data?.data);
    const mediaResp = await axios
      .get(`${INSTAGRAM_API_BASE}/${igAccountId}/media`, {
        params: { ...params, fields: "id,media_type,media_product_type,timestamp,permalink", limit: INSIGHT_POSTS },
      })
      .catch(() => null);
    const posts: RawPostInsight[] = [];
    for (const m of (mediaResp?.data?.data || []).slice(0, INSIGHT_POSTS)) {
      try {
        const r = await axios.get(`${INSTAGRAM_API_BASE}/${m.id}/insights`, { params: { ...params, metric: "reach,views" } });
        const v = lifetimeValues(r.data?.data);
        if (v.reach == null) continue;
        posts.push({
          kind: String(m.media_product_type || m.media_type || "POST"),
          postedAt: m.timestamp ? new Date(m.timestamp) : null,
          reach: v.reach,
          views: v.views ?? null,
          permalink: typeof m.permalink === "string" ? m.permalink : null,
        });
      } catch {
        // No insights for this post (too new, a story, or not allowed): skip it.
      }
    }
    return { reach30d: totals.reach ?? null, views30d: totals.views ?? null, posts };
  }

  /**
   * Weekly insights for a connected Facebook Page. Insights need the Page's
   * own token, asked for with the stored user token and never saved. Meta
   * replaced reach/impressions with "media views" metrics in 2026:
   * page_total_media_view_unique (people) and page_media_view (views), per post
   * post_total_media_view_unique.
   */
  async getFacebookPageInsights(pageId: string, accessToken: string): Promise<RawInsights> {
    let pageToken: string;
    let page: any;
    try {
      const tokenResp = await axios.get(`${GRAPH_API_BASE}/${pageId}`, {
        params: { ...this.tokenParams("facebook", accessToken), fields: "access_token" },
      });
      pageToken = String(tokenResp.data?.access_token || "");
      if (!pageToken) throw new Error("no Page token");
      page = await axios.get(`${GRAPH_API_BASE}/${pageId}/insights`, {
        params: { ...this.pageTokenParams(pageToken), metric: "page_total_media_view_unique,page_media_view", period: "days_28" },
      });
    } catch (err) {
      throw toMetaGraphError(err);
    }
    const latest = latestValues(page.data?.data);
    const postsResp = await axios
      .get(`${GRAPH_API_BASE}/${pageId}/posts`, {
        params: { ...this.pageTokenParams(pageToken), fields: "id,created_time,permalink_url", limit: INSIGHT_POSTS },
      })
      .catch(() => null);
    const posts: RawPostInsight[] = [];
    for (const p of (postsResp?.data?.data || []).slice(0, INSIGHT_POSTS)) {
      try {
        const r = await axios.get(`${GRAPH_API_BASE}/${p.id}/insights`, {
          params: { ...this.pageTokenParams(pageToken), metric: "post_total_media_view_unique" },
        });
        const v = latestValues(r.data?.data);
        const reach = v.post_total_media_view_unique;
        if (reach == null) continue;
        posts.push({
          kind: "POST",
          postedAt: p.created_time ? new Date(p.created_time) : null,
          reach,
          views: null,
          permalink: typeof p.permalink_url === "string" ? p.permalink_url : null,
        });
      } catch {
        // No insights for this post: skip it.
      }
    }
    return {
      reach30d: latest.page_total_media_view_unique ?? null,
      views30d: latest.page_media_view ?? null,
      posts,
    };
  }

  /** A Page token with its own proof (the proof is always for the token sent). */
  private pageTokenParams(pageToken: string): { access_token: string; appsecret_proof?: string } {
    const secret = process.env.META_APP_SECRET;
    return secret ? { access_token: pageToken, appsecret_proof: appSecretProof(pageToken, secret) } : { access_token: pageToken };
  }

  /**
   * Removes our app from the person's account on Meta's side. Only Facebook
   * offers this; Instagram login has no such call (the person removes us in
   * Instagram's own settings), so it answers false. Never throws: a local
   * disconnect must not be blocked. Returns whether our access is gone there.
   */
  async revokePermissions(platform: MetaPlatform, accessToken: string): Promise<boolean> {
    if (platform === "instagram") return false;
    try {
      await axios.delete(`${GRAPH_API_BASE}/me/permissions`, {
        params: { ...this.tokenParams("facebook", accessToken) },
      });
      return true;
    } catch (err) {
      const e = toMetaGraphError(err);
      // 190: the token no longer works, so there is no access left to remove.
      if (e.graphCode === 190) return true;
      this.logger.warn(`Failed to revoke Meta permissions: ${e.message}`);
      return false;
    }
  }
}

/** Meta's appsecret_proof: HMAC-SHA256 of the access token, keyed with the app secret, hex. */
export function appSecretProof(accessToken: string, appSecret: string): string {
  return createHmac("sha256", appSecret).update(accessToken).digest("hex");
}

/** How many recent posts the weekly insights look at. */
export const INSIGHT_POSTS = 12;

export interface RawPostInsight {
  kind: string;
  postedAt: Date | null;
  reach: number;
  views: number | null;
  permalink: string | null;
}

export interface RawInsights {
  reach30d: number | null;
  views30d: number | null;
  posts: RawPostInsight[];
}

const num = (v: any): number | undefined => (Number.isFinite(Number(v)) && v !== null && v !== "" ? Number(v) : undefined);

/** Instagram total_value answers: [{ name, total_value: { value } }]. */
function totalValues(rows: any): Record<string, number | undefined> {
  const out: Record<string, number | undefined> = {};
  for (const r of Array.isArray(rows) ? rows : []) out[String(r?.name)] = num(r?.total_value?.value);
  return out;
}

/** Lifetime media insights: [{ name, values: [{ value }] }]. */
function lifetimeValues(rows: any): Record<string, number | undefined> {
  const out: Record<string, number | undefined> = {};
  for (const r of Array.isArray(rows) ? rows : []) out[String(r?.name)] = num(r?.values?.[0]?.value ?? r?.total_value?.value);
  return out;
}

/** Period answers (days_28, lifetime): the most recent value of each metric. */
function latestValues(rows: any): Record<string, number | undefined> {
  const out: Record<string, number | undefined> = {};
  for (const r of Array.isArray(rows) ? rows : []) {
    const values = Array.isArray(r?.values) ? r.values : [];
    out[String(r?.name)] = num(values[values.length - 1]?.value);
  }
  return out;
}
