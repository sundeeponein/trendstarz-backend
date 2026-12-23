import { createHmac } from "crypto";
import mongoose from "mongoose";
import { MongoMemoryReplSet } from "mongodb-memory-server";
import { SocialOAuthConnectionSchema } from "../database/schemas/social-oauth-connection.schema";
import { openSocialToken } from "../utils/social-token-crypto.util";
import { MetaCallbacksController } from "./meta-callbacks.controller";

jest.setTimeout(120000);

const b64 = (v: string | Buffer) => Buffer.from(v).toString("base64url");
function signed(userId: string, secret = "app-secret") {
  const payload = b64(JSON.stringify({ algorithm: "HMAC-SHA256", user_id: userId, issued_at: 1 }));
  return `${b64(createHmac("sha256", secret).update(payload).digest())}.${payload}`;
}
function fakeRes() {
  const res: any = {};
  res.status = (c: number) => ((res.statusCode = c), res);
  res.type = () => res;
  res.json = res.send = (b: any) => ((res.body = b), res);
  return res;
}

describe("Meta connections on a real database", () => {
  let rs: MongoMemoryReplSet;
  let conn: mongoose.Connection;
  let Model: mongoose.Model<any>;
  let controller: MetaCallbacksController;
  const original = { ...process.env };

  beforeAll(async () => {
    process.env.META_APP_SECRET = "app-secret";
    process.env.SOCIAL_TOKEN_ENCRYPTION_KEY = "cd".repeat(32);
    rs = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: "wiredTiger" } });
    conn = await mongoose.createConnection(rs.getUri("meta_test")).asPromise();
    Model = conn.model("SocialOAuthConnection", SocialOAuthConnectionSchema);
    controller = new MetaCallbacksController(conn as any);
  });
  afterAll(async () => {
    process.env = original;
    await conn?.close();
    await rs?.stop();
  });
  beforeEach(async () => {
    for (const c of await conn.db!.collections()) await c.deleteMany({});
  });

  const connect = (userId: string, metaUserId: string, platform = "instagram") =>
    Model.findOneAndUpdate(
      { userId, platform },
      { $set: { userId, userType: "Influencer", platform, metaUserId, accessToken: "EAAG-readable" } },
      { upsert: true },
    );

  it("stores the token encrypted on both an upsert and an update", async () => {
    await connect("u1", "9001");
    const raw = () => conn.collection("social_oauth_connections").findOne({ userId: "u1" }) as any;
    const first = (await raw()).accessToken;
    expect(first).toMatch(/^enc1:/);
    expect(openSocialToken(first)).toBe("EAAG-readable");

    await Model.updateOne({ userId: "u1" }, { $set: { accessToken: "EAAG-second" } });
    expect((await raw()).accessToken).not.toContain("EAAG");
    const read: any = await Model.findOne({ userId: "u1" }).select("+accessToken").lean();
    expect(openSocialToken(read.accessToken)).toBe("EAAG-second");
    const damaged = Buffer.from(first.slice(5), "base64");
    damaged[damaged.length - 1] ^= 1;
    expect(() => openSocialToken("enc1:" + damaged.toString("base64"))).toThrow();
  });

  it("refuses to store a token without the key", async () => {
    const key = process.env.SOCIAL_TOKEN_ENCRYPTION_KEY;
    delete process.env.SOCIAL_TOKEN_ENCRYPTION_KEY;
    await expect((async () => connect("u9", "1"))()).rejects.toThrow();
    process.env.SOCIAL_TOKEN_ENCRYPTION_KEY = key;
    expect(await Model.countDocuments({})).toBe(0);
  });

  it("data deletion removes that person's Meta data only, and the receipt page works", async () => {
    await connect("u1", "9001");
    await connect("u2", "9002");
    const obs = conn.collection("social_account_observations");
    await obs.insertMany([
      { profileId: "u1", source: "instagram" },
      { profileId: "u1", source: "youtube" },
      { profileId: "u2", source: "instagram" },
    ]);
    await conn.collection("collaboration_sync_status").insertOne({ userId: "u1", platforms: { Instagram: { a: 1 }, YouTube: { a: 1 } } });
    await conn.collection("collaboration_audits").insertOne({
      userId: "u1",
      platformsCollected: [
        { platform: "Instagram", method: "API", handle: "x", raw: { id: 1 }, engagementNote: "3.75%" },
        { platform: "YouTube", method: "API", handle: "y", raw: { id: 2 } },
      ],
    });

    const res = fakeRes();
    await controller.dataDeletion({ signed_request: signed("9001") }, res);
    expect(res.statusCode).toBe(200);
    expect(Object.keys(res.body).sort()).toEqual(["confirmation_code", "url"]);
    expect(await Model.distinct("userId")).toEqual(["u2"]);
    expect((await obs.find().toArray()).map((o) => `${o.profileId}:${o.source}`)).toEqual(["u1:youtube", "u2:instagram"]);
    const sync: any = await conn.collection("collaboration_sync_status").findOne({});
    expect(Object.keys(sync.platforms)).toEqual(["YouTube"]);
    const audit: any = await conn.collection("collaboration_audits").findOne({});
    expect(audit.platformsCollected).toEqual([
      { platform: "Instagram", method: "API", handle: "", raw: null, engagementNote: "", followers: null },
      { platform: "YouTube", method: "API", handle: "y", raw: { id: 2 } },
    ]);

    const page = fakeRes();
    await controller.status(res.body.confirmation_code, page);
    expect(page.statusCode).toBe(200);
    expect(page.body).toContain("Completed on");
    const unknown = fakeRes();
    await controller.status({ $ne: null }, unknown);
    expect(unknown.statusCode).toBe(404);
  });

  it("accepts Instagram login's own secret, and either of the account's ids, even as a bare number", async () => {
    process.env.INSTAGRAM_APP_SECRET = "ig-secret";
    const igId = "17841405793187218"; // longer than a JavaScript number can hold exactly
    await connect("u1", "55");
    await Model.updateOne({ userId: "u1" }, { $set: { instagramBusinessAccountId: igId } });
    const payload = b64(`{"algorithm":"HMAC-SHA256","user_id":${igId}}`);
    const signature = b64(createHmac("sha256", "ig-secret").update(payload).digest());
    const res = fakeRes();
    await controller.deauthorize({ signed_request: `${signature}.${payload}` }, res);
    expect(res.statusCode).toBe(200);
    expect(await Model.countDocuments({})).toBe(0);
    delete process.env.INSTAGRAM_APP_SECRET;
  });

  it("refuses unsigned or wrongly signed requests and removes nothing", async () => {
    await connect("u1", "9001");
    for (const signed_request of [undefined, "a.b", signed("9001", "wrong-secret")]) {
      for (const call of ["dataDeletion", "deauthorize"] as const) {
        const res = fakeRes();
        await controller[call]({ signed_request }, res);
        expect(res.statusCode).toBe(400);
      }
    }
    expect(await Model.countDocuments({})).toBe(1);
    const ok = fakeRes();
    await controller.deauthorize({ signed_request: signed("9001") }, ok);
    expect(ok.statusCode).toBe(200);
    expect(await Model.countDocuments({})).toBe(0);
  });
});
