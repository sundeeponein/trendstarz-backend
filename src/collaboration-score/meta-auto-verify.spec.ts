import {
  clearTierFor,
  entryForConnection,
  entryMatchesConnection,
  metaTierDecision,
} from "./meta-auto-verify";
import { MetaAutoVerifyService } from "./meta-auto-verify.service";

const ig = { platform: "instagram" as const, handle: "dearchefs1" };
const fb = { platform: "facebook" as const, handle: "DearChef", facebookPageId: "1234567890" };

describe("meta-auto-verify rules", () => {
  it("matches Instagram by username, ignoring @ and capitals", () => {
    expect(entryMatchesConnection({ platform: "Instagram", handle: "@DearChefs1" }, ig)).toBe(true);
    expect(entryMatchesConnection({ platform: "Instagram", handle: "dearchef" }, ig)).toBe(false);
    expect(entryMatchesConnection({ platform: "Facebook", handle: "dearchefs1" }, ig)).toBe(false);
  });

  it("matches a Facebook Page by display name or Page id", () => {
    expect(entryMatchesConnection({ platform: "Facebook", handle: "Dear Chef" }, fb)).toBe(true);
    expect(entryMatchesConnection({ platform: "Facebook", handle: "https://facebook.com/profile.php?id=1234567890" }, fb)).toBe(true);
    expect(entryMatchesConnection({ platform: "Facebook", handle: "otherpage" }, fb)).toBe(false);
  });

  it("right after connect, a single entry for the platform is enough", () => {
    const list = [{ platform: "Facebook", handle: "dearchefs", socialAccountId: "a" }];
    expect(entryForConnection(list, fb, true)?.socialAccountId).toBe("a");
    expect(entryForConnection(list, fb, false)).toBeNull();
  });

  it("never picks between two matching entries", () => {
    const list = [
      { platform: "Instagram", handle: "dearchefs1", socialAccountId: "a" },
      { platform: "Instagram", handle: "@dearchefs1", socialAccountId: "b" },
    ];
    expect(entryForConnection(list, ig, true)).toBeNull();
  });

  it("tier: verifies only a matching tier clear of boundaries", () => {
    expect(metaTierDecision({ tier: "Nano" }, undefined, 448)).toEqual({ action: "verify", tier: "Nano" });
    expect(metaTierDecision({ tier: "Micro (1,001-10,000)" }, undefined, 448)).toEqual({
      action: "skip",
      reason: "mismatch",
      suggestedTier: "Nano",
    });
    expect(metaTierDecision({ tier: "Nano" }, undefined, 990)).toMatchObject({ reason: "near_boundary" });
    expect(metaTierDecision({ tier: "Nano" }, undefined, 0)).toMatchObject({ reason: "no_count" });
    expect(clearTierFor(985)).toBeNull();
  });

  it("tier: never overrides an admin decision", () => {
    expect(metaTierDecision({ tier: "Nano" }, "verified", 448)).toMatchObject({ reason: "already_verified" });
    expect(metaTierDecision({ tier: "Nano" }, "rejected", 448)).toMatchObject({ reason: "admin_rejected" });
  });
});

describe("MetaAutoVerifyService", () => {
  const lean = (v: any) => ({ select: () => ({ lean: async () => v }) });
  function build(opts: { connections: any[]; socialMedia: any[]; statuses?: Map<string, any> }) {
    const connectionModel: any = { find: jest.fn(() => lean(opts.connections)) };
    const influencerModel: any = { findById: jest.fn(() => lean({ socialMedia: opts.socialMedia })) };
    const verification: any = {
      statusesForProfiles: jest.fn(async () => new Map([["u1", opts.statuses ?? new Map()]])),
      recordAutomaticOwnershipDecision: jest.fn(async () => true),
      recordAutomaticTierDecision: jest.fn(async () => undefined),
      withdrawAutomaticDecisions: jest.fn(async () => 2),
      automaticStates: jest.fn(async () => []),
    };
    const insights: any = { latestMetaFollowers: jest.fn(async () => new Map()) };
    const prices: any = { approveWithinVerifiedTier: jest.fn(async () => undefined) };
    const svc = new MetaAutoVerifyService(connectionModel, influencerModel, {} as any, verification, insights, prices);
    return { svc, verification, prices };
  }

  it("verifies ownership, and the tier when followers match", async () => {
    const { svc, verification, prices } = build({
      connections: [{ userType: "Influencer", platform: "facebook", handle: "DearChef", followersCount: 448, connectedAt: new Date() }],
      socialMedia: [{ platform: "Facebook", handle: "DearChef", tier: "Nano", socialAccountId: "sa_fb" }],
    });
    expect(await svc.verifyUser("u1", "facebook")).toEqual({ ownership: 1, tier: 1 });
    expect(verification.recordAutomaticOwnershipDecision.mock.calls[0][0].decidedByName).toBe("Auto (Meta login)");
    expect(prices.approveWithinVerifiedTier).toHaveBeenCalledWith("u1", "sa_fb", "Nano", "system");
  });

  it("leaves a mismatched tier for admin", async () => {
    const { svc, verification } = build({
      connections: [{ userType: "Influencer", platform: "facebook", handle: "DearChef", followersCount: 448, connectedAt: new Date() }],
      socialMedia: [{ platform: "Facebook", handle: "DearChef", tier: "Micro", socialAccountId: "sa_fb" }],
    });
    expect(await svc.verifyUser("u1")).toEqual({ ownership: 1, tier: 0 });
    expect(verification.recordAutomaticTierDecision).not.toHaveBeenCalled();
  });

  it("ignores brand connections", async () => {
    const { svc, verification } = build({
      connections: [{ userType: "Brand", platform: "instagram", handle: "x" }],
      socialMedia: [],
    });
    expect(await svc.verifyUser("u1")).toEqual({ ownership: 0, tier: 0 });
    expect(verification.recordAutomaticOwnershipDecision).not.toHaveBeenCalled();
  });

  it("withdraws only for creators", async () => {
    const { svc, verification } = build({ connections: [], socialMedia: [] });
    expect(await svc.withdraw("u1", "Brand", ["instagram"])).toBe(0);
    expect(await svc.withdraw("u1", "Influencer", ["instagram"])).toBe(2);
    expect(verification.withdrawAutomaticDecisions.mock.calls[0][0]).toMatchObject({
      platformKeys: ["instagram"],
      decidedByName: "Auto (Meta login)",
      reason: "meta_disconnected",
    });
  });
});
