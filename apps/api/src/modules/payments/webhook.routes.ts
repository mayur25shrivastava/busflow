import { Router } from "express";
import { buildWebhookEvent, type MockGateway } from "./mock-gateway";
import { SIGNATURE_HEADER, signPayload } from "./signature";
import type { WebhookService } from "./webhook.service";

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      /** Exact bytes received; captured in app.ts because signatures are computed over them. */
      rawBody?: Buffer;
    }
  }
}

/** POST /webhooks/payments: called by the gateway, authenticated by signature (no JWT). */
export function webhookRoutes(webhooks: WebhookService): Router {
  const r = Router();
  r.post("/webhooks/payments", async (req, res) => {
    const { outcome, duplicate } = await webhooks.handle(req.rawBody, req.header(SIGNATURE_HEADER));
    res.status(200).json({ received: true, duplicate, outcome });
  });
  return r;
}

/**
 * DEV/TEST ONLY (never mounted in production): stands in for the customer's checkout page.
 * It builds the event the gateway would send, signs it, and feeds it through exactly the same
 * handler as a real webhook, so the whole verification path is exercised.
 */
export function devGatewayRoutes(webhooks: WebhookService, secret: string, _gateway: MockGateway): Router {
  const r = Router();
  r.post("/dev/mock-gateway/pay", async (req, res) => {
    const { orderId, amount, outcome = "captured" } = req.body as { orderId: string; amount: number; outcome?: "captured" | "failed" };
    const event = buildWebhookEvent({ type: outcome === "failed" ? "payment.failed" : "payment.captured", orderId, amount });
    const raw = Buffer.from(JSON.stringify(event));
    res.json(await webhooks.handle(raw, signPayload(secret, raw)));
  });
  return r;
}
