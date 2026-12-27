import { buildNextSteps } from "./next-steps.util";

const DAY = 24 * 60 * 60 * 1000;
const post = (daysAgo: number, likes = 10, comments = 1) => ({
  title: "",
  description: "",
  publishedAt: new Date(Date.now() - daysAgo * DAY),
  likes,
  comments,
});
const full = {
  profileCompletenessScore: 100,
  contentQualityScore: 100,
  postingConsistencyScore: 100,
  professionalBrandingScore: 100,
  campaignReadinessScore: 100,
};
const goodProfile = {
  profileImages: [{ url: "x" }],
  description: "x".repeat(90),
  categories: ["Food"],
  socialMedia: [{ platform: "Instagram", contentTypes: [{ enabled: true, price: 500 }] }],
  payout: { upiId: "me@upi" },
};
const base = { profile: goodProfile, userType: "Influencer", flags: [], eligibility: { eligible: true, blockers: [] }, collectedPlatforms: [] as any[] };

describe("buildNextSteps", () => {
  it("suggests nothing for parts already at 100", () => {
    expect(buildNextSteps(base, full)).toEqual([]);
  });

  it("names each missing branding item, and the open profile issues", () => {
    const steps = buildNextSteps(
      {
        ...base,
        profile: { description: "y".repeat(40), socialMedia: [] },
        flags: [{ status: "Open", message: "Location is missing." }, { status: "Resolved", message: "Old" }],
      },
      { ...full, professionalBrandingScore: 20, profileCompletenessScore: 70 },
    );
    expect(steps.find((s) => s.part === "profileCompleteness")?.actions).toEqual(["Location is missing."]);
    expect(steps.find((s) => s.part === "professionalBranding")?.actions).toEqual([
      "Add a clear profile photo of yourself.",
      "Make your bio a little longer: 80 characters or more (yours is 40).",
      "Choose your content categories.",
    ]);
  });

  it("lists readiness blockers and a missing UPI ID", () => {
    const steps = buildNextSteps(
      { ...base, profile: { ...goodProfile, payout: {} }, eligibility: { eligible: false, blockers: ["Verify your mobile number."] } },
      { ...full, campaignReadinessScore: 40 },
    );
    expect(steps).toEqual([{ part: "campaignReadiness", actions: ["Verify your mobile number.", "Add your UPI ID for payouts."] }]);
  });

  it("gives the engagement rate and the target, and the posting gap with its date", () => {
    const instagram = { platform: "Instagram", method: "API", followersOrSubscribers: 1000, recentPosts: [post(5, 9, 1), post(12, 9, 1), post(20, 9, 1)] };
    const youtube = { platform: "YouTube", method: "API", followersOrSubscribers: 28, recentPosts: [post(90)] };
    const steps = buildNextSteps(
      { ...base, collectedPlatforms: [instagram, youtube] as any },
      { ...full, contentQualityScore: 40, postingConsistencyScore: 30 },
    );
    expect(steps.find((s) => s.part === "contentQuality")?.actions[0]).toMatch(/^Instagram: Your typical post .* 1% of your followers\. Reaching 3% scores 80\.$/);
    expect(steps.find((s) => s.part === "postingConsistency")?.actions).toEqual([
      expect.stringMatching(/^YouTube: your last post was 90 days ago \(.+\)\. Post at least once a week\.$/),
    ]);
  });

  it("asks to connect when Instagram or Facebook figures are typed in", () => {
    const steps = buildNextSteps(
      { ...base, collectedPlatforms: [{ platform: "Facebook", method: "SELF_REPORTED", recentPosts: [], raw: {} }] as any },
      { ...full, contentQualityScore: 20, postingConsistencyScore: 50 },
    );
    expect(steps.map((s) => s.actions[0])).toEqual([
      "Connect Facebook so we can measure your real engagement. Typed-in figures score 50 at most.",
      "Connect Facebook so we can measure how regularly you post.",
    ]);
  });
});
