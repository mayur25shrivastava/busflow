/**
 * The seam between the booking logic and whichever payment provider is configured. The booking
 * service depends only on this interface, so a real provider (Razorpay, Stripe) is an adapter
 * that implements it, with no change to booking, webhook or refund code (ADR 0010).
 *
 * Payment CAPTURE is not part of the interface on purpose: the customer pays the provider
 * directly (in their checkout UI) and we learn about it from a signed webhook.
 */
export interface PaymentGateway {
  readonly name: string;

  /**
   * Create a payable order. `receipt` is our reference (the booking id); amounts are in paise.
   * Idempotent on `idempotencyKey` (Stripe-style): two racing calls for one booking get the SAME
   * order, so concurrent "pay" requests never create two payable orders.
   */
  createOrder(input: { amount: number; currency: string; receipt: string; idempotencyKey: string }): Promise<{ orderId: string }>;

  /**
   * Refund (part of) a captured payment. MUST be idempotent on `idempotencyKey`: calling it
   * again with the same key returns the same refund and never refunds twice. We rely on this
   * because refunds are retried after crashes and timeouts.
   */
  refund(input: { paymentId: string; amount: number; idempotencyKey: string }): Promise<{ refundId: string }>;

  /**
   * Ask the provider what payments exist for an order (Stripe: list PaymentIntents / Razorpay: fetch
   * order payments). Webhooks are at-least-once but NOT guaranteed: a provider gives up after N tries,
   * or we were down for longer than it kept trying. Reconciliation (BookingService.reconcilePayments)
   * uses this to find money we were never told about.
   */
  fetchOrderPayments(orderId: string): Promise<RemotePayment[]>;
}

export interface RemotePayment {
  paymentId: string;
  status: "captured" | "failed";
  amount: number;
  currency: string;
}
