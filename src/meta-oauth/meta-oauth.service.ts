import { Injectable, Logger } from "@nestjs/common";
import axios from "axios";
import { createHmac } from "crypto";
import { META_GRAPH_VERSION } from "../utils/meta-graph.util";
import { openSocialToken, socialTokenKeyReady } from "../utils/social-token-crypto.util";

const GRAPH_API_BASE = `https://graph.facebook.com/${META_GRAPH_VERSION}`;
const OAUTH_DIALOG_BASE = `https://www.facebook.com/${META_GRAPH_VERSION}/dialog/oauth`;

/**
 * Both connect through Facebook Login for Business on one Meta app (META_APP_ID).
 * Instagram is the professional account linked to a Facebook Page the person
 * shares: Meta no longer offers "Instagram login" to new apps, so Instagram is
 * read on graph.facebook.com with instagram_basic / instagram_manage_insights.
 */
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

/** An Instagram professional account linked to one of the person's Facebook Pages. */
export interface InstagramAccountRef {
  /** Instagram professional account id. */
  id: string;
  /** The Facebook Page it is linked to ("" when read by id). */
  pageId: string;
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

  /** One Meta app for both platforms. `_platform` is kept so callers stay platform-shaped. */
  private getCredentials(_platform?: MetaPlatform): { appId: string; appSecret: string; redirectUri: string } {
    const appId = process.env.META_APP_ID;
    const appSecret = process.env.META_APP_SECRET;
    const redirectUri = process.env.META_OAUTH_REDIRECT_URI;
    if (!appId || !appSecret || !redirectUri) {
      throw new Error(
        "Missing META_APP_ID, META_APP_SECRET, or META_OAUTH_REDIRECT_URI in environment variables. Please check your .env file.",
      );
    }
    return { appId, appSecret, redirectUri };
  }

  /**
   * The token plus `appsecret_proof` (HMAC-SHA256 of the token, keyed with the
   * app secret), so Meta's "Require app secret" setting can be on: a stolen
   * token is useless without our secret. No proof when the secret is unset.
   */
  private tokenParams(_platform: MetaPlatform, storedToken: string): { access_token: string; appsecret_proof?: string } {
    const token = openSocialToken(storedToken);
    const secret = process.env.META_APP_SECRET;
    return secret ? { access_token: token, appsecret_proof: appSecretProof(token, secret) } : { access_token: token };
  }

  isConfigured(_platform?: MetaPlatform): boolean {
    return !!(
      process.env.META_APP_ID &&
      process.env.META_APP_SECRET &&
      process.env.META_OAUTH_REDIRECT_URI &&
      // Tokens are never stored readable: no key, no connecting.
      socialTokenKeyReady()
    );
  }

  /**
   * Facebook's login dialog for both platforms. With META_LOGIN_CONFIG_ID set
   * (Facebook Login for Business), the permissions come from that Configuration
   * in the App Dashboard and `scope` is not sent; without it, the scope list.
   */
  getAuthorizationUrl(_platform: MetaPlatform, state: string, scopes: string[]): string {
    const { appId, redirectUri } = this.getCredentials();
    const params = new URLSearchParams({
      client_id: appId,
      redirect_uri: redirectUri,
      state,
      response_type: "code",
    });
    const configId = String(process.env.META_LOGIN_CONFIG_ID || "").trim();
    if (configId) {
      params.set("config_id", configId);
      params.set("override_default_response_type", "true");
    } else {
      params.set("scope", scopes.join(","));
    }
    return `${OAUTH_DIALOG_BASE}?${params.toString()}`;
  }

  /** Throws a MetaGraphError (codes only) so callers can tell a dead token from Meta being down. */
  private async requestToken(call: () => Promise<{ data: any }>): Promise<MetaTokenResult> {
    try {
      const token = (await call()).data;
      if (!token?.access_token) throw new Error("no token in the answer");
      return { accessToken: String(token.access_token), expiresInSeconds: token.expires_in ?? null };
    } catch (err) {
      throw toMetaGraphError(err);
    }
  }

  async exchangeCodeForToken(_platform: MetaPlatform, code: string): Promise<MetaTokenResult> {
    const { appId, appSecret, redirectUri } = this.getCredentials();
    const params = { client_id: appId, client_secret: appSecret, redirect_uri: redirectUri, code };
    return this.requestToken(() => axios.get(`${GRAPH_API_BASE}/oauth/access_token`, { params }));
  }

  async exchangeForLongLivedToken(_platform: MetaPlatform, shortLivedToken: string): Promise<MetaTokenResult> {
    const { appId, appSecret } = this.getCredentials();
    const params = {
      grant_type: "fb_exchange_token",
      client_id: appId,
      client_secret: appSecret,
      fb_exchange_token: openSocialToken(shortLivedToken),
    };
    return this.requestToken(() => axios.get(`${GRAPH_API_BASE}/oauth/access_token`, { params }));
  }

  /** Another long-lived token: the same exchange, for both platforms. */
  async refreshLongLivedToken(platform: MetaPlatform, currentToken: string): Promise<MetaTokenResult> {
    return this.exchangeForLongLivedToken(platform, currentToken);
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
      // A Page's own posts need the Page's token: the person's token is refused (code 190).
      const pageToken = await this.fetchPageToken(pageId, accessToken);
      const [pageResp, postsResp] = await Promise.all([
        axios.get(`${GRAPH_API_BASE}/${pageId}`, {
          params: { ...this.pageTokenParams(pageToken), fields: "followers_count" },
        }),
        // Reactions (like, love, haha…) are how Pages count engagement now; likes alone can read 0.
        // If Meta refuses the reactions field, read the posts as before rather than lose them.
        this.getPagePosts(pageId, pageToken, "reactions.summary(total_count),likes.summary(true),comments.summary(true),created_time").catch(
          () => this.getPagePosts(pageId, pageToken, "likes.summary(true),comments.summary(true),created_time"),
        ),
      ]);
      const posts: any[] = postsResp.data?.data || [];
      return {
        followersCount: Number(pageResp.data?.followers_count || 0),
        posts: posts.map((p) => ({
          likes: Math.max(Number(p.reactions?.summary?.total_count || 0), Number(p.likes?.summary?.total_count || 0)),
          comments: Number(p.comments?.summary?.total_count || 0),
          createdAt: new Date(p.created_time || Date.now()),
        })),
      };
    } catch (err: any) {
      this.logger.warn(`Failed to fetch Facebook page stats for ${pageId}: ${toMetaGraphError(err).message}`);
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
        this.fetchInstagramAccount(accessToken, igAccountId),
        axios.get(`${GRAPH_API_BASE}/${igAccountId}/media`, {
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
   * One Instagram professional account, read by its id. THROWS a MetaGraphError
   * (codes only — never the token or Meta's message) so callers can tell an
   * expired authorization from an API failure.
   */
  async fetchInstagramAccount(accessToken: string, igAccountId: string): Promise<InstagramAccountRef> {
    try {
      const resp = await axios.get(`${GRAPH_API_BASE}/${igAccountId}`, {
        params: { ...this.tokenParams("instagram", accessToken), fields: "id,username,followers_count" },
      });
      return toInstagramRef(resp.data, "");
    } catch (err) {
      throw toMetaGraphError(err);
    }
  }

  /**
   * Every Instagram professional account linked to a Facebook Page the person
   * shared (one per Page at most). A Page with no linked Instagram is left out.
   * Throws a MetaGraphError like fetchInstagramAccount.
   */
  async fetchInstagramAccounts(accessToken: string): Promise<InstagramAccountRef[]> {
    try {
      const resp = await axios.get(`${GRAPH_API_BASE}/me/accounts`, {
        params: {
          ...this.tokenParams("instagram", accessToken),
          fields: "id,instagram_business_account{id,username,followers_count}",
          limit: 100,
        },
      });
      const pages: any[] = resp.data?.data || [];
      return pages
        .filter((p) => p?.instagram_business_account?.id)
        .map((p) => toInstagramRef(p.instagram_business_account, String(p.id || "")));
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
      account = await axios.get(`${GRAPH_API_BASE}/${igAccountId}/insights`, {
        params: { ...params, metric: "reach,views", period: "day", metric_type: "total_value", since, until },
      });
    } catch (err) {
      throw toMetaGraphError(err);
    }
    const totals = totalValues(account.data?.data);
    const mediaResp = await axios
      .get(`${GRAPH_API_BASE}/${igAccountId}/media`, {
        params: { ...params, fields: "id,media_type,media_product_type,timestamp,permalink", limit: INSIGHT_POSTS },
      })
      .catch(() => null);
    const posts: RawPostInsight[] = [];
    for (const m of (mediaResp?.data?.data || []).slice(0, INSIGHT_POSTS)) {
      try {
        const r = await axios.get(`${GRAPH_API_BASE}/${m.id}/insights`, { params: { ...params, metric: "reach,views" } });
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
      pageToken = await this.fetchPageToken(pageId, accessToken);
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

  private getPagePosts(pageId: string, pageToken: string, fields: string) {
    return axios.get(`${GRAPH_API_BASE}/${pageId}/posts`, {
      params: { ...this.pageTokenParams(pageToken), fields, limit: 20 },
    });
  }

  /** The Page's own token, from the person's token (needs pages_show_list and a Page they manage). */
  private async fetchPageToken(pageId: string, userToken: string): Promise<string> {
    const resp = await axios.get(`${GRAPH_API_BASE}/${pageId}`, {
      params: { ...this.tokenParams("facebook", userToken), fields: "access_token" },
    });
    const token = String(resp.data?.access_token || "");
    if (!token) throw new Error("no Page token");
    return token;
  }

  /** A Page token with its own proof (the proof is always for the token sent). */
  private pageTokenParams(pageToken: string): { access_token: string; appsecret_proof?: string } {
    const secret = process.env.META_APP_SECRET;
    return secret ? { access_token: pageToken, appsecret_proof: appSecretProof(pageToken, secret) } : { access_token: pageToken };
  }

  /**
   * Removes our access on Meta's side. Both platforms share one Facebook login,
   * so Facebook removes the whole app and Instagram removes only the Instagram
   * permissions (the caller skips Facebook while Instagram stays connected,
   * since Instagram needs the Page permissions). Never throws: a local
   * disconnect must not be blocked. Returns whether our access is gone there.
   */
  async revokePermissions(platform: MetaPlatform, accessToken: string): Promise<boolean> {
    const params = this.tokenParams(platform, accessToken);
    const paths = platform === "instagram" ? INSTAGRAM_PERMISSIONS.map((p) => `/me/permissions/${p}`) : ["/me/permissions"];
    try {
      for (const path of paths) await axios.delete(`${GRAPH_API_BASE}${path}`, { params });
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

/** The permissions only the Instagram connection uses. */
export const INSTAGRAM_PERMISSIONS = ["instagram_basic", "instagram_manage_insights"] as const;

function toInstagramRef(ig: any, pageId: string): InstagramAccountRef {
  const followers = Number(ig?.followers_count ?? NaN);
  return {
    id: String(ig?.id || ""),
    pageId,
    username: ig?.username ? String(ig.username) : null,
    followersCount: Number.isFinite(followers) ? followers : null,
  };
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
