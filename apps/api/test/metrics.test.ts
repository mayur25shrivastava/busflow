import { afterAll, beforeAll, describe, expect, it } from "vitest";
import request from "supertest";
import { createLogger } from "@busflow/observability";
import { createApp } from "../src/app";
import { loadConfig } from "../src/config";
import { setup, type TestContext } from "./helpers";

let ctx: TestContext;
beforeAll(async () => {
  ctx = await setup({ METRICS_TOKEN: "metrics-token-0123456789" });
});
afterAll(async () => {
  await ctx.close();
});

describe("GET /metrics", () => {
  it("requires the bearer token when one is configured", async () => {
    await ctx.api().get("/metrics").expect(401);
    await ctx.api().get("/metrics").set("Authorization", "Bearer wrong-token-0123456789").expect(401);
    const ok = await ctx.api().get("/metrics").set("Authorization", "Bearer metrics-token-0123456789");
    expect(ok.status).toBe(200);
    expect(ok.text).toContain("busflow_http_request_duration_seconds");
    expect(ok.text).toContain("busflow_queue_jobs");
    expect(ok.text).toContain("process_cpu_user_seconds_total");
  });

  it("labels by route PATTERN, so ids never create new series", async () => {
    for (let i = 0; i < 3; i++) await ctx.api().get(`/api/v1/search/trips/${"a".repeat(24).replace(/a/g, String(i))}/seat-map`);
    await ctx.api().get("/definitely/not/a/route");
    const text = (await ctx.api().get("/metrics").set("Authorization", "Bearer metrics-token-0123456789")).text;
    expect(text).toContain('route="/search/trips/:id/seat-map"');
    expect(text).toContain('route="unmatched"');
    expect(text).not.toContain("000000000000000000000000");
    expect(text).not.toContain("not/a/route");
  });

  it("counts search cache outcomes", async () => {
    const text = (await ctx.api().get("/metrics").set("Authorization", "Bearer metrics-token-0123456789")).text;
    expect(text).toContain("busflow_search_cache_total");
  });

  it("is not served at all in production without a token, and is open in development without one", async () => {
    const log = createLogger({ service: "t", level: "silent" });
    const base = { ...ctx.config };
    const prod = createApp({ config: { ...base, NODE_ENV: "production", METRICS_TOKEN: undefined }, log, redis: ctx.redis }).app;
    expect((await request(prod).get("/metrics")).status).toBe(404);
    const dev = createApp({ config: { ...base, NODE_ENV: "development", METRICS_TOKEN: undefined }, log, redis: ctx.redis }).app;
    expect((await request(dev).get("/metrics")).status).toBe(200);
    void loadConfig;
  });
});
