import { randomBytes } from "node:crypto";
import type { Express } from "express";
import mongoose from "mongoose";
import request from "supertest";
import { createLogger } from "@busflow/observability";
import { createApp } from "../src/app";
import { loadConfig, type Config } from "../src/config";
import { connectMongo, disconnectMongo } from "../src/db/connect";
import { createRedis } from "../src/db/redis";
import type { AuthService } from "../src/modules/auth/auth.service";
import type { SearchCache } from "../src/modules/search/search.cache";
import type { Redis } from "ioredis";
import type { BookingService } from "../src/modules/bookings/booking.service";
import type { HoldStore } from "../src/modules/bookings/hold.store";
import type { MockGateway } from "../src/modules/payments/mock-gateway";
import type { TripStreamHub } from "../src/modules/realtime/hub";
import type { Logger } from "@busflow/observability";
import type { Services } from "../src/services";
import type { TripsService } from "../src/modules/trips/trips.service";

const MONGO_BASE = process.env.TEST_MONGO_URL ?? "mongodb://127.0.0.1:27017";
const REDIS_URL = process.env.TEST_REDIS_URL ?? "redis://127.0.0.1:6379";

export interface TestContext {
  app: Express;
  config: Config;
  auth: AuthService;
  trips: TripsService;
  searchCache: SearchCache;
  bookings: BookingService;
  holds: HoldStore;
  gateway: MockGateway;
  services: Services;
  hub: TripStreamHub;
  log: Logger;
  redis: Redis;
  api: () => ReturnType<typeof request>;
  /** Create a user directly in the DB and return a fresh access token for them. */
  loginAs: (role: "passenger" | "operator" | "admin", label?: string) => Promise<Account>;
  close: () => Promise<void>;
}

export interface Account {
  id: string;
  email: string;
  password: string;
  accessToken: string;
  refreshToken: string;
}

/**
 * Boots the real app against a real MongoDB and Redis, in a throwaway database so test files
 * cannot interfere with each other. Nothing is mocked except where a test says so.
 */
export async function setup(overrides: Record<string, string> = {}): Promise<TestContext> {
  const dbName = `busflow_test_${randomBytes(6).toString("hex")}`;
  const config = loadConfig({
    NODE_ENV: "test",
    LOG_LEVEL: "silent",
    MONGO_URL: `${MONGO_BASE}/${dbName}`,
    REDIS_URL,
    JWT_ACCESS_SECRET: "test-secret-test-secret-test-secret-123456",
    WEBHOOK_SECRET: "test-webhook-secret-0123456789",
    BCRYPT_ROUNDS: "4", // fast hashing; production default is 10
    RATE_LIMIT_ENABLED: "false", // the load-style tests would trip it; ratelimit.test.ts turns it on
    ...overrides,
  });
  const log = createLogger({ service: "test", level: "silent" });
  await connectMongo(config.MONGO_URL);
  const redis = createRedis(config.REDIS_URL, log);
  await redis.connect();
  const { app, auth, trips, searchCache, bookings, holds, gateway, services, hub } = createApp({ config, log, redis });

  let counter = 0;
  const loginAs: TestContext["loginAs"] = async (role, label = role) => {
    const email = `${label}-${++counter}-${randomBytes(3).toString("hex")}@example.com`;
    const password = "correct-horse-battery";
    const user = await auth.createUser({ email, password, name: `${label} user`, role, ...(role === "operator" ? { companyName: "Test Travels" } : {}) });
    // A unique client IP per login (only honoured when a test trusts the proxy header), so the auth rate limit never bites fixtures.
    const res = await request(app).post("/api/v1/auth/login").set("X-Forwarded-For", `10.${randomBytes(1)[0]}.${randomBytes(1)[0]}.${randomBytes(1)[0]}`)
      .send({ email, password });
    if (res.status !== 200) throw new Error(`test login failed: ${res.status} ${JSON.stringify(res.body)}`);
    return { id: user.id as string, email, password, accessToken: res.body.accessToken, refreshToken: res.body.refreshToken };
  };

  return {
    app,
    config,
    auth,
    trips,
    searchCache,
    bookings,
    holds,
    gateway: gateway as MockGateway,
    services,
    hub,
    log,
    redis,
    api: () => request(app),
    loginAs,
    close: async () => {
      // The queue is one shared Redis structure; leave nothing behind for the next test file.
      await hub.close();
      await services.queue.obliterate().catch(() => undefined);
      await mongoose.connection.dropDatabase();
      await disconnectMongo();
      await redis.quit();
    },
  };
}

export const bearer = (a: Account) => ({ Authorization: `Bearer ${a.accessToken}` });

/* ---------- builders for catalog data ---------- */

export async function makeStops(ctx: TestContext, admin: Account, names: string[], city = "Testville") {
  const ids: string[] = [];
  for (const name of names) {
    const res = await ctx.api().post("/api/v1/stops").set(bearer(admin)).send({ name, city });
    if (res.status !== 201) throw new Error(`makeStops failed: ${JSON.stringify(res.body)}`);
    ids.push(res.body.stop.id);
  }
  return ids;
}

/** Route over the given stops: 10 km and 30 min per hop. */
export async function makeRoute(ctx: TestContext, owner: Account, stopIds: string[], extra: Record<string, unknown> = {}) {
  const res = await ctx
    .api()
    .post("/api/v1/routes")
    .set(bearer(owner))
    .send({
      name: "Test route",
      stops: stopIds.map((stopId, i) => ({ stopId, distanceKm: i * 10, minutesFromStart: i * 30 })),
      ...extra,
    });
  if (res.status !== 201) throw new Error(`makeRoute failed: ${JSON.stringify(res.body)}`);
  return res.body.route as { id: string; stops: unknown[] };
}

export async function makeBus(ctx: TestContext, owner: Account, regNo: string, rows = 2, cols = 2, extra: Record<string, unknown> = {}) {
  const res = await ctx.api().post("/api/v1/buses").set(bearer(owner)).send({ regNo, rows, cols, ...extra });
  if (res.status !== 201) throw new Error(`makeBus failed: ${JSON.stringify(res.body)}`);
  return res.body.bus as { id: string; seatCount: number };
}

export const hoursFromNow = (h: number) => new Date(Date.now() + h * 3600_000).toISOString();
