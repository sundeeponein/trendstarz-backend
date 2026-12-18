// Polyfill global `crypto` for Node.js < 19 (e.g. Node 18 on Railway)
import { webcrypto } from "node:crypto";
if (!globalThis.crypto) {
  Object.defineProperty(globalThis, "crypto", { value: webcrypto });
}

import { NestFactory } from "@nestjs/core";
import { ExpressAdapter } from "@nestjs/platform-express";
import express from "express";
import { trustProxyHops } from "./utils/trust-proxy.util";
import { scheduledJobsEnabled } from "./utils/single-instance";
import { AppModule } from "./app.module";
import { ResponseInterceptor } from "./response.interceptor";
import { ServerErrorFilter } from "./utils/server-error.filter";
import { ValidationPipe } from "@nestjs/common";
import * as dotenv from "dotenv";
import helmet from "helmet";
dotenv.config();
import * as path from 'path';
import { RejectOperatorKeysInterceptor } from "./utils/reject-operator-keys.interceptor";
// Removed manual mongoose connection logic. Use only MongooseModule.forRoot in AppModule.

async function bootstrap() {
  // MongoDB connection disabled for test deployment
  function logMemory(stage: string) {
    const mem = process.memoryUsage();
    console.log(
      `[MEMORY][${stage}] rss: ${(mem.rss / 1024 / 1024).toFixed(2)}MB heapUsed: ${(mem.heapUsed / 1024 / 1024).toFixed(2)}MB heapTotal: ${(mem.heapTotal / 1024 / 1024).toFixed(2)}MB`,
    );
  }

  const server = express();
  // Railway (and any CDN) sits in front of the app: without this every request looks
  // like it comes from the proxy, so per-IP rate limits (login 5/min, general 60/min)
  // would be shared by ALL users. Trust exactly the proxy hops we have (default 1:
  // Railway's edge) so req.ip is the visitor's address and can't be spoofed by a
  // client-sent X-Forwarded-For. Set TRUST_PROXY_HOPS=2 if a CDN (e.g. Cloudflare)
  // is added in front of Railway.
  server.set("trust proxy", trustProxyHops(process.env.TRUST_PROXY_HOPS));
  // Keep exact payload bytes for webhook signature verification.
  server.use(
    "/api/campaign-transactions/webhooks/razorpayx",
    express.raw({ type: "application/json" }),
  );
  // Razorpay payment webhook (payment.captured / order.paid) — same reason.
  server.use("/api/razorpay/webhook", express.raw({ type: "application/json" }));
  // WhatsApp events from Meta (X-Hub-Signature-256) — same reason.
  server.use("/api/webhooks/whatsapp", express.raw({ type: "application/json" }));
  const app = await NestFactory.create(AppModule, new ExpressAdapter(server));
  logMemory("after NestFactory.create");

  // Restrict CORS to trusted origins (configurable via environment variable).
  // Must be registered before the static /assets middleware below — express.static
  // terminates matching requests itself, so any middleware registered after it
  // never runs for those requests and would never get CORS headers attached.
  const corsOrigins = (
    process.env.CORS_ORIGINS ||
    "https://trendstarz.in,https://www.trendstarz.in,http://localhost:4200,http://127.0.0.1:4200"
  )
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

  app.enableCors({
    origin: (
      origin: string | undefined,
      callback: (err: Error | null, allow?: boolean) => void,
    ) => {
      // Allow requests with no origin (like mobile apps, curl, etc.)
      if (!origin) return callback(null, true);
      // Other sites: answer without CORS headers so the browser blocks them. Not an
      // error: throwing here turned every bot or foreign page into a 500 "server error".
      return callback(null, corsOrigins.includes(origin));
    },
    credentials: true,
  });

  // Serve static files for local image uploads from backend/assets
  server.use('/assets', express.static(path.resolve(process.cwd(), 'assets')));

  // Set global API prefix for all routes
  app.setGlobalPrefix("api");

  // Refuse `$`-prefixed keys in bodies/queries (Mongo operator injection) — see the interceptor.
  // Standardize API responses
  app.useGlobalInterceptors(
    new RejectOperatorKeysInterceptor(),
    new ResponseInterceptor(),
  );

  // Record server errors (5xx) for Data health; responses stay Nest's defaults.
  app.useGlobalFilters(new ServerErrorFilter(app.getHttpAdapter()));

  // Validate and strip unknown fields from all request bodies globally.
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true, // Strip properties not in the DTO
      forbidNonWhitelisted: false, // Don't hard-reject (untyped bodies on other endpoints still pass)
      transform: true, // Auto-transform primitives (e.g., @Transform decorators in DTOs)
    }),
  );

  // Security headers
  app.use(helmet());

  logMemory("before app.listen");
  const port = process.env.PORT || 3000;
  await app.listen(port, "0.0.0.0");
  logMemory("after app.listen");
  console.log(`🚀 Server started on port ${port}`);
  const dbName = String(process.env.MONGODB_URI || "").split("?")[0].split("/").pop() || "";
  if (!scheduledJobsEnabled() && /prod/i.test(dbName)) {
    console.warn(
      `⚠️  This is not the production deploy, but it is connected to the LIVE database "${dbName}". ` +
        "Scheduled jobs are off; anything you do here (sign-ups, payments, admin actions) changes live data.",
    );
  }

  // Periodic memory logging every 10 seconds
  setInterval(() => {
    logMemory("interval");
  }, 10000);
}

void bootstrap();
