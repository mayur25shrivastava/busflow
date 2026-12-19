import { afterAll, beforeAll, describe, expect, it } from "vitest";
import request from "supertest";
import type { Redis } from "ioredis";
import mongoose from "mongoose";
import { createLogger } from "@busflow/observability";
import { createApp } from "../src/app";
import { loadConfig } from "../src/config";
import { setup, type TestContext } from "./helpers";

let ctx: TestContext;
beforeAll(async () => {
  ctx = await setup();
});
afterAll(async () => {
  await ctx.close();
});

describe("health and readiness", () => {
  it("/health is up and needs no dependencies", async () => {
    const res = await ctx.api().get("/health");
    expect(res.status).toBe(200);
    expect(res.body.status).toBe("ok");
  });

  it("/ready is 200 when Mongo and Redis answer", async () => {
    const res = await ctx.api().get("/ready");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: "ready", checks: { mongo: true, redis: true } });
  });

  it("/ready is 503 and says which dependency is down, while /health stays 200", async () => {
    const brokenRedis = { ping: () => Promise.reject(new Error("connection refused")) } as unknown as Redis;
    const { app } = createApp({ config: ctx.config, log: createLogger({ service: "t", level: "silent" }), redis: brokenRedis });
    const ready = await request(app).get("/ready");
    expect(ready.status).toBe(503);
    expect(ready.body.checks).toEqual({ mongo: true, redis: false });
    await request(app).get("/health").expect(200);
  });
});

describe("error handling and request context", () => {
  it("echoes a safe X-Request-Id and generates one otherwise", async () => {
    const given = await ctx.api().get("/health").set("X-Request-Id", "my-trace-id-12345");
    expect(given.headers["x-request-id"]).toBe("my-trace-id-12345");
    const generated = await ctx.api().get("/health").set("X-Request-Id", "<script>alert(1)</script>");
    expect(generated.headers["x-request-id"]).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("puts the request id inside every error body", async () => {
    const res = await ctx.api().get("/api/v1/auth/me").set("X-Request-Id", "trace-abcdefgh");
    expect(res.status).toBe(401);
    expect(res.body.error.requestId).toBe("trace-abcdefgh");
  });

  it("returns the standard 404 shape for unknown routes", async () => {
    const res = await ctx.api().get("/api/v1/nope");
    expect(res.status).toBe(404);
    expect(res.body.error).toMatchObject({ code: "NOT_FOUND" });
  });

  it("returns 400 (not 500) for malformed JSON, bad ids and oversized bodies", async () => {
    const badJson = await ctx.api().post("/api/v1/auth/login").set("Content-Type", "application/json").send("{not json");
    expect(badJson.status).toBe(400);
    expect(badJson.body.error.code).toBe("VALIDATION_ERROR");

    const badId = await ctx.api().get("/api/v1/stops/not-an-objectid");
    expect(badId.status).toBe(400);

    const big = await ctx.api().post("/api/v1/auth/login").send({ email: "a@b.co", password: "x".repeat(200_000) });
    expect(big.status).toBe(413);
  });

  it("hides internals when something unexpected breaks", async () => {
    // Break the database connection under a real route to provoke a genuine unexpected error.
    const original = mongoose.connection.collection.bind(mongoose.connection);
    const stops = mongoose.connection.collection("stops");
    const spy = Object.getPrototypeOf(stops).find;
    Object.getPrototypeOf(stops).find = () => {
      throw new Error("SECRET internal detail: mongodb://user:pass@host");
    };
    try {
      const res = await ctx.api().get("/api/v1/stops");
      expect(res.status).toBe(500);
      expect(res.body.error).toMatchObject({ code: "INTERNAL_ERROR", message: "Internal server error" });
      expect(JSON.stringify(res.body)).not.toMatch(/SECRET|mongodb:/);
    } finally {
      Object.getPrototypeOf(stops).find = spy;
      void original;
    }
  });
});

describe("config", () => {
  const base = { JWT_ACCESS_SECRET: "a".repeat(32), WEBHOOK_SECRET: "w".repeat(16) };

  it("applies defaults and parses lists", () => {
    const c = loadConfig({ ...base, CORS_ORIGINS: "http://a.com, http://b.com ,," });
    expect(c).toMatchObject({ PORT: 4000, ACCESS_TOKEN_TTL_SECONDS: 900, BCRYPT_ROUNDS: 10, NODE_ENV: "development" });
    expect(c.CORS_ORIGINS).toEqual(["http://a.com", "http://b.com"]);
  });

  it("fails fast with a readable message on a missing or weak secret", () => {
    expect(() => loadConfig({})).toThrow(/JWT_ACCESS_SECRET/);
    expect(() => loadConfig({ JWT_ACCESS_SECRET: "short", WEBHOOK_SECRET: "w".repeat(16) })).toThrow(/at least 32/);
    expect(() => loadConfig({ JWT_ACCESS_SECRET: "a".repeat(32) })).toThrow(/WEBHOOK_SECRET/);
  });

  it("rejects a half-configured bootstrap admin and invalid numbers", () => {
    expect(() => loadConfig({ ...base, ADMIN_EMAIL: "a@b.co" })).toThrow(/both ADMIN_EMAIL and ADMIN_PASSWORD/);
    expect(() => loadConfig({ ...base, PORT: "99999" })).toThrow(/PORT/);
  });
});
