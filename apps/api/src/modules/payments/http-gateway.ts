import type { PaymentGateway, RemotePayment } from "./gateway";

/**
 * PaymentGateway adapter that talks to a provider over HTTP (in this repo: the standalone
 * mock-gateway service from @busflow/loadtest, which behaves like Stripe/Razorpay: idempotent
 * orders and refunds, signed webhooks that arrive late, twice, or out of order).
 *
 * It exists for two reasons. (1) It proves the PaymentGateway seam (ADR 0010): booking, webhook
 * and refund code did not change to support a network provider. (2) With the in-process
 * MockGateway the API process and the worker process each had their OWN memory, so "refunded
 * exactly once" could not be observed across processes. A single external ledger can.
 *
 * Failure policy: any network error, timeout, or 5xx throws. Callers already treat a throwing
 * gateway as "unavailable, retry later" (startPayment -> 503, settleRefund -> stays REFUND_PENDING),
 * so this adapter adds no retry loop of its own: retries live in ONE place, the sweeper.
 */
export class HttpGateway implements PaymentGateway {
  readonly name = "http";

  constructor(
    private readonly baseUrl: string,
    private readonly timeoutMs: number,
  ) {}

  async createOrder(input: { amount: number; currency: string; receipt: string; idempotencyKey: string }): Promise<{ orderId: string }> {
    const body = await this.post<{ orderId: string }>("/orders", input.idempotencyKey, {
      amount: input.amount,
      currency: input.currency,
      receipt: input.receipt,
    });
    return { orderId: body.orderId };
  }

  async refund(input: { paymentId: string; amount: number; idempotencyKey: string }): Promise<{ refundId: string }> {
    const body = await this.post<{ refundId: string }>("/refunds", input.idempotencyKey, { paymentId: input.paymentId, amount: input.amount });
    return { refundId: body.refundId };
  }

  async fetchOrderPayments(orderId: string): Promise<RemotePayment[]> {
    const res = await fetch(`${this.baseUrl}/orders/${encodeURIComponent(orderId)}/payments`, { signal: AbortSignal.timeout(this.timeoutMs) });
    if (!res.ok) throw new Error(`gateway /orders/:id/payments -> HTTP ${res.status}`);
    return ((await res.json()) as { payments: RemotePayment[] }).payments;
  }

  private async post<T>(path: string, idempotencyKey: string, payload: unknown): Promise<T> {
    const res = await fetch(`${this.baseUrl}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", "idempotency-key": idempotencyKey },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (!res.ok) throw new Error(`gateway ${path} -> HTTP ${res.status}`);
    return (await res.json()) as T;
  }
}
