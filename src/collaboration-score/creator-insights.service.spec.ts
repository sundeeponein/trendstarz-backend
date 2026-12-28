import { MetaGraphError } from "../meta-oauth/meta-oauth.service";
import { CreatorInsightsService } from "./creator-insights.service";

const q = (v: any) => ({ select: jest.fn().mockReturnThis(), lean: jest.fn().mockResolvedValue(v) });

describe("CreatorInsightsService", () => {
  let insightModel: any;
  let connectionModel: any;
  let meta: any;
  let influencerModel: any;
  let photographerModel: any;
  let youtubeCollector: any;
  let settingsService: any;
  let service: CreatorInsightsService;
  const ig = { _id: "c1", userId: "u1", platform: "instagram", instagramBusinessAccountId: "ig1", accessToken: "sealed" };
  const ORIGINAL_ENV = process.env;

  beforeEach(() => {
    process.env = { ...ORIGINAL_ENV };
    delete process.env.META_INSIGHTS_ENABLED;
    insightModel = { findOne: jest.fn().mockReturnValue(q(null)), updateOne: jest.fn().mockResolvedValue({}), deleteOne: jest.fn().mockResolvedValue({}), find: jest.fn() };
    connectionModel = { find: jest.fn().mockReturnValue(q([ig])) };
    meta = {
      fetchInstagramAccount: jest.fn().mockResolvedValue({ followersCount: 18520 }),
      getInstagramInsights: jest.fn().mockResolvedValue({
        reach30d: 50000,
        views30d: 61000,
        posts: [{ kind: "REELS", postedAt: new Date("2026-12-01"), reach: 4200, views: 5000, permalink: "p" }],
      }),
      fetchFacebookPages: jest.fn(),
      getFacebookPageInsights: jest.fn(),
    };
    influencerModel = { find: jest.fn().mockReturnValue(q([])), findById: jest.fn().mockReturnValue({ select: () => ({ lean: () => ({ catch: () => Promise.resolve(null) }) }) }) };
    photographerModel = { find: jest.fn().mockReturnValue(q([])), findById: jest.fn().mockReturnValue({ select: () => ({ lean: () => ({ catch: () => Promise.resolve(null) }) }) }) };
    youtubeCollector = { collect: jest.fn().mockResolvedValue(null) };
    settingsService = { getSettings: jest.fn().mockResolvedValue({ platformsEnabled: { youtube: true } }) };
    service = new CreatorInsightsService(insightModel, connectionModel, meta, influencerModel, photographerModel, youtubeCollector, settingsService);
  });
  afterAll(() => (process.env = ORIGINAL_ENV));

  it("saves this week's figures for each connected account — no score, no AI", async () => {
    await expect(service.refreshAll()).resolves.toEqual({ updated: 1, unavailable: 0, failed: 0 });
    const [filter, update, opts] = insightModel.updateOne.mock.calls[0];
    expect(filter).toEqual({ userId: "u1", platform: "instagram" });
    expect(opts).toEqual({ upsert: true });
    expect(update.$set).toMatchObject({ status: "ok", followers: 18520, avgReachPerPost: 4200, reach30d: 50000, views30d: 61000 });
    expect(update.$set.followerHistory).toHaveLength(1);
  });

  it("marks a missing permission, but keeps last week's figures when Meta is just down", async () => {
    meta.getInstagramInsights.mockRejectedValueOnce(new MetaGraphError(10, 403));
    await expect(service.refreshAll()).resolves.toEqual({ updated: 0, unavailable: 1, failed: 0 });
    expect(insightModel.updateOne.mock.calls[0][1].$set).toMatchObject({ status: "unavailable", reason: "no_permission" });

    insightModel.updateOne.mockClear();
    meta.getInstagramInsights.mockRejectedValueOnce(new MetaGraphError(4, 429));
    await expect(service.refreshAll()).resolves.toEqual({ updated: 0, unavailable: 0, failed: 1 });
    expect(insightModel.updateOne).not.toHaveBeenCalled();
  });

  it("does nothing when switched off", async () => {
    process.env.META_INSIGHTS_ENABLED = "false";
    await expect(service.refreshAll()).resolves.toEqual({ updated: 0, unavailable: 0, failed: 0 });
    await service.refreshUser("u1");
    expect(meta.getInstagramInsights).not.toHaveBeenCalled();
  });

  it("refreshUser never throws", async () => {
    connectionModel.find.mockImplementation(() => { throw new Error("db down"); });
    await expect(service.refreshUser("u1")).resolves.toBeUndefined();
  });

  it("shows the creator only platforms still connected", async () => {
    insightModel.find.mockReturnValue(q([
      { platform: "instagram", status: "ok", followerHistory: [], avgReachPerPost: 4200 },
      { platform: "facebook", status: "ok", followerHistory: [] },
    ]));
    connectionModel.find.mockReturnValue(q([{ platform: "instagram" }]));
    const out = await service.getForUser("u1");
    expect(out.platforms.map((p) => p.platform)).toEqual(["instagram"]);
    expect(out.platforms[0]).toMatchObject({ avgReachPerPost: 4200, followerChange: null });
  });

  it("gives the latest weekly Meta follower counts, skipping failed or empty refreshes", async () => {
    const at = new Date("2026-12-25T16:30:00Z");
    insightModel.find.mockReturnValue(q([
      { platform: "instagram", followers: 1010, checkedAt: at },
      { platform: "facebook", followers: null, checkedAt: at },
    ]));
    const out = await service.latestMetaFollowers("u1");
    expect(insightModel.find).toHaveBeenCalledWith({ userId: "u1", platform: { $in: ["instagram", "facebook"] }, status: "ok" });
    expect([...out.entries()]).toEqual([["instagram", { followers: 1010, checkedAt: at }]]);
  });
});

describe("CreatorInsightsService — YouTube", () => {
  const now = Date.now();
  const q = (v: any) => ({ select: jest.fn().mockReturnThis(), lean: jest.fn().mockResolvedValue(v) });
  function make(profiles: any[], collected: any, youtubeOn = true) {
    const insightModel: any = { findOne: jest.fn().mockReturnValue(q({ followerHistory: [{ at: new Date(now - 40 * 86400000), followers: 1 }] })), updateOne: jest.fn().mockResolvedValue({}), deleteOne: jest.fn().mockResolvedValue({}), find: jest.fn() };
    const connectionModel: any = { find: jest.fn().mockReturnValue(q([])) };
    const influencerModel: any = { find: jest.fn().mockReturnValue(q(profiles)) };
    const photographerModel: any = { find: jest.fn().mockReturnValue(q([])) };
    const youtubeCollector: any = { collect: jest.fn().mockResolvedValue(collected) };
    const settings: any = { getSettings: jest.fn().mockResolvedValue({ platformsEnabled: { youtube: youtubeOn } }) };
    const service = new CreatorInsightsService(insightModel, connectionModel, {} as any, influencerModel, photographerModel, youtubeCollector, settings);
    return { service, insightModel, youtubeCollector };
  }

  it("saves average views, uploads, subscribers and best video from the public channel, keeping only 30 days of history", async () => {
    const { service, insightModel } = make(
      [{ _id: "u1", socialMedia: [{ platform: "YouTube", handle: "@asha" }] }],
      {
        followersOrSubscribers: 25000,
        recentPosts: [
          { title: "Best", publishedAt: new Date(now - 5 * 86400000), views: 9000, url: "https://www.youtube.com/watch?v=a" },
          { title: "Old", publishedAt: new Date(now - 50 * 86400000), views: 1000 },
        ],
      },
    );
    await expect(service.refreshAll()).resolves.toEqual({ updated: 1, unavailable: 0, failed: 0 });
    const [filter, update] = insightModel.updateOne.mock.calls[0];
    expect(filter).toEqual({ userId: "u1", platform: "youtube" });
    expect(update.$set).toMatchObject({ followers: 25000, avgReachPerPost: 5000, recentUploads: 1 });
    expect(update.$set.bestPost).toMatchObject({ reach: 9000, title: "Best", permalink: "https://www.youtube.com/watch?v=a" });
    expect(update.$set.followerHistory).toHaveLength(1); // the 40-day-old point is dropped
  });

  it("removes the record when the creator no longer has a YouTube link, and respects the admin switch", async () => {
    const a = make([{ _id: "u2", socialMedia: [{ platform: "youtube", handle: "" }] }], null);
    await a.service.refreshAll();
    expect(a.insightModel.deleteOne).toHaveBeenCalledWith({ userId: "u2", platform: "youtube" });

    const b = make([{ _id: "u3", socialMedia: [{ platform: "YouTube", handle: "@x" }] }], { followersOrSubscribers: 1, recentPosts: [] }, false);
    await b.service.refreshAll();
    expect(b.youtubeCollector.collect).not.toHaveBeenCalled();
  });
});
