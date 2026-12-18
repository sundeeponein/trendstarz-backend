import {
  Body,
  Controller,
  Get,
  Headers,
  Logger,
  Post,
  Query,
  Res,
} from "@nestjs/common";
import type { Response } from "express";
import { metaWebhookSignatureValid } from "../utils/meta-graph.util";

/**
 * Meta requires the GET verification challenge to be echoed back as a raw
 * text body (not wrapped by the global ResponseInterceptor), hence @Res().
 */
@Controller("webhooks/whatsapp")
export class WhatsAppWebhookController {
  private readonly logger = new Logger(WhatsAppWebhookController.name);

  @Get()
  verify(@Query() query: Record<string, string>, @Res() res: Response) {
    const mode = query["hub.mode"];
    const token = query["hub.verify_token"];
    const challenge = query["hub.challenge"];

    // An unset verify token must never match a request that omits the token.
    const expected = process.env.WHATSAPP_VERIFY_TOKEN;
    if (mode === "subscribe" && expected && token === expected) {
      return res.status(200).type("text/plain").send(String(challenge ?? ""));
    }
    this.logger.warn(`WhatsApp webhook verification failed: mode=${mode}`);
    return res.status(403).send("Forbidden");
  }

  @Post()
  receive(
    @Body() rawBody: unknown,
    @Headers("x-hub-signature-256") signature: string | undefined,
    @Res() res: Response,
  ) {
    // Anyone can post here: only a body signed with our app secret is from Meta.
    // main.ts keeps the exact bytes (express.raw) for this check.
    if (!metaWebhookSignatureValid(rawBody, signature)) {
      this.logger.warn("WhatsApp webhook refused: missing or wrong signature");
      return res.status(403).send("Forbidden");
    }
    // Meta requires a fast 200 ack; message handling can be added here later.
    // Log what kind of event it was, never its content (phone numbers, texts).
    this.logger.log(`WhatsApp webhook event received: ${describeWhatsAppEvent(rawBody as Buffer)}`);
    return res.status(200).send("EVENT_RECEIVED");
  }
}

/** "2 statuses, 1 messages" — counts only. */
export function describeWhatsAppEvent(rawBody: Buffer): string {
  try {
    const counts: Record<string, number> = {};
    for (const entry of JSON.parse(rawBody.toString("utf8"))?.entry || []) {
      for (const change of entry?.changes || []) {
        for (const kind of ["statuses", "messages"]) {
          const n = change?.value?.[kind]?.length || 0;
          if (n) counts[kind] = (counts[kind] || 0) + n;
        }
      }
    }
    return Object.entries(counts).map(([k, n]) => `${n} ${k}`).join(", ") || "other";
  } catch {
    return "unreadable";
  }
}

/**
 * Redirect target for Meta's Embedded Signup OAuth flow. Currently a stub:
 * it accepts the redirect so the config can be saved in the Meta dashboard,
 * but does not yet exchange `code` for a WABA access token — that requires
 * META_APP_ID / META_APP_SECRET (not yet configured) and a storage decision
 * for the resulting WABA id / phone number id.
 */
@Controller("whatsapp/embedded-signup")
export class WhatsAppEmbeddedSignupController {
  private readonly logger = new Logger(WhatsAppEmbeddedSignupController.name);

  @Get("callback")
  callback(@Query() query: Record<string, string>, @Res() res: Response) {
    const { code, state, error, error_description } = query;

    if (error) {
      this.logger.warn(
        `Embedded signup OAuth denied/cancelled: ${error} - ${error_description}`,
      );
      return res.status(200).send("WhatsApp signup was cancelled.");
    }

    if (!code) {
      return res.status(400).send("Missing authorization code");
    }

    this.logger.log(`Embedded signup callback received code (state=${state})`);
    // TODO: exchange `code` for a business access token via the Graph API
    // and persist the resulting WABA id / phone number id once wired up.
    return res
      .status(200)
      .send("WhatsApp signup received. You can close this window.");
  }
}
