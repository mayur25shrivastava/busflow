import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { setup, type TestContext } from "./helpers";

let ctx: TestContext;
beforeAll(async () => {
  ctx = await setup();
});
afterAll(async () => {
  await ctx.close();
});

describe("security regressions (Phase 7)", () => {
  it("sends hardening headers and does not advertise Express", async () => {
    const res = await ctx.api().get("/health");
    expect(res.headers["x-powered-by"]).toBeUndefined();
    expect(res.headers["x-content-type-options"]).toBe("nosniff");
    expect(res.headers["strict-transport-security"]).toBeDefined();
    expect(res.headers["x-frame-options"]).toBeDefined();
  });

  it("rejects a MongoDB operator smuggled in as a login field (no NoSQL injection)", async () => {
    const res = await ctx.api().post("/api/v1/auth/login").send({ email: { $ne: null }, password: { $ne: null } });
    expect(res.status).toBe(400);
  });

  it("rejects operator objects in query strings too", async () => {
    const res = await ctx.api().get("/api/v1/search/trips?from[$ne]=x&to=y&date=2030-01-01");
    expect(res.status).toBe(400);
  });

  it("caps request bodies (413) and keeps error bodies free of stack traces", async () => {
    const big = await ctx.api().post("/api/v1/auth/login").send({ email: "a@b.co", password: "x".repeat(200_000) });
    expect(big.status).toBe(413);
    const bad = await ctx.api().post("/api/v1/auth/login").set("Content-Type", "application/json").send("{not json");
    expect(bad.status).toBe(400);
    expect(JSON.stringify(bad.body)).not.toMatch(/at .*\.(ts|js):\d+/);
  });

  it("answers wrong-password and unknown-email identically (no account enumeration)", async () => {
    const real = await ctx.loginAs("passenger", "enum");
    const unknown = await ctx.api().post("/api/v1/auth/login").send({ email: "nobody-here@example.com", password: "whatever-pass-1" });
    const wrong = await ctx.api().post("/api/v1/auth/login").send({ email: real.email, password: "definitely-wrong-pass-1" });
    expect(wrong.status).toBe(401); // a real account, wrong password
    expect(unknown.status).toBe(401);
    expect(unknown.body.error.message).toBe(wrong.body.error.message);
  });

  it("does not serve the dev payment route or metrics from production config without opt-in", async () => {
    const { createApp } = await import("../src/app");
    const { createLogger } = await import("@busflow/observability");
    const request = (await import("supertest")).default;
    const app = createApp({ config: { ...ctx.config, NODE_ENV: "production", METRICS_TOKEN: undefined }, log: createLogger({ service: "t", level: "silent" }), redis: ctx.redis }).app;
    expect((await request(app).post("/api/v1/dev/mock-gateway/pay").send({ orderId: "x", amount: 1 })).status).toBe(404);
    expect((await request(app).get("/metrics")).status).toBe(404);
  });
});

describe("configuration", () => {
  it("treats empty environment values as unset (docker-compose passes empty strings for optional settings)", async () => {
    const { loadConfig } = await import("../src/config");
    const base = { JWT_ACCESS_SECRET: "x".repeat(32), WEBHOOK_SECRET: "y".repeat(16) };
    const cfg = loadConfig({ ...base, ADMIN_EMAIL: "", ADMIN_PASSWORD: "", METRICS_TOKEN: "" });
    expect(cfg.ADMIN_EMAIL).toBeUndefined();
    expect(cfg.METRICS_TOKEN).toBeUndefined();
    expect(() => loadConfig({ ...base, METRICS_TOKEN: "short" })).toThrow(/METRICS_TOKEN/); // a non-empty bad value still fails
    expect(() => loadConfig({ JWT_ACCESS_SECRET: "", WEBHOOK_SECRET: "y".repeat(16) })).toThrow(/JWT_ACCESS_SECRET/); // required ones too
  });
});
