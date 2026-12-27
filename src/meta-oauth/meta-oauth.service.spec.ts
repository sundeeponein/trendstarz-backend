import axios from "axios";
import { sealSocialToken } from "../utils/social-token-crypto.util";
import { appSecretProof, MetaGraphError, MetaOAuthService } from "./meta-oauth.service";

jest.mock("axios");
const mockedAxios = axios as jest.Mocked<typeof axios>;

describe("MetaOAuthService", () => {
  let service: MetaOAuthService;
  const ORIGINAL_ENV = process.env;

  beforeEach(() => {
    jest.clearAllMocks();
    process.env = {
      ...ORIGINAL_ENV,
      META_APP_ID: "app-id",
      META_APP_SECRET: "app-secret",
      META_OAUTH_REDIRECT_URI: "https://example.com/callback",
      META_LOGIN_CONFIG_ID: "",
      SOCIAL_TOKEN_ENCRYPTION_KEY: "ab".repeat(32),
    };
    service = new MetaOAuthService();
  });

  afterAll(() => {
    process.env = ORIGINAL_ENV;
  });

  it("throws a clear error when Meta credentials are missing", () => {
    process.env.META_APP_ID = "";
    expect(() => service.getAuthorizationUrl("facebook", "state", ["scope1"])).toThrow(
      "Missing META_APP_ID, META_APP_SECRET, or META_OAUTH_REDIRECT_URI",
    );
  });

  it("isConfigured() reflects whether all three env vars are set", () => {
    expect(service.isConfigured("facebook")).toBe(true);
    process.env.META_APP_SECRET = "";
    expect(service.isConfigured("facebook")).toBe(false);
    process.env.META_APP_SECRET = "app-secret";
    process.env.SOCIAL_TOKEN_ENCRYPTION_KEY = ""; // no key → tokens could not be stored safely
    expect(service.isConfigured("facebook")).toBe(false);
  });

  it("builds a correctly-shaped authorization URL", () => {
    const url = service.getAuthorizationUrl("facebook", "signed-state", ["pages_show_list", "pages_read_engagement"]);
    expect(url).toContain("https://www.facebook.com/v27.0/dialog/oauth?");
    expect(url).toContain("client_id=app-id");
    expect(url).toContain("state=signed-state");
    expect(url).toContain("scope=pages_show_list%2Cpages_read_engagement");
  });

  it("exchangeCodeForToken calls the Graph API with the right params", async () => {
    mockedAxios.get.mockResolvedValue({ data: { access_token: "short-token", expires_in: 3600 } });

    const result = await service.exchangeCodeForToken("facebook", "auth-code");

    expect(result).toEqual({ accessToken: "short-token", expiresInSeconds: 3600 });
    expect(mockedAxios.get).toHaveBeenCalledWith(
      expect.stringContaining("/oauth/access_token"),
      expect.objectContaining({
        params: expect.objectContaining({ code: "auth-code", client_id: "app-id" }),
      }),
    );
  });

  it("exchangeForLongLivedToken uses the fb_exchange_token grant type", async () => {
    mockedAxios.get.mockResolvedValue({ data: { access_token: "long-token", expires_in: 5184000 } });

    const result = await service.exchangeForLongLivedToken("facebook", "short-token");

    expect(result).toEqual({ accessToken: "long-token", expiresInSeconds: 5184000 });
    expect(mockedAxios.get).toHaveBeenCalledWith(
      expect.stringContaining("/oauth/access_token"),
      expect.objectContaining({
        params: expect.objectContaining({ grant_type: "fb_exchange_token", fb_exchange_token: "short-token" }),
      }),
    );
  });

  it("getFacebookPageStats returns null (not a throw) when the Graph API call fails", async () => {
    mockedAxios.get.mockRejectedValue(new Error("network error"));
    const stats = await service.getFacebookPageStats("page-1", "token");
    expect(stats).toBeNull();
  });

  it("getInstagramBusinessAccountStats maps username + followers + media into the expected shape", async () => {
    mockedAxios.get
      .mockResolvedValueOnce({ data: { followers_count: 500, username: "creator_handle" } })
      .mockResolvedValueOnce({
        data: {
          data: [
            { like_count: 10, comments_count: 2, timestamp: "2026-01-01T00:00:00Z" },
            { comments_count: 4, timestamp: "2026-01-02T00:00:00Z" }, // likes hidden
          ],
        },
      });

    const stats = await service.getInstagramBusinessAccountStats("ig-1", "token");

    expect(stats?.username).toBe("creator_handle");
    expect(stats?.followersCount).toBe(500);
    expect(stats?.posts).toHaveLength(2);
    expect(stats?.posts[0]).toMatchObject({ likes: 10, comments: 2 });
    expect(stats?.posts[1].likes).toBeUndefined();
  });

  it("revokes on the person (me), opening the stored token", async () => {
    mockedAxios.delete.mockResolvedValue({ data: true });
    await expect(service.revokePermissions("facebook", sealSocialToken("tok"))).resolves.toBe(true);
    expect(mockedAxios.delete).toHaveBeenCalledWith("https://graph.facebook.com/v27.0/me/permissions", {
      params: { access_token: "tok", appsecret_proof: appSecretProof("tok", "app-secret") },
    });
  });

  it("signs every token call with appsecret_proof from the Meta app secret", async () => {
    const last = (m: any) => m.mock.calls[m.mock.calls.length - 1] as any[];
    expect(appSecretProof("tok", "app-secret")).toBe(require("crypto").createHmac("sha256", "app-secret").update("tok").digest("hex"));
    mockedAxios.get.mockResolvedValue({ data: { id: "1", user_id: "2", username: "u", followers_count: 5, data: [] } });
    await service.fetchMetaUserId(sealSocialToken("fb-tok"));
    expect(last(mockedAxios.get)[1].params).toMatchObject({ access_token: "fb-tok", appsecret_proof: appSecretProof("fb-tok", "app-secret") });
    await service.fetchInstagramAccount(sealSocialToken("ig-tok"), "ig1");
    expect(last(mockedAxios.get)[1].params).toMatchObject({ access_token: "ig-tok", appsecret_proof: appSecretProof("ig-tok", "app-secret") });
    await service.fetchFacebookPages(sealSocialToken("fb-tok"));
    expect(last(mockedAxios.get)[1].params.appsecret_proof).toBe(appSecretProof("fb-tok", "app-secret"));
  });

  it("reads Instagram insights with proof, skipping posts Meta has no insights for", async () => {
    mockedAxios.get.mockImplementation(async (url: string) => {
      if (url.endsWith("/ig1/insights")) return { data: { data: [{ name: "reach", total_value: { value: 50000 } }, { name: "views", total_value: { value: 61000 } }] } };
      if (url.endsWith("/ig1/media")) return { data: { data: [{ id: "m1", media_product_type: "REELS", timestamp: "2026-12-10T00:00:00Z", permalink: "https://instagram.com/p/1" }, { id: "m2" }] } };
      if (url.endsWith("/m1/insights")) return { data: { data: [{ name: "reach", values: [{ value: 4200 }] }, { name: "views", values: [{ value: 5000 }] }] } };
      throw new Error("no insights");
    });
    const out = await service.getInstagramInsights("ig1", sealSocialToken("tok"), new Date("2026-12-25T00:00:00Z"));
    expect(out).toEqual({
      reach30d: 50000,
      views30d: 61000,
      posts: [{ kind: "REELS", postedAt: new Date("2026-12-10T00:00:00Z"), reach: 4200, views: 5000, permalink: "https://instagram.com/p/1" }],
    });
    const accountCall = mockedAxios.get.mock.calls.find((c: any) => String(c[0]).endsWith("/ig1/insights")) as any;
    expect(accountCall[1].params).toMatchObject({ metric: "reach,views", metric_type: "total_value", appsecret_proof: appSecretProof("tok", "app-secret") });
    mockedAxios.get.mockReset();
  });

  it("reads a Facebook Page's followers and posts for the score with the Page's own token", async () => {
    mockedAxios.get.mockImplementation(async (url: string, cfg: any) => {
      if (url.endsWith("/pg1") && cfg.params.fields === "access_token") return { data: { access_token: "page-tok" } };
      if (url.endsWith("/pg1")) return { data: { followers_count: 448 } };
      if (url.endsWith("/pg1/posts")) {
        return { data: { data: [{ reactions: { summary: { total_count: 12 } }, likes: { summary: { total_count: 0 } }, comments: { summary: { total_count: 3 } }, created_time: "2026-12-20T00:00:00+0000" }] } };
      }
      throw new Error("unexpected " + url);
    });
    const stats = await service.getFacebookPageStats("pg1", sealSocialToken("user-tok"));
    expect(stats).toMatchObject({ followersCount: 448, posts: [{ likes: 12, comments: 3 }] });
    for (const suffix of ["/pg1/posts"]) {
      const call = mockedAxios.get.mock.calls.find((c: any) => String(c[0]).endsWith(suffix)) as any;
      expect(call[1].params).toMatchObject({ access_token: "page-tok", appsecret_proof: appSecretProof("page-tok", "app-secret") });
    }
    mockedAxios.get.mockReset();
  });

  it("still reads Facebook posts by likes when Meta refuses the reactions field", async () => {
    mockedAxios.get.mockImplementation(async (url: string, cfg: any) => {
      if (url.endsWith("/pg1") && cfg.params.fields === "access_token") return { data: { access_token: "page-tok" } };
      if (url.endsWith("/pg1")) return { data: { followers_count: 448 } };
      if (url.endsWith("/pg1/posts") && String(cfg.params.fields).includes("reactions")) throw new Error("(#100) reactions not allowed");
      if (url.endsWith("/pg1/posts")) return { data: { data: [{ likes: { summary: { total_count: 7 } }, comments: { summary: { total_count: 1 } }, created_time: "2026-12-20T00:00:00+0000" }] } };
      throw new Error("unexpected " + url);
    });
    await expect(service.getFacebookPageStats("pg1", sealSocialToken("user-tok"))).resolves.toMatchObject({ posts: [{ likes: 7, comments: 1 }] });
    mockedAxios.get.mockReset();
  });

  it("reads Facebook Page insights with the Page's own token and proof", async () => {
    mockedAxios.get.mockImplementation(async (url: string, cfg: any) => {
      if (url.endsWith("/pg1") && cfg.params.fields === "access_token") return { data: { access_token: "page-tok" } };
      if (url.endsWith("/pg1/insights")) return { data: { data: [{ name: "page_total_media_view_unique", values: [{ value: 10 }, { value: 7000 }] }, { name: "page_media_view", values: [{ value: 9000 }] }] } };
      if (url.endsWith("/pg1/posts")) return { data: { data: [{ id: "p1", created_time: "2026-12-10T00:00:00+0000" }] } };
      if (url.endsWith("/p1/insights")) return { data: { data: [{ name: "post_total_media_view_unique", values: [{ value: 1600 }] }] } };
      throw new Error("unexpected " + url);
    });
    const out = await service.getFacebookPageInsights("pg1", sealSocialToken("user-tok"));
    expect(out.reach30d).toBe(7000);
    expect(out.views30d).toBe(9000);
    expect(out.posts).toEqual([expect.objectContaining({ reach: 1600 })]);
    const pageCall = mockedAxios.get.mock.calls.find((c: any) => String(c[0]).endsWith("/pg1/insights")) as any;
    expect(pageCall[1].params).toMatchObject({ access_token: "page-tok", appsecret_proof: appSecretProof("page-tok", "app-secret") });
    mockedAxios.get.mockReset();
  });

  describe("Instagram through Facebook login", () => {
    const last = (m: any) => m.mock.calls[m.mock.calls.length - 1] as any[];

    it("uses Facebook's dialog and the one Meta app for both platforms", () => {
      const url = new URL(service.getAuthorizationUrl("instagram", "st", ["instagram_basic", "pages_show_list"]));
      expect(url.origin + url.pathname).toBe("https://www.facebook.com/v27.0/dialog/oauth");
      expect(url.searchParams.get("client_id")).toBe("app-id");
      expect(url.searchParams.get("scope")).toBe("instagram_basic,pages_show_list");
      expect(service.isConfigured("instagram")).toBe(true);
      process.env.META_APP_SECRET = "";
      expect(service.isConfigured("instagram")).toBe(false);
    });

    it.each(["instagram", "facebook"] as const)("asks with the Login for Business configuration when set (%s)", (platform) => {
      process.env.META_LOGIN_CONFIG_ID = " 123456 ";
      const url = new URL(service.getAuthorizationUrl(platform, "st", ["instagram_basic"]));
      expect(url.searchParams.get("config_id")).toBe("123456");
      expect(url.searchParams.get("override_default_response_type")).toBe("true");
      expect(url.searchParams.get("response_type")).toBe("code");
      expect(url.searchParams.has("scope")).toBe(false);
    });

    it("exchanges, extends and refreshes tokens on graph.facebook.com", async () => {
      mockedAxios.get.mockResolvedValue({ data: { access_token: "long", expires_in: 5183944 } });
      await service.exchangeCodeForToken("instagram", "abc");
      expect(last(mockedAxios.get)).toEqual([
        "https://graph.facebook.com/v27.0/oauth/access_token",
        { params: { client_id: "app-id", client_secret: "app-secret", redirect_uri: "https://example.com/callback", code: "abc" } },
      ]);
      await service.refreshLongLivedToken("instagram", sealSocialToken("long"));
      expect(last(mockedAxios.get)).toEqual([
        "https://graph.facebook.com/v27.0/oauth/access_token",
        { params: { grant_type: "fb_exchange_token", client_id: "app-id", client_secret: "app-secret", fb_exchange_token: "long" } },
      ]);
    });

    it("lists the Instagram accounts linked to the shared Pages, skipping Pages without one", async () => {
      mockedAxios.get.mockResolvedValueOnce({
        data: { data: [{ id: "p1", instagram_business_account: { id: "178", username: "creator", followers_count: 900 } }, { id: "p2" }] },
      });
      await expect(service.fetchInstagramAccounts(sealSocialToken("tok"))).resolves.toEqual([
        { id: "178", pageId: "p1", username: "creator", followersCount: 900 },
      ]);
      const [url, cfg] = last(mockedAxios.get);
      expect(url).toBe("https://graph.facebook.com/v27.0/me/accounts");
      expect(cfg.params.fields).toContain("instagram_business_account{id,username,followers_count}");
    });

    it("disconnecting Instagram removes only the Instagram permissions", async () => {
      mockedAxios.delete.mockResolvedValue({ data: true });
      await expect(service.revokePermissions("instagram", sealSocialToken("tok"))).resolves.toBe(true);
      expect(mockedAxios.delete.mock.calls.map((c: any) => c[0])).toEqual([
        "https://graph.facebook.com/v27.0/me/permissions/instagram_basic",
        "https://graph.facebook.com/v27.0/me/permissions/instagram_manage_insights",
      ]);
    });
  });

  it("revokePermissions never throws: false when Meta fails, true when the token is already dead", async () => {
    mockedAxios.delete.mockRejectedValueOnce(new Error("network error"));
    await expect(service.revokePermissions("facebook", "tok")).resolves.toBe(false);
    mockedAxios.delete.mockRejectedValueOnce({ response: { status: 400, data: { error: { code: 190 } } } });
    await expect(service.revokePermissions("facebook", "tok")).resolves.toBe(true);
  });

  it("a failed token exchange carries Meta's code, and an empty answer is a failure", async () => {
    mockedAxios.get.mockRejectedValueOnce({ response: { status: 400, data: { error: { code: 190 } } } });
    await expect(service.refreshLongLivedToken("facebook", "tok")).rejects.toMatchObject({ graphCode: 190 });
    mockedAxios.get.mockResolvedValueOnce({ data: {} });
    await expect(service.refreshLongLivedToken("facebook", "tok")).rejects.toBeInstanceOf(MetaGraphError);
  });

  describe("Stage 3A-2 observation calls", () => {
    const graphError = (code: number, status: number) =>
      Object.assign(new Error("Request failed with access_token=EAAG-secret"), {
        response: {
          status,
          data: {
            error: { code, message: "Invalid OAuth access token EAAG-secret" },
          },
        },
        config: { params: { access_token: "EAAG-secret" } },
      });

    it("fetchInstagramAccount returns id, username and followers", async () => {
      mockedAxios.get.mockResolvedValueOnce({
        data: { id: "178", username: "creator123", followers_count: 8450 },
      });
      await expect(
        service.fetchInstagramAccount("tok", "178"),
      ).resolves.toEqual({
        id: "178",
        pageId: "",
        username: "creator123",
        followersCount: 8450,
      });
    });

    it("fetchFacebookPages returns every page with its username (no selection)", async () => {
      mockedAxios.get.mockResolvedValueOnce({
        data: {
          data: [
            { id: "1", name: "A", username: "a.page", followers_count: 5 },
            { id: "2", name: "B", link: "https://www.facebook.com/b" },
          ],
        },
      });
      await expect(service.fetchFacebookPages("tok")).resolves.toEqual([
        {
          id: "1",
          name: "A",
          username: "a.page",
          link: null,
          followersCount: 5,
        },
        {
          id: "2",
          name: "B",
          username: null,
          link: "https://www.facebook.com/b",
          followersCount: null,
        },
      ]);
      const [, config] = mockedAxios.get.mock.calls[0] as [string, any];
      expect(config.params.fields).toContain("username");
    });

    it.each([
      [
        "fetchInstagramAccount",
        (s: MetaOAuthService) => s.fetchInstagramAccount("EAAG-secret", "178"),
      ],
      [
        "fetchFacebookPages",
        (s: MetaOAuthService) => s.fetchFacebookPages("EAAG-secret"),
      ],
    ])(
      "%s throws a MetaGraphError with codes only — no token, no Meta message",
      async (_n, call) => {
        mockedAxios.get.mockRejectedValueOnce(graphError(190, 400));
        const err: any = await call(service).catch((e) => e);
        expect(err).toBeInstanceOf(MetaGraphError);
        expect(err.graphCode).toBe(190);
        expect(err.httpStatus).toBe(400);
        expect(JSON.stringify({ ...err, message: err.message })).not.toContain(
          "EAAG-secret",
        );
        expect(err.message).not.toContain("Invalid OAuth");
      },
    );
  });
});
