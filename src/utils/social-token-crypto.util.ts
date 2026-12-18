import { createCipheriv, createDecipheriv, randomBytes } from "crypto";

/**
 * Instagram/Facebook access tokens are encrypted before they are stored
 * (AES-256-GCM), so a copy of the database can't be used to read a creator's
 * account. Key: SOCIAL_TOKEN_ENCRYPTION_KEY (openssl rand -hex 32). Without it
 * connecting stays off (MetaOAuthService.isConfigured). Changing the key makes
 * the saved connections unreadable: those creators must connect again.
 */
const PREFIX = "enc1:";

export function socialTokenKeyReady(): boolean {
  return /^[0-9a-f]{64}$/i.test(String(process.env.SOCIAL_TOKEN_ENCRYPTION_KEY || "").trim());
}

function key(): Buffer {
  if (!socialTokenKeyReady()) {
    throw new Error("SOCIAL_TOKEN_ENCRYPTION_KEY must be 64 hex characters (openssl rand -hex 32).");
  }
  return Buffer.from(String(process.env.SOCIAL_TOKEN_ENCRYPTION_KEY).trim(), "hex");
}

export function isSealedToken(value: unknown): value is string {
  return typeof value === "string" && value.startsWith(PREFIX);
}

/** Plain token → what is stored. Already-encrypted values pass through unchanged. */
export function sealSocialToken(token: unknown): any {
  if (typeof token !== "string" || !token || isSealedToken(token)) return token;
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key(), iv);
  const body = Buffer.concat([cipher.update(token, "utf8"), cipher.final()]);
  return PREFIX + Buffer.concat([iv, cipher.getAuthTag(), body]).toString("base64");
}

/** Stored value → plain token for a Meta call. A fresh, not-yet-stored token passes through. */
export function openSocialToken(value: string): string {
  if (!isSealedToken(value)) return value;
  const buf = Buffer.from(value.slice(PREFIX.length), "base64");
  const decipher = createDecipheriv("aes-256-gcm", key(), buf.subarray(0, 12));
  decipher.setAuthTag(buf.subarray(12, 28));
  return Buffer.concat([decipher.update(buf.subarray(28)), decipher.final()]).toString("utf8");
}
