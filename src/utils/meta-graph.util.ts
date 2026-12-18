import { createHmac, timingSafeEqual } from "crypto";

/**
 * The one Meta Graph API version every call uses (Instagram, Facebook, WhatsApp).
 * Meta removes each version about two years after release (v21.0 on 21 Jan 2027),
 * so raise it here once a year: https://developers.facebook.com/docs/graph-api/changelog/
 */
export const META_GRAPH_VERSION = "v27.0";

/** WhatsApp can be pinned separately with WHATSAPP_API_VERSION. */
export function whatsAppApiVersion(): string {
  return String(process.env.WHATSAPP_API_VERSION || "").trim() || META_GRAPH_VERSION;
}

function sameBytes(a: Buffer, b: Buffer): boolean {
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Webhook check: X-Hub-Signature-256 = "sha256=" + HMAC of the exact body bytes with the app secret. */
export function metaWebhookSignatureValid(rawBody: unknown, header: unknown): boolean {
  const secret = String(process.env.META_APP_SECRET || "").trim();
  const match = /^sha256=([0-9a-f]{64})$/i.exec(String(header || "").trim());
  if (!secret || !match || !Buffer.isBuffer(rawBody) || !rawBody.length) return false;
  return sameBytes(createHmac("sha256", secret).update(rawBody).digest(), Buffer.from(match[1], "hex"));
}

/**
 * Reads Meta's `signed_request` ("<signature>.<payload>", both base64url), sent when
 * someone removes our app or asks for their data to be deleted. Returns their
 * app-scoped Meta user id, or null when it isn't genuinely from Meta. Our Meta app
 * has two secrets (the app's, and Instagram login's own) and Meta doesn't document
 * which one signs for Instagram, so either is accepted.
 */
export function readMetaSignedRequest(signedRequest: unknown): string | null {
  if (typeof signedRequest !== "string") return null;
  const dot = signedRequest.indexOf(".");
  if (dot < 1) return null;
  const payload = signedRequest.slice(dot + 1);
  const signature = Buffer.from(signedRequest.slice(0, dot), "base64url");
  const genuine = [process.env.META_APP_SECRET, process.env.INSTAGRAM_APP_SECRET]
    .map((s) => String(s || "").trim())
    .some((s) => !!s && sameBytes(createHmac("sha256", s).update(payload).digest(), signature));
  if (!genuine) return null;
  try {
    // Instagram ids are longer than JavaScript numbers can hold: keep an unquoted one as text.
    const json = Buffer.from(payload, "base64url").toString("utf8");
    const data = JSON.parse(json.replace(/("user_id"\s*:\s*)(\d+)/, '$1"$2"'));
    if (String(data?.algorithm || "").toUpperCase() !== "HMAC-SHA256") return null;
    const id = String(data?.user_id || "");
    return /^\d{1,40}$/.test(id) ? id : null;
  } catch {
    return null;
  }
}
