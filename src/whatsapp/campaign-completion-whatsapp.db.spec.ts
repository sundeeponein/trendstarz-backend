import { Types } from "mongoose";
import { DB_TEST_TIMEOUT_MS, startTestDb, TestDb } from "../testing/mongo-replset.fixture-spec";
import { CampaignInviteSchema } from "../database/schemas/campaign-invite.schema";
import {
  BrandSchema,
  CampaignSchema,
  InfluencerSchema,
  PhotographerSchema,
} from "../database/schemas/profile.schemas";
import {
  CampaignWhatsAppDeps,
  payoutAmountText,
  sendCampaignCompletedHostWhatsApp,
  sendPayoutSentWhatsApp,
} from "./campaign-completion-whatsapp";
import { claimInviteWhatsApp, recordManualInviteWhatsApp, releaseInviteWhatsApp } from "./invite-whatsapp-log";
import { whatsAppTemplateText } from "./whatsapp-templates";

jest.setTimeout(DB_TEST_TIMEOUT_MS);

describe("end-of-campaign WhatsApp: payout sent + campaign completed (real MongoDB)", () => {
  let db: TestDb;
  let deps: CampaignWhatsAppDeps;
  let send: jest.Mock;

  beforeAll(async () => {
    db = await startTestDb();
    deps = {
      inviteModel: db.conn.model("CampaignInvite", CampaignInviteSchema, "campaigninvites"),
      campaignModel: db.conn.model("Campaign", CampaignSchema, "campaigns"),
      brandModel: db.conn.model("Brand", BrandSchema, "brands"),
      influencerModel: db.conn.model("Influencer", InfluencerSchema, "influencers"),
      photographerModel: db.conn.model("Photographer", PhotographerSchema, "photographers"),
      whatsAppService: null,
    };
  });
  afterAll(async () => {
    await db.stop();
  });
  beforeEach(() => {
    send = jest.fn().mockResolvedValue({ sent: true });
    deps.whatsAppService = { sendToUser: send } as any;
  });

  const setup = async (opts: { status?: string; recipientRole?: string; ownerType?: string } = {}) => {
    const campaignId = new Types.ObjectId();
    const hostId = new Types.ObjectId();
    const creatorId = new Types.ObjectId();
    const inviteId = new Types.ObjectId();
    const photographer = opts.recipientRole === "photographer";
    await deps.campaignModel.collection.insertOne({
      _id: campaignId,
      title: "Diwali Glow",
      ownerType: opts.ownerType || "brand",
    });
    const hostModel = opts.ownerType === "photographer" ? deps.photographerModel : deps.brandModel;
    await hostModel.collection.insertOne({
      _id: hostId,
      email: `host-${hostId}@example.test`,
      username: `host${hostId}`,
      brandName: "Glow Co",
      name: "Studio Host",
      phoneNumber: "9876543210",
      isMobileVerified: true,
    });
    await (photographer ? deps.photographerModel : deps.influencerModel).collection.insertOne({
      _id: creatorId,
      email: `creator-${creatorId}@example.test`,
      username: `creator${creatorId}`,
      name: "Priya",
      phoneNumber: "9123456780",
      isMobileVerified: true,
    });
    await deps.inviteModel.collection.insertOne({
      _id: inviteId,
      campaignId: String(campaignId),
      brandId: String(hostId),
      influencerId: creatorId,
      recipientRole: opts.recipientRole || "influencer",
      status: opts.status || "completed",
    });
    return { campaignId, hostId, creatorId, inviteId };
  };

  const paidTx = (ids: any, extra: any = {}) => ({
    _id: new Types.ObjectId(),
    inviteId: ids.inviteId,
    campaignId: String(ids.campaignId),
    payoutStatus: "paid",
    recipientPayout: 98000,
    payoutUtr: "UTR123456",
    ...extra,
  });

  it("payout sent: sends the creator the template once, even when called twice (webhook redelivery)", async () => {
    const ids = await setup({ status: "approved" });
    const tx = paidTx(ids);
    const [a, b] = await Promise.all([sendPayoutSentWhatsApp(deps, tx), sendPayoutSentWhatsApp(deps, tx)]);
    expect([a, b].filter(Boolean)).toHaveLength(1);
    expect(await sendPayoutSentWhatsApp(deps, tx)).toBe(false);
    expect(send).toHaveBeenCalledTimes(1);

    const [userId, phone, verified, template] = send.mock.calls[0];
    expect(userId).toBe(String(ids.creatorId));
    expect(phone).toBe("9123456780");
    expect(verified).toBe(true);
    expect(template.name).toBe("campaign_payout_sent");
    expect(template.bodyParams).toEqual([
      "Priya",
      "₹980",
      "Diwali Glow",
      "UTR123456",
      `https://trendstarz.in/influencer-dashboard?invite=${ids.inviteId}`,
    ]);

    // Same slot as the admin's manual Payment button: it is now locked.
    expect(await recordManualInviteWhatsApp(deps.inviteModel, ids.inviteId, "payment")).toBe(false);
    const doc: any = await deps.inviteModel.findById(ids.inviteId).lean();
    expect(doc.whatsappLog.payment).toMatchObject({ count: 1, lastVia: "auto" });
  });

  it("payout sent: skipped after the admin already sent the Payment message by hand", async () => {
    const ids = await setup({ status: "approved" });
    expect(await recordManualInviteWhatsApp(deps.inviteModel, ids.inviteId, "payment")).toBe(true);
    expect(await sendPayoutSentWhatsApp(deps, paidTx(ids))).toBe(false);
    expect(send).not.toHaveBeenCalled();
  });

  it("payout sent: a send that doesn't go out gives the slot back, so the admin button stays open", async () => {
    const ids = await setup({ status: "approved" });
    send.mockResolvedValue({ sent: false, reason: "Template not enabled" });
    expect(await sendPayoutSentWhatsApp(deps, paidTx(ids))).toBe(false);
    const doc: any = await deps.inviteModel.findById(ids.inviteId).lean();
    expect(doc.whatsappLog?.payment).toBeUndefined();
    expect(await recordManualInviteWhatsApp(deps.inviteModel, ids.inviteId, "payment")).toBe(true);
  });

  it("payout sent: not for unpaid payouts, cancellation compensation, or without WhatsApp", async () => {
    const ids = await setup({ status: "approved" });
    expect(await sendPayoutSentWhatsApp(deps, paidTx(ids, { payoutStatus: "pending" }))).toBe(false);
    expect(await sendPayoutSentWhatsApp(deps, paidTx(ids, { compensation: { amount: 5000 } }))).toBe(false);
    deps.whatsAppService = null;
    expect(await sendPayoutSentWhatsApp(deps, paidTx(ids))).toBe(false);
    expect(send).not.toHaveBeenCalled();
  });

  it("payout sent: a photographer gets their own dashboard link; no UTR gets a hint", async () => {
    const ids = await setup({ status: "approved", recipientRole: "photographer" });
    await sendPayoutSentWhatsApp(deps, paidTx(ids, { payoutUtr: "", recipientPayout: 98050 }));
    const params = send.mock.calls[0][3].bodyParams;
    expect(params[1]).toBe("₹980.50");
    expect(params[3]).toBe("Shown in your TrendStarz dashboard");
    expect(params[4]).toBe(`https://trendstarz.in/photographer-dashboard?invite=${ids.inviteId}`);
  });

  it("campaign completed: sends the host the template once per invite", async () => {
    const ids = await setup();
    expect(await sendCampaignCompletedHostWhatsApp(deps, ids.inviteId)).toBe(true);
    expect(await sendCampaignCompletedHostWhatsApp(deps, ids.inviteId)).toBe(false);
    expect(send).toHaveBeenCalledTimes(1);
    const [userId, phone, , template] = send.mock.calls[0];
    expect(userId).toBe(String(ids.hostId));
    expect(phone).toBe("9876543210");
    expect(template).toEqual({
      name: "campaign_completed_host",
      bodyParams: ["Glow Co", "Diwali Glow", "Priya", "https://trendstarz.in/campaigns"],
    });
    expect(whatsAppTemplateText(template.name, template.bodyParams)).toBe(
      'Hi Glow Co, your campaign "Diwali Glow" with Priya is complete.\n\nLeave a review for the creator: https://trendstarz.in/campaigns\n\n– Team TrendStarz',
    );
  });

  it("campaign completed: finds a photographer host, and skips invites that aren't completed", async () => {
    const ids = await setup({ ownerType: "photographer" });
    expect(await sendCampaignCompletedHostWhatsApp(deps, ids.inviteId)).toBe(true);
    expect(send.mock.calls[0][3].bodyParams[0]).toBe("Glow Co");

    const pending = await setup({ status: "submitted" });
    expect(await sendCampaignCompletedHostWhatsApp(deps, pending.inviteId)).toBe(false);
    expect(await sendCampaignCompletedHostWhatsApp(deps, "")).toBe(false);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("release only undoes its own claim", async () => {
    const ids = await setup();
    const at = new Date("2026-12-28T10:00:00Z");
    expect(await claimInviteWhatsApp(deps.inviteModel, ids.inviteId, "completedHost", "auto", at)).toBe(true);
    await releaseInviteWhatsApp(deps.inviteModel, ids.inviteId, "completedHost", new Date("2026-12-28T11:00:00Z"));
    let doc: any = await deps.inviteModel.findById(ids.inviteId).lean();
    expect(doc.whatsappLog.completedHost.count).toBe(1);
    await releaseInviteWhatsApp(deps.inviteModel, ids.inviteId, "completedHost", at);
    doc = await deps.inviteModel.findById(ids.inviteId).lean();
    expect(doc.whatsappLog?.completedHost).toBeUndefined();
  });

  it("formats payout amounts in rupees", () => {
    expect(payoutAmountText(98000)).toBe("₹980");
    expect(payoutAmountText(12345678)).toBe("₹1,23,456.78");
    expect(payoutAmountText(null)).toBe("₹0");
  });
});
