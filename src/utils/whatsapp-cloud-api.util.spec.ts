import axios from "axios";
import { createHmac } from "crypto";
import { sendWhatsAppTemplateMessage, whatsAppProofParams } from "./whatsapp-cloud-api.util";

jest.mock("axios");
const mockedPost = axios.post as jest.Mock;

const ENV_KEYS = ["META_APP_SECRET", "WHATSAPP_CLOUD_API_TOKEN", "WHATSAPP_PHONE_NUMBER_ID"] as const;

describe("WhatsApp appsecret_proof", () => {
  const saved: Record<string, string | undefined> = {};
  beforeEach(() => {
    for (const k of ENV_KEYS) saved[k] = process.env[k];
    process.env.META_APP_SECRET = "app-secret";
    process.env.WHATSAPP_CLOUD_API_TOKEN = "wa-token";
    process.env.WHATSAPP_PHONE_NUMBER_ID = "12345";
    mockedPost.mockReset().mockResolvedValue({ data: { messages: [{ id: "m1" }] } });
  });
  afterEach(() => {
    for (const k of ENV_KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });

  const expected = createHmac("sha256", "app-secret").update("wa-token").digest("hex");

  it("is the HMAC-SHA256 of the token keyed with the app secret", () => {
    expect(whatsAppProofParams()).toEqual({ appsecret_proof: expected });
  });

  it("is empty when the app secret or token is missing", () => {
    delete process.env.META_APP_SECRET;
    expect(whatsAppProofParams()).toEqual({});
    process.env.META_APP_SECRET = "app-secret";
    expect(whatsAppProofParams("")).toEqual({});
  });

  it("is sent with every template message", async () => {
    await sendWhatsAppTemplateMessage({ to: "9876543210", templateName: "welcome_user", bodyParams: ["Priya"] });
    expect(mockedPost).toHaveBeenCalledTimes(1);
    const [url, payload, config] = mockedPost.mock.calls[0];
    expect(url).toContain("/12345/messages");
    expect(payload.to).toBe("919876543210");
    expect(config.params).toEqual({ appsecret_proof: expected });
    expect(config.headers.Authorization).toBe("Bearer wa-token");
  });

  it("still sends without a proof when no app secret is set", async () => {
    delete process.env.META_APP_SECRET;
    await sendWhatsAppTemplateMessage({ to: "9876543210", templateName: "welcome_user" });
    expect(mockedPost.mock.calls[0][2].params).toEqual({});
  });
});
