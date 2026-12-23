/** Mongoose Connection or driver Db — only raw collection access is needed. */
interface Collections {
  collection(name: string): any;
}

export const YOUTUBE_RETENTION_DAYS = 30;

/**
 * YouTube API Services Developer Policies III.E.4: statistics and other data
 * read from the public YouTube API are deleted or refreshed within 30 days.
 * Each score keeps what was read in platformsCollected[].raw (channel id,
 * subscriber/view/video counts); after 30 days that is cleared from old
 * scores. The score's own numbers and the creator's own handle stay. Runs
 * nightly with the other YouTube retention clean-up.
 */
export async function purgeExpiredYoutubeAuditData(db: Collections, now: Date): Promise<{ cleared: number; cutoff: Date }> {
  const cutoff = new Date(now.getTime() - YOUTUBE_RETENTION_DAYS * 24 * 60 * 60 * 1000);
  const res = await db.collection("collaboration_audits").updateMany(
    {
      platformsCollected: {
        $elemMatch: { platform: "YouTube", method: "API", collectedAt: { $lt: cutoff }, $or: [{ raw: { $ne: null } }, { followers: { $ne: null } }] },
      },
    },
    { $set: { "platformsCollected.$[p].raw": null, "platformsCollected.$[p].followers": null } },
    { arrayFilters: [{ "p.platform": "YouTube", "p.method": "API", "p.collectedAt": { $lt: cutoff } }] },
  );
  // The creator's YouTube insights (public figures, titles): gone once not refreshed for 30 days.
  await db.collection("creator_insights").deleteMany({ platform: "youtube", checkedAt: { $lt: cutoff } });
  return { cleared: Number(res?.modifiedCount || 0), cutoff };
}
