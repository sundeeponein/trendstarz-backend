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

  describe("with live Meta connections", () => {
    const audit = {
      platformsCollected: [
        { platform: "YouTube", method: "API", handle: "UC1", followers: 28, collectedAt: daysAgo(1), confidence: 95 },
        // erased by an earlier disconnect, then connected again
        { platform: "Facebook", method: "API", handle: "", followers: null, collectedAt: daysAgo(1) },
        { platform: "Instagram", method: "API", handle: "old", followers: 900, collectedAt: daysAgo(1) },
      ],
    };

    it("labels connected accounts from the connection, not the stored score", () => {
      const out = platformSources(audit, now, new Set(), [
        { platform: "Instagram", followers: 985, checkedAt: daysAgo(0) },
        { platform: "Facebook", followers: 448, checkedAt: daysAgo(0) },
      ]);
      expect(out).toEqual([
        { platform: "YouTube", source: "public", followers: 28, checkedAt: daysAgo(1), ownershipVerified: false },
        { platform: "Instagram", source: "connected", followers: 985, checkedAt: daysAgo(0), ownershipVerified: true },
        { platform: "Facebook", source: "connected", followers: 448, checkedAt: daysAgo(0), ownershipVerified: true },
      ]);
    });

    it("drops a Meta label once that account is disconnected, even if the score still has it", () => {
      const out = platformSources(audit, now, new Set(), []);
      expect(out.map((s) => s.platform)).toEqual(["YouTube"]);
    });

    it("keeps typed-in figures for a platform that isn't connected, and replaces them once it is", () => {
      const typed = { platformsCollected: [{ platform: "Instagram", method: "SELF_REPORTED", handle: "a", confidence: 35, collectedAt: daysAgo(2) }] };
      expect(platformSources(typed, now, new Set(), [])).toEqual([
        expect.objectContaining({ platform: "Instagram", source: "self_reported" }),
      ]);
      expect(platformSources(typed, now, new Set(), [{ platform: "Instagram", followers: 10, checkedAt: daysAgo(0) }])).toEqual([
        expect.objectContaining({ platform: "Instagram", source: "connected", followers: 10 }),
      ]);
    });
  });
});
