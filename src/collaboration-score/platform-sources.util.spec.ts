import { platformSources } from "./platform-sources.util";

const now = new Date("2026-12-23T12:00:00Z");
const daysAgo = (d: number) => new Date(now.getTime() - d * 86400000);

describe("platformSources", () => {
  it("labels connected Meta, public YouTube and typed-in platforms", () => {
    const out = platformSources(
      {
        platformsCollected: [
          { platform: "Instagram", method: "API", handle: "asha", followers: 18200, collectedAt: daysAgo(3), confidence: 95 },
          { platform: "YouTube", method: "API", handle: "UC1", followers: 25000, collectedAt: daysAgo(5), confidence: 95 },
          { platform: "LinkedIn", method: "SELF_REPORTED", handle: "asha", collectedAt: daysAgo(5), confidence: 35 },
        ],
      },
      now,
    );
    expect(out).toEqual([
      { platform: "Instagram", source: "connected", followers: 18200, checkedAt: daysAgo(3), ownershipVerified: true },
      { platform: "YouTube", source: "public", followers: 25000, checkedAt: daysAgo(5), ownershipVerified: false },
      { platform: "LinkedIn", source: "self_reported", followers: null, checkedAt: daysAgo(5), ownershipVerified: false },
    ]);
  });

  it("drops the YouTube number after 30 days but keeps the label", () => {
    const [yt] = platformSources(
      { platformsCollected: [{ platform: "YouTube", method: "API", handle: "UC1", followers: 25000, collectedAt: daysAgo(31) }] },
      now,
    );
    expect(yt).toMatchObject({ source: "public", followers: null });
  });

  it("leaves out disconnected Meta accounts and platforms with nothing to show", () => {
    const out = platformSources(
      {
        platformsCollected: [
          { platform: "Facebook", method: "API", handle: "", followers: null, collectedAt: daysAgo(1) },
          { platform: "Instagram", method: "SELF_REPORTED", handle: "x", confidence: 0, collectedAt: daysAgo(1) },
        ],
      },
      now,
    );
    expect(out).toEqual([]);
  });

  it("gives old audits a label without a number", () => {
    const [ig] = platformSources({ platformsCollected: [{ platform: "Instagram", method: "API", handle: "a", collectedAt: daysAgo(2) }] }, now);
    expect(ig).toMatchObject({ source: "connected", followers: null });
  });
});
