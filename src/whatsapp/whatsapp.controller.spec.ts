import { createHmac } from "crypto";
import { describeWhatsAppEvent, WhatsAppWebhookController } from "./whatsapp.controller";

function fakeRes() {
  const res: any = { statusCode: 0, body: undefined };
  res.status = (c: number) => ((res.statusCode = c), res);
  res.type = () => res;
  res.send = (b: any) => ((res.body = b), res);
  return res;
}

describe("WhatsApp webhook verification", () => {
  const controller = new (WhatsAppWebhookController as any)();
  const original = process.env.WHATSAPP_VERIFY_TOKEN;
  afterEach(() => {
    if (original === undefined) delete process.env.WHATSAPP_VERIFY_TOKEN;
    else process.env.WHATSAPP_VERIFY_TOKEN = original;
  });

  it("refuses everything when no verify token is configured (even a request with no token)", () => {
    delete process.env.WHATSAPP_VERIFY_TOKEN;
    const res = fakeRes();
    controller.verify({ "hub.mode": "subscribe", "hub.challenge": "<script>x</script>" }, res);
    expect(res.statusCode).toBe(403);
  });

  it("echoes the challenge only for the right token", () => {
    process.env.WHATSAPP_VERIFY_TOKEN = "s3cret";
    const wrong = fakeRes();
    controller.verify({ "hub.mode": "subscribe", "hub.verify_token": "nope", "hub.challenge": "1" }, wrong);
    expect(wrong.statusCode).toBe(403);
    const right = fakeRes();
    controller.verify({ "hub.mode": "subscribe", "hub.verify_token": "s3cret", "hub.challenge": "123" }, right);
    expect(right.statusCode).toBe(200);
    expect(right.body).toBe("123");
  });
});

describe("WhatsApp webhook events", () => {
  const controller = new (WhatsAppWebhookController as any)();
  const original = process.env.META_APP_SECRET;
  const body = Buffer.from(
    JSON.stringify({ entry: [{ changes: [{ value: { messages: [{ from: "919876543210", text: "hi" }], statuses: [{}, {}] } }] }] }),
  );
  const sign = (b: Buffer, secret = "app-secret") => `sha256=${createHmac("sha256", secret).update(b).digest("hex")}`;
  const post = (b: unknown, header?: string) => {
    const res = fakeRes();
    controller.receive(b, header, res);
    return res.statusCode;
  };
  beforeEach(() => (process.env.META_APP_SECRET = "app-secret"));
  afterAll(() => {
    if (original === undefined) delete process.env.META_APP_SECRET;
    else process.env.META_APP_SECRET = original;
  });

  it("accepts only a body signed by Meta", () => {
    expect(post(body, sign(body))).toBe(200);
    expect(post(body)).toBe(403);
    expect(post(body, sign(body, "wrong"))).toBe(403);
    expect(post(Buffer.concat([body, Buffer.from(" ")]), sign(body))).toBe(403);
    expect(post({ parsed: "json" }, sign(body))).toBe(403);
    delete process.env.META_APP_SECRET;
    expect(post(body, sign(body, ""))).toBe(403);
  });

  it("describes events without phone numbers or message text", () => {
    expect(describeWhatsAppEvent(body)).toBe("2 statuses, 1 messages");
    expect(describeWhatsAppEvent(Buffer.from("nope"))).toBe("unreadable");
  });
});
