import { followerChange, nextFollowerHistory, summarizeInsights } from "./creator-insights.util";

const now = new Date("2026-12-25T16:30:00Z");
const daysAgo = (d: number) => new Date(now.getTime() - d * 86400000);

describe("creator insights summary", () => {
  it("averages reach over settled posts and picks the best post", () => {
    const s = summarizeInsights(
      {
        reach30d: 50000,
        views30d: 61000,
        posts: [
          { kind: "REELS", postedAt: daysAgo(1), reach: 99999, views: 1, permalink: "p0" }, // still settling
          { kind: "REELS", postedAt: daysAgo(5), reach: 9800, views: 12000, permalink: "p1" },
          { kind: "FEED", postedAt: daysAgo(9), reach: 2200, views: 3000, permalink: "p2" },
          { kind: "FEED", postedAt: daysAgo(12), reach: 600, views: 900, permalink: "p3" },
        ],
      },
      now,
    );
    expect(s.avgReachPerPost).toBe(4200);
    expect(s.postsMeasured).toBe(3);
    expect(s.bestPost).toMatchObject({ reach: 99999, permalink: "p0" });
    expect(s).toMatchObject({ reach30d: 50000, views30d: 61000 });
  });

  it("uses fresh posts when none have settled, and copes with no posts", () => {
    expect(summarizeInsights({ reach30d: null, views30d: null, posts: [{ kind: "FEED", postedAt: daysAgo(1), reach: 300, views: null, permalink: null }] }, now).avgReachPerPost).toBe(300);
    expect(summarizeInsights({ reach30d: null, views30d: null, posts: [] }, now)).toMatchObject({ avgReachPerPost: null, postsMeasured: 0, bestPost: null });
  });
});

describe("follower history", () => {
  it("adds one point a week, updates within the week, keeps six", () => {
    let h: any[] = [];
    for (let w = 8; w >= 0; w--) h = nextFollowerHistory(h, 1000 + (8 - w) * 10, daysAgo(w * 7));
    expect(h).toHaveLength(6);
    expect(h[h.length - 1].followers).toBe(1080);
    const sameWeek = nextFollowerHistory(h, 1090, new Date(now.getTime() + 86400000));
    expect(sameWeek).toHaveLength(6);
    expect(sameWeek[sameWeek.length - 1].followers).toBe(1090);
    expect(nextFollowerHistory(h, null, now)).toHaveLength(6);
  });

  it("reports change against the oldest point within ~35 days", () => {
    const h = [
      { at: daysAgo(42), followers: 900 },
      { at: daysAgo(28), followers: 18200 },
      { at: daysAgo(14), followers: 18350 },
      { at: daysAgo(0), followers: 18520 },
    ];
    expect(followerChange(h, now)).toEqual({ change: 320, since: daysAgo(28) });
    expect(followerChange([{ at: daysAgo(0), followers: 5 }], now)).toBeNull();
  });
});

describe("YouTube summary", () => {
  it("averages settled videos and counts uploads in the last 30 days", () => {
    const { summarizeYoutube } = require("./creator-insights.util");
    const s = summarizeYoutube(
      [
        { title: "new", publishedAt: daysAgo(1), views: 100 },
        { title: "a", publishedAt: daysAgo(10), views: 3000 },
        { title: "b", publishedAt: daysAgo(40), views: 1000 },
      ],
      now,
    );
    expect(s).toMatchObject({ avgReachPerPost: 2000, postsMeasured: 2, recentUploads: 2 });
    expect(s.bestPost).toMatchObject({ kind: "VIDEO", reach: 3000, title: "a" });
  });
});
