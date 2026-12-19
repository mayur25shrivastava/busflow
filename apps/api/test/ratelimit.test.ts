import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createLogger } from "@busflow/observability";
import { RateLimiter, type BucketSpec } from "../src/modules/ratelimit/limiter";
import { bearer } from "./helpers";
import { buildWorld, type World } from "./booking-world";
import { sleep } from "./util";

let w: World;
let limiter: RateLimiter;
beforeAll(async () => {
  // Trust one proxy hop so each test can pretend to be a different client IP via X-Forwarded-For.
  w = await buildWorld({ RATE_LIMIT_ENABLED: "true", TRUST_PROXY_HOPS: "1" });
  limiter = new RateLimiter(w.ctx.redis, createLogger({ service: "t", level: "silent" }), true);
});
afterAll(async () => {
  await w.close();
});

const id = () => randomBytes(6).toString("hex");
const spec = (capacity: number, refillPerSec: number): BucketSpec => ({ name: `t${id()}`, capacity, refillPerSec });

describe("token bucket accuracy", () => {
  it("allows exactly `capacity` requests in a burst, then refuses with a sensible retry time", async () => {
    const s = spec(5, 1);
    const who = id();
    const results = [];
    for (let i = 0; i < 8; i++) results.push(await limiter.take(s, who));
    expect(results.map((r) => r.allowed)).toEqual([true, true, true, true, true, false, false, false]);
    expect(results[4]!.remaining).toBe(0);
    expect(results[5]!.retryAfterMs).toBeGreaterThan(800);
    expect(results[5]!.retryAfterMs).toBeLessThanOrEqual(1000);
  });

  it("refills at the configured rate and never above capacity", async () => {
    const s = spec(10, 20); // 20 tokens/s
    const who = id();
    for (let i = 0; i < 10; i++) await limiter.take(s, who); // drain
    expect((await limiter.take(s, who)).allowed).toBe(false);
    await sleep(500); // ~10 tokens back (capped at 10)
    let allowed = 0;
    for (let i = 0; i < 15; i++) if ((await limiter.take(s, who)).allowed) allowed++;
    expect(allowed).toBeGreaterThanOrEqual(9);
    expect(allowed).toBeLessThanOrEqual(11);
    await sleep(1200); // far more than needed to fill: still capped at capacity
    let burst = 0;
    for (let i = 0; i < 15; i++) if ((await limiter.take(s, who)).allowed) burst++;
    expect(burst).toBeGreaterThanOrEqual(10);
    expect(burst).toBeLessThanOrEqual(11); // capacity, plus at most a token refilled while looping
  });

  it("never exceeds the sustained rate over a longer run (no fixed-window boundary doubling)", async () => {
    const s = spec(3, 10); // burst 3, 10/s
    const who = id();
    const start = Date.now();
    let allowed = 0;
    while (Date.now() - start < 1500) {
      if ((await limiter.take(s, who)).allowed) allowed++;
      await sleep(5);
    }
    const seconds = (Date.now() - start) / 1000;
    expect(allowed).toBeLessThanOrEqual(3 + Math.ceil(10 * seconds) + 1);
    expect(allowed).toBeGreaterThanOrEqual(3 + Math.floor(10 * seconds * 0.8));
  });

  it("is atomic: 300 simultaneous requests against a bucket of 20 admit exactly 20", async () => {
    const s = spec(20, 0.001); // effectively no refill during the test
    const who = id();
    const results = await Promise.all(Array.from({ length: 300 }, () => limiter.take(s, who)));
    expect(results.filter((r) => r.allowed)).toHaveLength(20);
  });

  it("keeps buckets independent per client and per family", async () => {
    const s = spec(2, 0.001);
    const [a, b] = [id(), id()];
    await limiter.take(s, a);
    await limiter.take(s, a);
    expect((await limiter.take(s, a)).allowed).toBe(false);
    expect((await limiter.take(s, b)).allowed).toBe(true);
    expect((await limiter.take({ ...s, name: `${s.name}-other` }, a)).allowed).toBe(true);
  });

  it("supports a cost greater than one", async () => {
    const s = spec(10, 0.001);
    const who = id();
    expect((await limiter.take(s, who, 7)).allowed).toBe(true);
    expect((await limiter.take(s, who, 7)).allowed).toBe(false);
    expect((await limiter.take(s, who, 3)).allowed).toBe(true);
  });

  it("fails OPEN when Redis is unavailable, and says so", async () => {
    const broken = { defineCommand: () => undefined, bfRateBucket: () => Promise.reject(new Error("down")) };
    const l = new RateLimiter(broken as never, createLogger({ service: "t", level: "silent" }), true);
    const d = await l.take(spec(1, 1), "x");
    expect(d).toMatchObject({ allowed: true, degraded: true });
  });

  it("forgets idle buckets (keys expire)", async () => {
    const s = spec(2, 50); // full again after 40 ms
    const who = id();
    await limiter.take(s, who);
    const key = `rl:{${s.name}}:${who}`;
    expect(await w.ctx.redis.pttl(key)).toBeGreaterThan(0);
    expect(await w.ctx.redis.pttl(key)).toBeLessThanOrEqual(1100);
  });
});

describe("rate limiting over HTTP", () => {
  const login = (ip: string) => w.ctx.api().post("/api/v1/auth/login").set("X-Forwarded-For", ip).send({ email: "nobody@example.com", password: "wrong-password-123" });

  it("throttles login attempts per IP: 10 pass through to a normal 401, then 429 with Retry-After", async () => {
    const ip = `10.0.${Math.floor(Math.random() * 200)}.${Math.floor(Math.random() * 200)}`;
    const statuses: number[] = [];
    for (let i = 0; i < 13; i++) statuses.push((await login(ip)).status);
    expect(statuses.slice(0, 10).every((s) => s === 401)).toBe(true);
    expect(statuses.slice(10)).toEqual([429, 429, 429]);
    const blocked = await login(ip);
    expect(blocked.body.error.code).toBe("RATE_LIMITED");
    expect(Number(blocked.headers["retry-after"])).toBeGreaterThanOrEqual(1);
    expect(blocked.headers["ratelimit-limit"]).toBe("10");
    // A different client is unaffected.
    expect((await login("10.9.9.9")).status).toBe(401);
  });

  it("limits mutations per signed-in user, not per IP: one user is throttled, another on the same IP is not", async () => {
    const a = await w.passenger();
    const b = await w.passenger();
    const trip = await w.makeTrip();
    const ip = "10.7.7.7";
    const poke = (u: typeof a) => w.ctx.api().post("/api/v1/waitlist").set(bearer(u)).set("X-Forwarded-For", ip).send({ tripId: trip.id, from: w.S[0], to: w.S[4], seatCount: 1 });
    const statuses: number[] = [];
    for (let i = 0; i < 34; i++) statuses.push((await poke(a)).status);
    expect(statuses.filter((s) => s === 429).length).toBeGreaterThanOrEqual(3);
    expect(statuses.slice(0, 30).every((s) => s !== 429)).toBe(true); // the burst of 30 was allowed through to the real handler
    expect((await poke(b)).status).not.toBe(429);
  });

  it("does not let a forged token pick someone else's bucket (falls back to the caller's IP)", async () => {
    const victim = await w.passenger();
    const forged = `Bearer ${Buffer.from(JSON.stringify({ alg: "none" })).toString("base64url")}.${Buffer.from(JSON.stringify({ sub: victim.id })).toString("base64url")}.`;
    const ip = "10.8.8.8";
    const statuses: number[] = [];
    for (let i = 0; i < 34; i++) statuses.push((await w.ctx.api().post("/api/v1/waitlist").set("Authorization", forged).set("X-Forwarded-For", ip).send({})).status);
    expect(statuses.filter((s) => s === 429).length).toBeGreaterThanOrEqual(3); // throttled under the attacker's IP bucket
    // The victim's own bucket was never touched.
    const res = await w.ctx.api().post("/api/v1/waitlist").set(bearer(victim)).set("X-Forwarded-For", "10.8.8.9").send({});
    expect(res.status).toBe(400); // validation error from the real handler, not 429
  });

  it("never throttles the payment webhook (it is the provider, not a user)", async () => {
    const ip = "10.6.6.6";
    const statuses = new Set<number>();
    for (let i = 0; i < 20; i++) statuses.add((await w.ctx.api().post("/api/v1/webhooks/payments").set("X-Forwarded-For", ip).send({})).status);
    expect(statuses.has(429)).toBe(false);
  });

  it("limits anonymous search reads per IP but lets health checks through", async () => {
    const ip = "10.5.5.5";
    let limited = 0;
    for (let i = 0; i < 90; i++) {
      const r = await w.ctx.api().get(`/api/v1/search/trips?from=${w.S[0]}&to=${w.S[4]}&date=2030-01-01`).set("X-Forwarded-For", ip);
      if (r.status === 429) limited++;
    }
    expect(limited).toBeGreaterThan(0);
    expect((await w.ctx.api().get("/health").set("X-Forwarded-For", ip)).status).toBe(200);
  });
});
