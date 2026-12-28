import { Model } from "mongoose";
import type { WhatsAppService } from "./whatsapp.service";
import { claimInviteWhatsApp, releaseInviteWhatsApp } from "./invite-whatsapp-log";
import {
  campaignCompletedHostParams,
  creatorInviteLink,
  hostCampaignsLink,
  payoutSentParams,
} from "./whatsapp-templates";

/**
 * The two "end of campaign" WhatsApp messages (2026-12-28):
 *  - campaign_payout_sent → the creator, when their payout is marked paid
 *  - campaign_completed_host → the host, when a creator's part is completed
 *
 * Each goes out at most once per invite (invite.whatsappLog "payment" /
 * "completedHost"). The send is claimed first, so a redelivered RazorpayX
 * webhook or two completion paths at once can't send it twice; a send that
 * doesn't go out (no verified mobile, template off, opted out) gives the claim
 * back. Best-effort: never throws, never blocks the payout or completion.
 */
export interface CampaignWhatsAppDeps {
  whatsAppService?: WhatsAppService | null;
  inviteModel: Model<any>;
  campaignModel: Model<any>;
  brandModel: Model<any>;
  influencerModel: Model<any>;
  photographerModel: Model<any>;
}

/** The creator's payout (paise) as "₹980" / "₹980.50". */
export function payoutAmountText(paise: unknown): string {
  const rupees = Number(paise || 0) / 100;
  return `₹${rupees.toLocaleString("en-IN", {
    minimumFractionDigits: rupees % 1 ? 2 : 0,
    maximumFractionDigits: 2,
  })}`;
}

function creatorRole(role: unknown): "influencer" | "photographer" {
  return String(role || "").toLowerCase() === "photographer" ? "photographer" : "influencer";
}

function hostModel(deps: CampaignWhatsAppDeps, ownerType: unknown): Model<any> {
  const t = String(ownerType || "").toLowerCase();
  if (t === "photographer" || t === "videographer") return deps.photographerModel;
  if (t === "influencer") return deps.influencerModel;
  return deps.brandModel;
}

async function sendOnce(
  deps: CampaignWhatsAppDeps,
  inviteId: string,
  type: "payment" | "completedHost",
  send: () => Promise<{ sent: boolean } | undefined | null>,
): Promise<boolean> {
  const at = new Date();
  if (!(await claimInviteWhatsApp(deps.inviteModel, inviteId, type, "auto", at))) return false;
  let sent = false;
  try {
    sent = Boolean((await send())?.sent);
  } catch {
    sent = false;
  }
  if (!sent) await releaseInviteWhatsApp(deps.inviteModel, inviteId, type, at);
  return sent;
}

/** campaign_payout_sent to the creator. `tx` is the paid CampaignTransaction. */
export async function sendPayoutSentWhatsApp(deps: CampaignWhatsAppDeps, tx: any): Promise<boolean> {
  try {
    if (!deps.whatsAppService || !tx?.inviteId || tx.payoutStatus !== "paid") return false;
    // Cancellation compensation is paid on a withdrawn collaboration — not a campaign payout.
    if (Number(tx?.compensation?.amount || 0) > 0) return false;
    const inviteId = String(tx.inviteId);
    const invite: any = await deps.inviteModel
      .findById(inviteId)
      .select("influencerId recipientRole campaignId")
      .lean();
    if (!invite?.influencerId) return false;
    const role = creatorRole(invite.recipientRole);
    const [creator, campaign]: any[] = await Promise.all([
      (role === "photographer" ? deps.photographerModel : deps.influencerModel)
        .findById(invite.influencerId)
        .select("name username phoneNumber isMobileVerified")
        .lean(),
      deps.campaignModel.findById(tx.campaignId || invite.campaignId).select("title").lean(),
    ]);
    if (!creator) return false;
    return await sendOnce(deps, inviteId, "payment", () =>
      deps.whatsAppService!.sendToUser(String(invite.influencerId), creator.phoneNumber, creator.isMobileVerified, {
        name: "campaign_payout_sent",
        bodyParams: payoutSentParams({
          creatorName: creator.name || creator.username || "there",
          amount: payoutAmountText(tx.recipientPayout),
          campaignTitle: campaign?.title || "your campaign",
          payoutReference: tx.payoutUtr || tx.payoutTransferId || "",
          inviteUrl: creatorInviteLink(role, inviteId),
        }),
      }),
    );
  } catch {
    return false;
  }
}

/** campaign_completed_host to the campaign's host, for one completed invite. */
export async function sendCampaignCompletedHostWhatsApp(
  deps: CampaignWhatsAppDeps,
  inviteIdValue: unknown,
): Promise<boolean> {
  try {
    const inviteId = String(inviteIdValue || "").trim();
    if (!deps.whatsAppService || !inviteId) return false;
    const invite: any = await deps.inviteModel
      .findById(inviteId)
      .select("status brandId influencerId recipientRole campaignId")
      .lean();
    if (!invite || !["completed", "approved"].includes(String(invite.status))) return false;
    const campaign: any = await deps.campaignModel.findById(invite.campaignId).select("title ownerType").lean();
    const role = creatorRole(invite.recipientRole);
    const [host, creator]: any[] = await Promise.all([
      invite.brandId
        ? hostModel(deps, campaign?.ownerType)
            .findById(invite.brandId)
            .select("name brandName contactPersonName username phoneNumber isMobileVerified")
            .lean()
        : null,
      invite.influencerId
        ? (role === "photographer" ? deps.photographerModel : deps.influencerModel)
            .findById(invite.influencerId)
            .select("name username")
            .lean()
        : null,
    ]);
    if (!host) return false;
    return await sendOnce(deps, inviteId, "completedHost", () =>
      deps.whatsAppService!.sendToUser(String(invite.brandId), host.phoneNumber, host.isMobileVerified, {
        name: "campaign_completed_host",
        bodyParams: campaignCompletedHostParams({
          hostName: host.brandName || host.name || host.contactPersonName || host.username || "there",
          campaignTitle: campaign?.title || "your campaign",
          creatorName: creator?.name || creator?.username || "the creator",
          campaignsUrl: hostCampaignsLink(),
        }),
      }),
    );
  } catch {
    return false;
  }
}
