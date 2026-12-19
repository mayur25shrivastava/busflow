import { randomBytes } from "node:crypto";
import type { PaymentWebhook } from "@busflow/shared";
import type { PaymentGateway, RemotePayment } from "./gateway";

/**
 * A stand-in payment provider with the same observable behaviour as a real one: orders, signed
 * webhooks (see signature.ts), idempotent refunds, and failure injection for tests and for the
 * chaos mode in Phase 6. It runs in-process; a separate mock-gateway service that delivers
 * delayed/duplicated webhooks over HTTP is planned for Phase 6.
 */
export class MockGateway implements PaymentGateway {
  readonly name = "mock";

  /** Every refund actually issued, keyed by idempotency key (so tests can count real refunds). */
  readonly refunds = new Map<string, { refundId: string; paymentId: string; amount: number }>();
  /** Total refund calls received, including idempotent repeats and injected failures. */
  refundCalls = 0;
  private readonly orders = new Map<string, string>(); // idempotencyKey -> orderId
  private failRefunds = 0;
  private failOrders = 0;

  async createOrder(input: {
    amount: number;
    currency: string;
    receipt: string;
    idempotencyKey: string;
  }): Promise<{ orderId: string }> {
    const existing = this.orders.get(input.idempotencyKey);
    if (existing) return { orderId: existing };
    if (this.failOrders > 0) {
      this.failOrders--;
      throw new Error("mock gateway: order creation unavailable");
    }
    if (!Number.isInteger(input.amount) || input.amount <= 0) throw new Error("mock gateway: invalid amount");
    const orderId = `order_${randomBytes(8).toString("hex")}`;
    this.orders.set(input.idempotencyKey, orderId);
    return { orderId };
  }

  async refund(input: { paymentId: string; amount: number; idempotencyKey: string }): Promise<{ refundId: string }> {
    this.refundCalls++;
    if (this.failRefunds > 0) {
      this.failRefunds--;
      throw new Error("mock gateway: refund unavailable");
    }
    const existing = this.refunds.get(input.idempotencyKey);
    if (existing) return { refundId: existing.refundId }; // idempotent: same key, same refund
    const refundId = `rfnd_${randomBytes(8).toString("hex")}`;
    this.refunds.set(input.idempotencyKey, { refundId, paymentId: input.paymentId, amount: input.amount });
    return { refundId };
  }

  /** What the provider "knows" per order; tests register payments here to simulate a webhook that never arrives. */
  readonly orderPayments = new Map<string, RemotePayment[]>();
  private failFetches = 0;

  async fetchOrderPayments(orderId: string): Promise<RemotePayment[]> {
    if (this.failFetches > 0) {
      this.failFetches--;
      throw new Error("mock gateway: fetch unavailable");
    }
    return [...(this.orderPayments.get(orderId) ?? [])];
  }

  /** The next `n` fetchOrderPayments calls fail. */
  failNextFetches(n: number): void {
    this.failFetches = n;
  }

  /** The next `n` refund calls fail (simulates a gateway outage). */
  failNextRefunds(n: number): void {
    this.failRefunds = n;
  }

  /** The next `n` order creations fail. */
  failNextOrders(n: number): void {
    this.failOrders = n;
  }

  /** Total money refunded so far, in paise. */
  totalRefunded(): number {
    return [...this.refunds.values()].reduce((sum, r) => sum + r.amount, 0);
  }
}

/** Build a webhook event the way the gateway would send it. */
export function buildWebhookEvent(input: {
  type: PaymentWebhook["type"];
  orderId: string;
  paymentId?: string;
  amount: number;
  currency?: string;
  id?: string;
}): PaymentWebhook {
  return {
    id: input.id ?? `evt_${randomBytes(8).toString("hex")}`,
    type: input.type,
    createdAt: new Date().toISOString(),
    data: {
      orderId: input.orderId,
      paymentId: input.paymentId ?? `pay_${randomBytes(8).toString("hex")}`,
      amount: input.amount,
      currency: input.currency ?? "INR",
    },
  };
}
