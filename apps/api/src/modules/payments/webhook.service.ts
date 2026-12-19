import { createHash } from "node:crypto";
import { ERROR_CODES, paymentWebhookSchema } from "@busflow/shared";
import type { Logger } from "@busflow/observability";
import { PaymentModel, WebhookEventModel } from "../../db/models";
import { AppError, badRequest } from "../../errors";
import type { BookingService } from "../bookings/booking.service";
import { verifySignature } from "./signature";

/**
 * Receives payment-gateway webhooks. Gateways deliver AT LEAST ONCE (retries, duplicates, out of
 * order), so the handler is built on three rules:
 *  1. AUTHENTICATE first: HMAC over the raw bytes, constant-time compare. Nothing is parsed or
 *     stored for an unsigned request.
 *  2. DEDUPE by event id with a unique index. An event is only marked processed AFTER its effects
 *     committed, so a crash (or a deliberate 409) leaves it eligible for the gateway's retry.
 *  3. Every effect is itself idempotent (CAS state changes, conditional seat updates, refunds
 *     keyed by payment id), so even two deliveries of one event racing each other are safe.
 */
export class WebhookService {
  constructor(
    private readonly log: Logger,
    private readonly bookings: BookingService,
    private readonly secret: string,
  ) {}

  async handle(rawBody: Buffer | undefined, signature: string | undefined): Promise<{ outcome: string; duplicate: boolean }> {
    if (!rawBody || !verifySignature(this.secret, rawBody, signature)) {
      throw new AppError(401, ERROR_CODES.WEBHOOK_SIGNATURE_INVALID, "Invalid webhook signature");
    }
    let json: unknown;
    try {
      json = JSON.parse(rawBody.toString("utf8"));
    } catch {
      throw badRequest("Webhook body is not valid JSON");
    }
    const parsed = paymentWebhookSchema.safeParse(json);
    if (!parsed.success) throw badRequest("Webhook payload is invalid", parsed.error.issues);
    const event = parsed.data;

    const payloadHash = createHash("sha256").update(rawBody).digest("hex");
    try {
      await WebhookEventModel.create({ gatewayEventId: event.id, type: event.type, payloadHash, receivedAt: new Date() });
    } catch (err) {
      if ((err as { code?: number }).code !== 11000) throw err;
      const seen = await WebhookEventModel.findOneAndUpdate({ gatewayEventId: event.id }, { $inc: { attempts: 1 } }, { new: true }).lean();
      if (seen?.processedAt) {
        if (seen.payloadHash !== payloadHash) this.log.warn({ eventId: event.id }, "webhook id replayed with a different payload; ignoring");
        return { outcome: seen.outcome ?? "duplicate", duplicate: true };
      }
      // seen but never finished (crash or retryable failure): process it again
    }

    const payment = await PaymentModel.findOne({ gatewayOrderId: event.data.orderId }).lean();
    let outcome: string;
    if (!payment) {
      outcome = "unknown_order"; // acknowledge: retrying cannot make an unknown order known
      this.log.warn({ eventId: event.id, orderId: event.data.orderId }, "webhook for unknown order");
    } else if (event.type === "payment.captured") {
      outcome = await this.bookings.applyCapture(payment._id, event.data);
    } else {
      outcome = await this.bookings.applyFailure(payment._id);
    }

    await WebhookEventModel.updateOne({ gatewayEventId: event.id }, { $set: { processedAt: new Date(), outcome } });
    this.log.info({ eventId: event.id, type: event.type, outcome }, "webhook processed");
    return { outcome, duplicate: false };
  }
}
