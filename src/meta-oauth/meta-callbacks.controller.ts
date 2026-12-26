import { Body, Controller, Get, HttpCode, Logger, Post, Query, Res } from "@nestjs/common";
import { InjectConnection } from "@nestjs/mongoose";
import type { Response } from "express";
import type { Connection } from "mongoose";
import { randomBytes } from "crypto";
import { readMetaSignedRequest } from "../utils/meta-graph.util";
import { purgeMetaPlatformData } from "./meta-data-purge";

/** Receipts for Meta data-deletion requests: code and dates only, no person. */
export const META_DELETION_RECEIPTS = "meta_data_deletions";
const PUBLIC_API = "https://api.trendstarz.in/api";

/**
 * The two addresses Meta calls (App Dashboard → Facebook Login for Business → Settings,
 * and App settings → Basic). Instagram and Facebook Pages share that one login:
 *  - Deauthorize callback:       POST /api/meta/deauthorize
 *  - Data deletion request URL:  POST /api/meta/data-deletion
 * No login guard: Meta signs the request with our app's secret and an unsigned
 * one is refused. Answers are raw (not the {success,data} wrapper): Meta reads
 * `url` and `confirmation_code` at the top level.
 */
@Controller("meta")
export class MetaCallbacksController {
  private readonly logger = new Logger(MetaCallbacksController.name);

  constructor(@InjectConnection() private readonly connection: Connection) {}

  /** Connections and everything read through them, for one Meta person. */
  private async removeMetaPerson(metaUserId: string): Promise<number> {
    const connections = this.connection.collection("social_oauth_connections");
    const rows = await connections
      // Both platforms store the person's Facebook id; the Instagram id is an old fallback.
      .find({ $or: [{ metaUserId }, { platform: "instagram", instagramBusinessAccountId: metaUserId }] }, { projection: { userId: 1, platform: 1 } })
      .toArray();
    for (const row of rows as any[]) {
      await purgeMetaPlatformData(this.connection, String(row.userId), [row.platform]);
      await connections.deleteOne({ _id: row._id });
    }
    return rows.length;
  }

  /** Someone removed TrendStarz from their Facebook/Instagram settings. */
  @Post("deauthorize")
  @HttpCode(200)
  async deauthorize(@Body() body: any, @Res() res: Response) {
    const metaUserId = readMetaSignedRequest(body?.signed_request);
    if (!metaUserId) return res.status(400).json({ error: "invalid signed_request" });
    const removed = await this.removeMetaPerson(metaUserId);
    this.logger.log(`Meta deauthorize: ${removed} connection(s) removed`);
    return res.status(200).json({ ok: true });
  }

  /** Someone asked Meta to have their data deleted: done at once, with a receipt. */
  @Post("data-deletion")
  @HttpCode(200)
  async dataDeletion(@Body() body: any, @Res() res: Response) {
    const metaUserId = readMetaSignedRequest(body?.signed_request);
    if (!metaUserId) return res.status(400).json({ error: "invalid signed_request" });
    const removed = await this.removeMetaPerson(metaUserId);
    const code = randomBytes(12).toString("hex");
    await this.connection.collection(META_DELETION_RECEIPTS).insertOne({ code, completedAt: new Date() });
    this.logger.log(`Meta data deletion: ${removed} connection(s) removed`);
    return res
      .status(200)
      .json({ url: `${PUBLIC_API}/meta/data-deletion/status?code=${code}`, confirmation_code: code });
  }

  /** The page Meta links the person to. */
  @Get("data-deletion/status")
  async status(@Query("code") code: unknown, @Res() res: Response) {
    const valid = typeof code === "string" && /^[0-9a-f]{24}$/.test(code);
    const receipt: any = valid
      ? await this.connection.collection(META_DELETION_RECEIPTS).findOne({ code })
      : null;
    const text = receipt
      ? `Completed on ${new Date(receipt.completedAt).toLocaleDateString("en-IN", { timeZone: "Asia/Kolkata", day: "numeric", month: "long", year: "numeric" })}. The Instagram/Facebook connection and the data TrendStarz read through it have been deleted. Confirmation code: ${code}. To delete your TrendStarz account as well, sign in and open Settings → Delete account.`
      : "We could not find this confirmation code. Please check the link, or write to support@trendstarz.in.";
    return res
      .status(receipt ? 200 : 404)
      .type("text/html")
      .send(
        `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>Data deletion — TrendStarz</title><body style="font:16px/1.6 system-ui;max-width:38rem;margin:3rem auto;padding:0 1rem"><h1 style="font-size:1.4rem">Data deletion request</h1><p>${text}</p></body></html>`,
      );
  }
}
