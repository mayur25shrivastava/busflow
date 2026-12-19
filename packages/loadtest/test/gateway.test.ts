import { createHmac, timingSafeEqual } from "node:crypto";
import { createServer, type Server } from "node:http";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MockGateway, type ChaosConfig } from "../src/gateway/server";
import { sleep } from "../src/rng";

const SECRET = "gateway-test-secret-0123456789";

/** A stand-in merchant: verifies signatures like the real webhook route and records what arrived. */
function merchant(opts: { failFirst?: number } = {}) {
  const received: { id: string; type: string; paymentId: string }[] = [];
  let rejected = 0;
  let toFail = opts.failFirst ?? 0;
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks);
      const expected = Buffer.from(`sha256=${createHmac("sha256", SECRET).update(body).digest("hex")}`);
      const given = Buffer.from(String(req.headers["x-signature"] ?? ""));
      if (expected.length !== given.length || !timingSafeEqual(expected, given)) {
        rejected++;
        res.writeHead(401).end("{}");
        return;
      }
      if (toFail > 0) {
        toFail--;
        res.writeHead(503).end("{}");
        return;
      }
      const e = JSON.parse(body.toString()) as { id: string; type: string; data: { paymentId: string } };
      received.push({ id: e.id, type: e.type, paymentId: e.data.paymentId });
      res.writeHead(200).end("{}");
    });
  });
  return {
    received,
    get rejected() { return rejected; },
    listen: () => new Promise<number>((r) => server.listen(0, "127.0.0.1", () => r((server.address() as { port: number }).port))),
    close: () => new Promise<void>((r) => { server.closeAllConnections(); server.close(() => r()); }),
  };
}

let gw: MockGateway;
let base: string;
let m: ReturnType<typeof merchant>;

async function boot(chaos: Partial<ChaosConfig> = {}, mOpts: { failFirst?: number } = {}) {
  m = merchant(mOpts);
  const mp = await m.listen();
  gw = new MockGateway({ port: 0, webhookUrl: `http://127.0.0.1:${mp}/hook`, webhookSecret: SECRET, seed: 7, chaos, retryBaseMs: 20, retryCapMs: 100 });
  base = `http://127.0.0.1:${await gw.listen()}`;
}
afterEach(async () => {
  await gw.close();
  await m.close();
});
beforeEach(() => undefined);

const post = async (path: string, body: unknown, key?: string) => {
  const res = await fetch(base + path, { method: "POST", headers: { "content-type": "application/json", ...(key ? { "idempotency-key": key } : {}) }, body: JSON.stringify(body) });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
};
const drained = async () => {
  for (let i = 0; i < 200; i++) {
    if (gw.ledger().undelivered === 0) return;
    await sleep(25);
  }
  throw new Error("gateway never drained");
};
const order = async (key = "k1", amount = 1000) => ((await post("/orders", { amount, currency: "INR", receipt: "r" }, key)).body.orderId as string);

describe("mock gateway: merchant API", () => {
  it("creates orders idempotently and requires an Idempotency-Key", async () => {
    await boot();
    expect(await order("same")).toBe(await order("same"));
    expect(await order("other")).not.toBe(await order("same"));
    expect((await post("/orders", { amount: 5 })).status).toBe(400);
    expect(gw.stats.ordersCreated).toBe(2);
  });

  it("refunds idempotently, never more than was captured, and only captured payments", async () => {
    await boot();
    const o = await order();
    const { body } = await post(`/checkout/${o}/pay`, {});
    await drained();
    const pid = body.paymentId as string;
    const r1 = await post("/refunds", { paymentId: pid, amount: 400 }, "refund:a");
    const r2 = await post("/refunds", { paymentId: pid, amount: 400 }, "refund:a"); // retry of the same request
    expect(r1.body.refundId).toBe(r2.body.refundId);
    expect(gw.ledger().refunds).toHaveLength(1);
    expect((await post("/refunds", { paymentId: pid, amount: 700 }, "refund:b")).status).toBe(422); // 400 + 700 > 1000
    expect((await post("/refunds", { paymentId: "pay_nope", amount: 1 }, "refund:c")).status).toBe(422);
  });

  it("ambiguous refund failure: the money moved but the caller saw an error; the retry returns the same refund", async () => {
    await boot();
    const o = await order();
    const pid = ((await post(`/checkout/${o}/pay`, {})).body.paymentId as string);
    await drained();
    gw.setChaos({ refundAmbiguousProb: 1 });
    expect((await post("/refunds", { paymentId: pid, amount: 1000 }, "refund:x")).status).toBe(503);
    expect(gw.ledger().refunds).toHaveLength(1); // it DID take effect
    gw.setChaos({ refundAmbiguousProb: 0 });
    expect((await post("/refunds", { paymentId: pid, amount: 1000 }, "refund:x")).status).toBe(200);
    expect(gw.ledger().refunds).toHaveLength(1); // and the retry did not refund twice
  });
});

describe("mock gateway: reconciliation endpoint", () => {
  it("lists what the provider holds for an order, including payments whose webhook never arrived", async () => {
    await boot({ dropProb: 1 }); // every delivery attempt is lost
    const o = await order();
    const { paymentId } = (await post(`/checkout/${o}/pay`, {})).body as { paymentId: string };
    const res = await fetch(`${base}/orders/${o}/payments`);
    expect(await res.json()).toEqual({ payments: [{ paymentId, status: "captured", amount: 1000, currency: "INR" }] });
    expect(m.received).toHaveLength(0);
    expect(await (await fetch(`${base}/orders/order_nope/payments`)).json()).toEqual({ payments: [] });
  });
});

describe("mock gateway: webhook delivery", () => {
  it("delivers a signed captured event", async () => {
    await boot();
    const o = await order();
    const { paymentId } = (await post(`/checkout/${o}/pay`, {})).body as { paymentId: string };
    await drained();
    expect(m.received).toHaveLength(1);
    expect(m.received[0]).toMatchObject({ type: "payment.captured", paymentId });
    expect(gw.ledger().captured).toEqual([{ paymentId, orderId: o, amount: 1000 }]);
  });

  it("duplicates: the same event id arrives more than once", async () => {
    await boot({ dupProb: 1, maxExtraCopies: 3 });
    const o = await order();
    await post(`/checkout/${o}/pay`, {});
    await drained();
    expect(m.received.length).toBeGreaterThan(1);
    expect(new Set(m.received.map((r) => r.id)).size).toBe(1);
  });

  it("lost and rejected deliveries are retried until acknowledged (at-least-once)", async () => {
    await boot({ dropProb: 0.6 }, { failFirst: 2 });
    for (let i = 0; i < 5; i++) await post(`/checkout/${await order("k" + i)}/pay`, {});
    await drained();
    expect(new Set(m.received.map((r) => r.id)).size).toBe(5);
    expect(gw.stats.retried).toBeGreaterThan(0);
    expect(gw.stats.dropped).toBeGreaterThan(0);
    expect(gw.stats.abandoned).toBe(0);
  });

  it("out of order: a flaky payment sends 'failed' and 'captured' with independent delays", async () => {
    await boot({ flakyProb: 1, delayMinMs: 0, delayMaxMs: 200 });
    for (let i = 0; i < 8; i++) await post(`/checkout/${await order("f" + i)}/pay`, {});
    await drained();
    expect(m.received.filter((r) => r.type === "payment.failed")).toHaveLength(8);
    expect(m.received.filter((r) => r.type === "payment.captured")).toHaveLength(8);
    // with random delays, at least one captured event overtakes its failed event (seeded, so deterministic)
    const byOrderOrder = m.received.map((r) => r.type);
    expect(byOrderOrder.indexOf("payment.captured")).toBeLessThan(byOrderOrder.lastIndexOf("payment.failed"));
  });

  it("double pay creates two distinct captured payments on one order", async () => {
    await boot({ doublePayProb: 1 });
    const o = await order();
    await post(`/checkout/${o}/pay`, {});
    await drained();
    expect(gw.ledger().captured).toHaveLength(2);
    expect(new Set(m.received.map((r) => r.paymentId)).size).toBe(2);
  });

  it("forged events are signed wrongly and the merchant's check rejects them", async () => {
    await boot({ forgeProb: 1 });
    for (let i = 0; i < 6; i++) await post(`/checkout/${await order("g" + i)}/pay`, {});
    await drained();
    expect(gw.stats.forgedSent).toBe(6);
    expect(gw.stats.forgedRejected).toBe(6);
    expect(gw.stats.forgedAccepted).toBe(0);
    expect(m.rejected).toBe(6);
  });

  it("slow payers delay the webhook by slowDelayMs", async () => {
    await boot({ slowProb: 1, slowDelayMs: 400 });
    await post(`/checkout/${await order()}/pay`, {});
    await sleep(150);
    expect(m.received).toHaveLength(0);
    await drained();
    expect(m.received).toHaveLength(1);
  });

  it("is reproducible: the same seed makes the same chaos decisions", async () => {
    const run = async () => {
      await boot({ dupProb: 0.5, dropProb: 0.3 });
      for (let i = 0; i < 20; i++) await post(`/checkout/${await order("s" + i)}/pay`, {});
      await drained();
      const s = { dup: gw.stats.duplicatesScheduled, dropped: gw.stats.dropped };
      await gw.close();
      await m.close();
      return s;
    };
    const a = await run();
    const b = await run();
    expect(a.dup).toBe(b.dup); // scheduling decisions are made synchronously from the seeded RNG
    // (dropped depends on delivery interleaving, so only the scheduling decisions are asserted)
    expect(a.dropped).toBeGreaterThan(0);
  });
});
