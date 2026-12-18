import { followerEngagement } from "./follower-engagement.util";
import { CollaborationScoreRulesService } from "./collaboration-score-rules.service";
import settings from "./collaboration-score-settings.default.json";

const DAY = 24 * 60 * 60 * 1000;
const now = new Date("2026-12-18T10:00:00Z");
const post = (likes: number | undefined, comments = 0, daysAgo = 5) => ({
  title: "",
  description: "",
  likes,
  comments,
  publishedAt: new Date(now.getTime() - daysAgo * DAY),
});
const account = (over: any = {}): any => ({
  platform: "Instagram",
  method: "API",
  handle: "h",
  followersOrSubscribers: 10000,
  recentPosts: [post(300)],
  collectedAt: now,
  raw: {},
  confidence: 95,
  confidenceReason: "",
  ...over,
});

describe("followerEngagement", () => {
  it.each([
    ["Instagram", 600, 100], ["Instagram", 599, 80], ["Instagram", 300, 80], ["Instagram", 299, 60],
    ["Instagram", 150, 60], ["Instagram", 149, 40], ["Instagram", 50, 40], ["Instagram", 49, 20],
    ["Facebook", 300, 100], ["Facebook", 299, 80], ["Facebook", 150, 80], ["Facebook", 149, 60],
    ["Facebook", 75, 60], ["Facebook", 74, 40], ["Facebook", 25, 40], ["Facebook", 24, 20],
  ])("%s: %i likes from 10,000 followers scores %i", (platform, likes, score) => {
    expect(followerEngagement(account({ platform, recentPosts: [post(likes)] }))?.score).toBe(score);
  });

  it("scores the agreed examples", () => {
    const score = (platform: string, followersOrSubscribers: number, likes: number, comments: number) =>
      followerEngagement(account({ platform, followersOrSubscribers, recentPosts: [post(likes, comments)] }));
    expect(score("Instagram", 8000, 280, 20)).toEqual({
      score: 80,
      note: "Your typical post gets likes and comments equal to 3.75% of your followers.",
    });
    expect(score("Instagram", 50000, 400, 25)?.score).toBe(40);
    expect(score("Instagram", 20000, 55, 5)?.score).toBe(20);
    expect(score("Facebook", 10000, 150, 10)?.score).toBe(80);
  });

  it("uses the middle post, so one viral post changes nothing", () => {
    expect(followerEngagement(account({ recentPosts: [post(40), post(45), post(90000)] }))?.score).toBe(20);
    expect(followerEngagement(account({ recentPosts: [post(100), post(200)] }))?.score).toBe(60);
  });

  it("skips posts under 2 days old unless there is nothing else", () => {
    expect(followerEngagement(account({ recentPosts: [post(1, 0, 1), post(2, 0, 0), post(600, 0, 2)] }))?.score).toBe(100);
    expect(followerEngagement(account({ recentPosts: [post(600, 0, 1)] }))?.score).toBe(100);
  });

  it("caps accounts under 100 followers at 60, without raising weak ones", () => {
    expect(followerEngagement(account({ followersOrSubscribers: 99, recentPosts: [post(20)] }))).toMatchObject({
      score: 60,
      note: expect.stringContaining("capped at 60"),
    });
    expect(followerEngagement(account({ followersOrSubscribers: 99, recentPosts: [post(0)] }))?.score).toBe(20);
    expect(followerEngagement(account({ followersOrSubscribers: 100, recentPosts: [post(20)] }))?.score).toBe(100);
  });

  it("skips hidden likes; neutral 50 when every post hides them, but 0 likes is measured", () => {
    expect(followerEngagement(account({ recentPosts: [post(undefined, 2), post(600)] }))?.score).toBe(100);
    expect(followerEngagement(account({ recentPosts: [post(undefined, 2)] }))).toMatchObject({
      score: 50,
      note: expect.stringContaining("hidden"),
    });
    expect(followerEngagement(account({ recentPosts: [post(0)] }))?.score).toBe(20);
  });

  it("handles no posts and no follower count", () => {
    expect(followerEngagement(account({ recentPosts: [] }))?.score).toBe(0);
    expect(followerEngagement(account({ followersOrSubscribers: 0 }))?.score).toBe(30);
  });

  it("leaves YouTube and typed-in numbers alone", () => {
    expect(followerEngagement(account({ platform: "YouTube" }))).toBeNull();
    expect(followerEngagement(account({ method: "SELF_REPORTED" }))).toBeNull();
  });

  it("feeds the Content Quality score", () => {
    const { contentQualityScore } = new CollaborationScoreRulesService().computePreviewScores(
      [account({ recentPosts: [post(600)] })],
      settings as any,
    );
    expect(contentQualityScore).toBe(100);
  });
});
