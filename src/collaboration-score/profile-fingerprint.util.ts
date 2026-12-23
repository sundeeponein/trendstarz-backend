import { createHash } from "crypto";

/**
 * A short hash of everything on a profile that the TrendScore reads, saved on
 * each audit. When today's hash differs from the current audit's, the creator
 * has changed something the score looks at (a photo, bio, categories, rates,
 * portfolio, payout, social stats, a fixed flag...), which unlocks Re-Analyze.
 * System-written fields (tiers, timestamps, link-health checks) are left out
 * so they never unlock it on their own.
 */
export function profileFingerprint(input: {
  profile: any;
  completion: number;
  flags: any[];
  eligibility: { eligible?: boolean; blockers?: string[] } | null | undefined;
}): string {
  const p = input.profile || {};
  const urls = (v: any): string[] =>
    (Array.isArray(v) ? v : v ? [v] : []).map((item) =>
      typeof item === "string" ? item : String(item?.url || item?.secure_url || item?.link || ""),
    );
  const social = (Array.isArray(p.socialMedia) ? p.socialMedia : []).map((s: any) => ({
    platform: s?.platform ?? null,
    platformKey: s?.platformKey ?? null,
    handle: s?.handle ?? null,
    followersCount: s?.followersCount ?? null,
    contentTypes: s?.contentTypes ?? null,
    selfReportedStats: s?.selfReportedStats ?? null,
  }));
  const picked = {
    completion: Math.round(Number(input.completion) || 0),
    flags: (input.flags || []).map((f: any) => String(f?._id ?? "")).sort(),
    eligible: !!input.eligibility?.eligible,
    blockers: [...(input.eligibility?.blockers || [])].sort(),
    photos: [...urls(p.profileImages), ...urls(p.profileImage), ...urls(p.brandLogo)],
    text: [p.description, p.expertiseArea, p.professionalStatus].map((t) => String(t || "")),
    categories: p.categories ?? null,
    influencerCategory: p.influencerCategory ?? null,
    skills: p.skills ?? null,
    equipment: p.equipment ?? null,
    pricing: p.pricing ?? null,
    portfolio: urls(p.portfolio),
    verifiedByTrendStarz: p.verifiedByTrendStarz === true,
    payout: {
      upiId: p.payout?.upiId ?? null,
      mobile: p.payout?.mobile ?? null,
      accountHolderName: p.payout?.accountHolderName ?? null,
    },
    social,
  };
  return createHash("sha256").update(JSON.stringify(picked)).digest("hex").slice(0, 32);
}
