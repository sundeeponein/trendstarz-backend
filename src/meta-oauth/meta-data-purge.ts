/** Mongoose Connection or driver Db — only raw collection access is needed. */
interface Collections {
  collection(name: string): any;
}

const LABEL = { instagram: "Instagram", facebook: "Facebook" } as const;

/**
 * Deletes what we read from Meta about one profile: observed accounts and their
 * history, the sync snapshot, and the handle/raw/engagement details kept with each score.
 * What the creator typed on their own profile stays. The connection itself
 * (token) is deleted by the caller, last, so a failure here can be retried.
 */
export async function purgeMetaPlatformData(
  db: Collections,
  userId: string,
  platforms: Array<"instagram" | "facebook">,
): Promise<void> {
  const labels = platforms.map((p) => LABEL[p]);
  await Promise.all([
    db.collection("social_account_observations").deleteMany({ profileId: userId, source: { $in: platforms } }),
    // Weekly creator insights (reach, views, follower history).
    db.collection("creator_insights").deleteMany({ userId, platform: { $in: platforms } }),
    db.collection("social_account_observation_history").deleteMany({ profileId: userId, source: { $in: platforms } }),
    db
      .collection("collaboration_sync_status")
      .updateOne({ userId }, { $unset: Object.fromEntries(labels.map((l) => [`platforms.${l}`, ""])) }),
    db.collection("collaboration_audits").updateMany(
      { userId, platformsCollected: { $elemMatch: { platform: { $in: labels }, method: "API" } } },
      { $set: { "platformsCollected.$[p].raw": null, "platformsCollected.$[p].handle": "", "platformsCollected.$[p].engagementNote": "", "platformsCollected.$[p].followers": null } },
      { arrayFilters: [{ "p.platform": { $in: labels }, "p.method": "API" }] },
    ),
  ]);
}
