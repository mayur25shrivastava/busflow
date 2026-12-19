import { createHash, createHmac, randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { between, seededRng, sleep, type Rng } from "../rng";

/**
 * MOCK PAYMENT GATEWAY SERVICE
 *
 * A standalone HTTP service that behaves like Stripe/Razorpay as BusFlow sees them:
 *
 *   merchant -> gateway   POST /orders    (Idempotency-Key)   create a payable order
 *                         POST /refunds   (Idempotency-Key)   refund a captured payment
 *   customer -> gateway   POST /checkout/:orderId/pay         "I paid" (the load simulator plays the customer)
 *   gateway  -> merchant  POST <webhookUrl>                   signed events, AT LEAST ONCE
 *
 * The point of running it as its own service is that it can misbehave the way real gateways do,
 * on demand and reproducibly (seeded), via POST /chaos:
 *   - webhooks arrive late (delay range), very late (slow payers, after the hold expired), twice or more,
 *     and out of order (every copy has its own delay; a "flaky" payment sends failed THEN captured);
 *   - deliveries are lost (drop) or rejected (the merchant is down) and are retried with backoff;
 *   - a customer pays twice for one order (double pay) and someone sends forged / tampered events;
 *   - refunds fail before OR after taking effect (the nasty "timeout after commit"): idempotency keys make the retry safe.
 *
 * It keeps a ledger (GET /ledger) of every captured payment and every refund actually issued, which
 * the invariant checker treats as the source of truth for money.
 */

export interface ChaosConfig {
  /** Webhook delay for a normal payment, uniform in [min, max] ms. */
  delayMinMs: number;
  delayMaxMs: number;
  /** Probability that a payment is a "slow payer" whose webhook takes `slowDelayMs` (to land after the hold expired). */
  slowProb: number;
  slowDelayMs: number;
  /** Probability that an event is delivered more than once; extra copies = 1..maxExtraCopies, each with its own delay. */
  dupProb: number;
  maxExtraCopies: number;
  /** Probability that a delivery attempt is lost on the wire (never reaches the merchant). */
  dropProb: number;
  /** Probability that a customer's first attempt fails and a retry succeeds (events: failed, captured; delivered in any order). */
  flakyProb: number;
  /** Probability that a customer pays twice for the same order (two distinct payments). */
  doublePayProb: number;
  /** Probability that an extra forged/tampered event is sent per payment (must be rejected with 401). */
  forgeProb: number;
  /** Probability a refund request fails with 503 BEFORE any effect / AFTER recording the refund. */
  refundFailProb: number;
  refundAmbiguousProb: number;
  /** Probability that order creation fails with 503. */
  orderFailProb: number;
  /** Extra latency added to every merchant-facing call. */
  latencyMs: number;
}

export const CALM: ChaosConfig = {
  delayMinMs: 0, delayMaxMs: 50, slowProb: 0, slowDelayMs: 0, dupProb: 0, maxExtraCopies: 1, dropProb: 0,
  flakyProb: 0, doublePayProb: 0, forgeProb: 0, refundFailProb: 0, refundAmbiguousProb: 0, orderFailProb: 0, latencyMs: 0,
};

export interface GatewayOptions {
  port: number;
  /** Where signed webhooks go, e.g. http://127.0.0.1:4000/api/v1/webhooks/payments. */
  webhookUrl: string;
  /** Shared secret with the merchant (HMAC-SHA256 over the raw body). */
  webhookSecret: string;
  seed?: number;
  chaos?: Partial<ChaosConfig>;
  /** Retry schedule for failed deliveries: base * 2^n with jitter, capped, `maxAttempts` tries in total. */
  retryBaseMs?: number;
  retryCapMs?: number;
  maxAttempts?: number;
}

interface Order { orderId: string; amount: number; currency: string; receipt: string }
interface PaymentRec { paymentId: string; orderId: string; amount: number; currency: string; status: "captured" | "failed" }

export interface GatewayStats {
  ordersCreated: number;
  orderCalls: number;
  paymentsCaptured: number;
  paymentsFailed: number;
  eventsScheduled: number;
  deliveryAttempts: number;
  deliveriesAcked: number;
  duplicatesScheduled: number;
  dropped: number;
  retried: number;
  abandoned: number;
  forgedSent: number;
  forgedRejected: number;
  /** MUST stay 0: a forged event the merchant accepted. */
  forgedAccepted: number;
  refundCalls: number;
  refundsIssued: number;
  refundFailuresInjected: number;
  responses: Record<string, number>;
}

export class MockGateway {
  readonly stats: GatewayStats = {
    ordersCreated: 0, orderCalls: 0, paymentsCaptured: 0, paymentsFailed: 0, eventsScheduled: 0, deliveryAttempts: 0, deliveriesAcked: 0,
    duplicatesScheduled: 0, dropped: 0, retried: 0, abandoned: 0, forgedSent: 0, forgedRejected: 0, forgedAccepted: 0, refundCalls: 0,
    refundsIssued: 0, refundFailuresInjected: 0, responses: {},
  };
  chaos: ChaosConfig;
  private rng: Rng;
  /** Separate stream for decisions made while delivering (drop, backoff jitter): their timing depends on the network, so sharing one stream would make the scheduling decisions irreproducible. */
  private deliveryRng: Rng;
  private readonly ordersByKey = new Map<string, Order>();
  private readonly ordersById = new Map<string, Order>();
  private readonly payments = new Map<string, PaymentRec>();
  private readonly refundsByKey = new Map<string, { refundId: string; paymentId: string; amount: number }>();
  /** Deliveries scheduled or in flight (including retries): the "not drained yet" signal. */
  private pending = 0;
  private server?: Server;
  private readonly timers = new Set<NodeJS.Timeout>();
  private closed = false;

  constructor(private readonly opts: GatewayOptions) {
    this.chaos = { ...CALM, ...opts.chaos };
    this.rng = seededRng(opts.seed ?? 1);
    this.deliveryRng = seededRng((opts.seed ?? 1) + 7919);
  }

  /* ----------------------------- merchant-facing ----------------------------- */

  createOrder(key: string, body: { amount: number; currency: string; receipt: string }): Order | "fail" {
    this.stats.orderCalls++;
    const existing = this.ordersByKey.get(key);
    if (existing) return existing; // idempotent: same key, same order, even while "failing"
    if (this.rng() < this.chaos.orderFailProb) return "fail";
    const order: Order = { orderId: `order_${randomBytes(8).toString("hex")}`, amount: body.amount, currency: body.currency, receipt: body.receipt };
    this.ordersByKey.set(key, order);
    this.ordersById.set(order.orderId, order);
    this.stats.ordersCreated++;
    return order;
  }

  refund(key: string, body: { paymentId: string; amount: number }): { refundId: string } | "fail" | "bad_request" {
    this.stats.refundCalls++;
    const done = this.refundsByKey.get(key);
    if (done) return { refundId: done.refundId }; // idempotent replay
    if (this.rng() < this.chaos.refundFailProb) {
      this.stats.refundFailuresInjected++;
      return "fail"; // failed BEFORE taking effect
    }
    const pay = this.payments.get(body.paymentId);
    if (!pay || pay.status !== "captured" || !Number.isInteger(body.amount) || body.amount < 0) return "bad_request";
    const already = [...this.refundsByKey.values()].filter((r) => r.paymentId === pay.paymentId).reduce((s, r) => s + r.amount, 0);
    if (already + body.amount > pay.amount) return "bad_request"; // a real gateway refuses to refund more than was captured
    const rec = { refundId: `rfnd_${randomBytes(8).toString("hex")}`, paymentId: pay.paymentId, amount: body.amount };
    this.refundsByKey.set(key, rec);
    this.stats.refundsIssued++;
    if (this.rng() < this.chaos.refundAmbiguousProb) {
      this.stats.refundFailuresInjected++;
      return "fail"; // AFTER taking effect: the merchant sees an error but the money moved
    }
    return { refundId: rec.refundId };
  }

  /* ----------------------------- customer-facing ----------------------------- */

  /** The customer pays (or fails to). Schedules the webhook(s); returns immediately like a real checkout redirect. */
  checkout(orderId: string, outcome: "captured" | "failed"): { paymentId: string } | "unknown_order" {
    const order = this.ordersById.get(orderId);
    if (!order) return "unknown_order";
    const c = this.chaos;
    const slow = this.rng() < c.slowProb;
    const delay = () => (slow ? c.slowDelayMs : between(this.rng, c.delayMinMs, c.delayMaxMs));

    const first = this.newPayment(order, outcome === "failed" ? "failed" : this.rng() < c.flakyProb ? "failed" : "captured");
    this.emit(first, delay);
    let last = first;
    if (outcome === "captured" && first.status === "failed") {
      last = this.newPayment(order, "captured"); // the retry that succeeds
      this.emit(last, delay);
    }
    if (last.status === "captured" && this.rng() < c.doublePayProb) {
      const dup = this.newPayment(order, "captured"); // customer double-clicked "pay" in another tab
      this.emit(dup, delay);
    }
    if (this.rng() < c.forgeProb) this.forge(order);
    return { paymentId: last.paymentId };
  }

  private newPayment(order: Order, status: "captured" | "failed"): PaymentRec {
    const rec: PaymentRec = { paymentId: `pay_${randomBytes(8).toString("hex")}`, orderId: order.orderId, amount: order.amount, currency: order.currency, status };
    this.payments.set(rec.paymentId, rec);
    if (status === "captured") this.stats.paymentsCaptured++;
    else this.stats.paymentsFailed++;
    return rec;
  }

  private eventFor(p: PaymentRec) {
    // One event id per payment: every copy of it is a re-delivery of the SAME event (that is what a webhook duplicate is).
    const id = `evt_${createHash("sha256").update(p.paymentId).digest("hex").slice(0, 16)}`;
    return {
      id,
      type: p.status === "captured" ? "payment.captured" : "payment.failed",
      createdAt: new Date().toISOString(),
      data: { orderId: p.orderId, paymentId: p.paymentId, amount: p.amount, currency: p.currency },
    };
  }

  private emit(p: PaymentRec, delay: () => number): void {
    const c = this.chaos;
    const body = JSON.stringify(this.eventFor(p));
    const copies = 1 + (this.rng() < c.dupProb ? 1 + Math.floor(this.rng() * c.maxExtraCopies) : 0);
    this.stats.eventsScheduled++;
    this.stats.duplicatesScheduled += copies - 1;
    for (let i = 0; i < copies; i++) {
      // Every copy has its own delay, so copies (and different events) overtake each other: out-of-order delivery for free.
      this.schedule(i === 0 ? delay() : delay() + between(this.rng, 0, Math.max(50, c.delayMaxMs)), () => this.deliver(body, 1));
    }
  }

  /** Attacker traffic: a tampered body signed with the original's signature, or a wrong signature. Must get 401. */
  private forge(order: Order): void {
    const evt = { id: `evt_forged_${randomBytes(6).toString("hex")}`, type: "payment.captured", createdAt: new Date().toISOString(),
      data: { orderId: order.orderId, paymentId: `pay_forged_${randomBytes(6).toString("hex")}`, amount: order.amount, currency: order.currency } };
    const body = JSON.stringify(evt);
    const signature = this.rng() < 0.5 ? this.sign(body.replace(String(order.amount), String(order.amount + 1))) : "sha256=" + "0".repeat(64);
    this.stats.forgedSent++;
    this.pending++;
    this.schedule(between(this.rng, 0, 100), () => {
      void this.post(body, signature).then((status) => {
        this.stats.responses[status] = (this.stats.responses[status] ?? 0) + 1;
        if (status === 401) this.stats.forgedRejected++;
        else if (status >= 200 && status < 300) this.stats.forgedAccepted++;
      }).finally(() => this.pending--);
    }, false);
  }

  /* -------------------------------- delivery -------------------------------- */

  private schedule(delayMs: number, fn: () => void, count = true): void {
    if (count) this.pending++;
    const t = setTimeout(() => {
      this.timers.delete(t);
      if (!this.closed) fn();
    }, Math.max(0, delayMs));
    this.timers.add(t);
  }

  private sign(body: string): string {
    return `sha256=${createHmac("sha256", this.opts.webhookSecret).update(body).digest("hex")}`;
  }

  private async post(body: string, signature: string): Promise<number> {
    try {
      const res = await fetch(this.opts.webhookUrl, {
        method: "POST",
        headers: { "content-type": "application/json", "x-signature": signature },
        body,
        signal: AbortSignal.timeout(10_000),
      });
      await res.arrayBuffer();
      return res.status;
    } catch {
      return 0; // network error: merchant down or connection reset
    }
  }

  /** One delivery attempt of one copy; on failure it reschedules itself (the `pending` count carries over). */
  private async deliver(body: string, attempt: number): Promise<void> {
    this.stats.deliveryAttempts++;
    let status: number;
    if (this.deliveryRng() < this.chaos.dropProb) {
      this.stats.dropped++;
      status = 0; // lost on the wire
    } else {
      status = await this.post(body, this.sign(body));
    }
    this.stats.responses[status] = (this.stats.responses[status] ?? 0) + 1;
    if (status >= 200 && status < 300) {
      this.stats.deliveriesAcked++;
      this.pending--;
      return;
    }
    const max = this.opts.maxAttempts ?? 12;
    if (attempt >= max) {
      this.stats.abandoned++; // a real gateway gives up too; the invariant checker will say whether that lost money
      this.pending--;
      return;
    }
    this.stats.retried++;
    const base = this.opts.retryBaseMs ?? 200;
    const cap = this.opts.retryCapMs ?? 5000;
    const wait = Math.min(cap, base * 2 ** (attempt - 1)) * (0.5 + this.deliveryRng());
    this.schedule(wait, () => void this.deliver(body, attempt + 1), false);
  }

  /* --------------------------------- ledger --------------------------------- */

  ledger() {
    return {
      captured: [...this.payments.values()].filter((p) => p.status === "captured").map((p) => ({ paymentId: p.paymentId, orderId: p.orderId, amount: p.amount })),
      refunds: [...this.refundsByKey.entries()].map(([key, r]) => ({ key, paymentId: r.paymentId, amount: r.amount })),
      undelivered: this.pending,
      stats: this.stats,
    };
  }

  setChaos(patch: Partial<ChaosConfig>, seed?: number): ChaosConfig {
    this.chaos = { ...this.chaos, ...patch };
    if (seed !== undefined) {
      this.rng = seededRng(seed);
      this.deliveryRng = seededRng(seed + 7919);
    }
    return this.chaos;
  }

  reset(): void {
    this.ordersByKey.clear();
    this.ordersById.clear();
    this.payments.clear();
    this.refundsByKey.clear();
    for (const k of Object.keys(this.stats) as (keyof GatewayStats)[]) {
      (this.stats as unknown as Record<string, unknown>)[k] = k === "responses" ? {} : 0;
    }
    this.pending = 0;
  }

  /* ---------------------------------- http ---------------------------------- */

  async listen(): Promise<number> {
    this.server = createServer((req, res) => void this.route(req, res).catch(() => this.send(res, 500, { error: "internal" })));
    await new Promise<void>((resolve) => this.server!.listen(this.opts.port, "127.0.0.1", resolve));
    const addr = this.server.address();
    return typeof addr === "object" && addr ? addr.port : this.opts.port;
  }

  async close(): Promise<void> {
    this.closed = true;
    for (const t of this.timers) clearTimeout(t);
    this.timers.clear();
    this.server?.closeAllConnections();
    await new Promise<void>((r) => (this.server ? this.server.close(() => r()) : r()));
  }

  private send(res: ServerResponse, code: number, body: unknown): void {
    res.writeHead(code, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  }

  private async json(req: IncomingMessage): Promise<Record<string, unknown>> {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const text = Buffer.concat(chunks).toString("utf8");
    return text ? (JSON.parse(text) as Record<string, unknown>) : {};
  }

  private async route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", "http://x");
    const method = req.method ?? "GET";
    if (method === "GET" && url.pathname === "/health") return this.send(res, 200, { ok: true });
    if (method === "GET" && url.pathname === "/ledger") return this.send(res, 200, this.ledger());
    if (method === "GET" && url.pathname === "/stats") return this.send(res, 200, { undelivered: this.pending, stats: this.stats }); // light: polled by the dashboard
    if (url.pathname === "/chaos") {
      if (method === "GET") return this.send(res, 200, this.chaos);
      const body = await this.json(req);
      const { seed, ...patch } = body as Partial<ChaosConfig> & { seed?: number };
      return this.send(res, 200, this.setChaos(patch, seed));
    }
    if (method === "POST" && url.pathname === "/reset") {
      this.reset();
      return this.send(res, 200, { ok: true });
    }

    if (this.chaos.latencyMs > 0) await sleep(this.chaos.latencyMs * (0.5 + this.rng()));
    const op = /^\/orders\/([^/]+)\/payments$/.exec(url.pathname);
    if (method === "GET" && op) {
      // The provider's own record of what happened to an order: what the merchant reconciles against when webhooks never arrived.
      const payments = [...this.payments.values()].filter((p) => p.orderId === op[1]).map((p) => ({ paymentId: p.paymentId, status: p.status, amount: p.amount, currency: p.currency }));
      return this.send(res, 200, { payments });
    }
    const key = String(req.headers["idempotency-key"] ?? "");
    if (method === "POST" && url.pathname === "/orders") {
      if (!key) return this.send(res, 400, { error: "Idempotency-Key required" });
      const b = await this.json(req);
      const out = this.createOrder(key, { amount: Number(b.amount), currency: String(b.currency ?? "INR"), receipt: String(b.receipt ?? "") });
      return out === "fail" ? this.send(res, 503, { error: "unavailable" }) : this.send(res, 200, { orderId: out.orderId });
    }
    if (method === "POST" && url.pathname === "/refunds") {
      if (!key) return this.send(res, 400, { error: "Idempotency-Key required" });
      const b = await this.json(req);
      const out = this.refund(key, { paymentId: String(b.paymentId), amount: Number(b.amount) });
      if (out === "fail") return this.send(res, 503, { error: "unavailable" });
      if (out === "bad_request") return this.send(res, 422, { error: "cannot refund" });
      return this.send(res, 200, out);
    }
    const m = /^\/checkout\/([^/]+)\/pay$/.exec(url.pathname);
    if (method === "POST" && m) {
      const b = await this.json(req);
      const out = this.checkout(m[1]!, b.outcome === "failed" ? "failed" : "captured");
      return out === "unknown_order" ? this.send(res, 404, { error: "unknown order" }) : this.send(res, 202, out);
    }
    this.send(res, 404, { error: "not found" });
  }
}
