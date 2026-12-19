import express, { type Express } from "express";
import cors from "cors";
import helmet from "helmet";
import type { Redis } from "ioredis";
import type { Logger } from "@busflow/observability";
import type { Config } from "./config";
import { pingMongo } from "./db/connect";
import { pingRedis } from "./db/redis";
import { correlationId, enterContext } from "./middleware/context";
import { errorHandler, notFoundHandler } from "./middleware/errorHandler";
import { AuthService } from "./modules/auth/auth.service";
import { authRoutes } from "./modules/auth/auth.routes";
import { busesRoutes } from "./modules/buses/buses.routes";
import { routesRoutes } from "./modules/routes/routes.routes";
import { stopsRoutes } from "./modules/stops/stops.routes";
import type { SearchCache } from "./modules/search/search.cache";
import { LIMITS, clientIp, userOrIpKey } from "./modules/ratelimit/limiter";
import { TripStreamHub } from "./modules/realtime/hub";
import { streamRoutes } from "./modules/realtime/stream.routes";
import { waitingRoomRoutes } from "./modules/waitingroom/waitingroom.routes";
import { createMetrics } from "./metrics";
import { buildServices, type Services } from "./services";
import { notificationsRoutes } from "./modules/notifications/notifications.routes";
import { waitlistRoutes } from "./modules/waitlist/waitlist.routes";
import { adminQueueRoutes } from "./modules/admin/queue.routes";
import { searchRoutes } from "./modules/search/search.routes";
import { SearchService } from "./modules/search/search.service";
import type { BookingService } from "./modules/bookings/booking.service";
import { bookingsRoutes } from "./modules/bookings/bookings.routes";
import type { HoldStore } from "./modules/bookings/hold.store";
import type { PaymentGateway } from "./modules/payments/gateway";
import { MockGateway } from "./modules/payments/mock-gateway";
import { devGatewayRoutes, webhookRoutes } from "./modules/payments/webhook.routes";
import { WebhookService } from "./modules/payments/webhook.service";
import { TripsService } from "./modules/trips/trips.service";
import { tripsRoutes } from "./modules/trips/trips.routes";

export interface AppDeps {
  config: Config;
  log: Logger;
  redis: Redis;
  /** Defaults to the in-process mock gateway; a real provider is an adapter (ADR 0010). */
  gateway?: PaymentGateway;
}

export function createApp({ config, log, redis, gateway = new MockGateway() }: AppDeps): {
  app: Express;
  auth: AuthService;
  trips: TripsService;
  searchCache: SearchCache;
  bookings: BookingService;
  webhooks: WebhookService;
  holds: HoldStore;
  gateway: PaymentGateway;
  services: Services;
  hub: TripStreamHub;
} {
  const app = express();
  app.disable("x-powered-by");
  app.set("trust proxy", config.TRUST_PROXY_HOPS); // 0: use the socket address; behind a proxy set the hop count

  const auth = new AuthService(config);
  const services = buildServices({ config, log, redis, gateway });
  const { searchCache, holds, bookings } = services;
  const trips = new TripsService(log, searchCache);
  const search = new SearchService(searchCache, holds, log);
  // SSE needs its own Redis connection (a subscribed connection cannot run normal commands).
  const hub = new TripStreamHub(() => redis.duplicate(), log);
  const webhooks = new WebhookService(log, bookings, config.WEBHOOK_SECRET);

  const metrics = createMetrics({ queueStats: () => services.queue.stats(), streamStats: () => hub.stats() });
  app.use(metrics.middleware);
  app.get("/metrics", metrics.handler(config.METRICS_TOKEN, config.NODE_ENV === "production"));

  app.use(helmet());
  app.use(cors({ origin: config.CORS_ORIGINS, credentials: false }));
  app.use(correlationId(log));
  // Keep the exact bytes: webhook signatures are computed over them, not over re-serialised JSON.
  app.use(express.json({ limit: "100kb", verify: (req, _res, buf) => void ((req as express.Request).rawBody = buf) }));
  app.use(enterContext()); // must come after body parsing, see middleware/context.ts

  // Liveness: "the process is up". Orchestrators restart the container if this fails, so it
  // must NOT depend on Mongo/Redis (a database outage should not trigger a restart loop).
  app.get("/health", (_req, res) => {
    res.json({ status: "ok", uptimeSeconds: Math.round(process.uptime()) });
  });

  // Readiness: "send me traffic". Fails when a dependency is down so load balancers stop routing here.
  app.get("/ready", async (_req, res) => {
    const [mongo, redisOk] = await Promise.all([pingMongo(), pingRedis(redis)]);
    const ok = mongo && redisOk;
    res.status(ok ? 200 : 503).json({ status: ok ? "ready" : "unavailable", checks: { mongo, redis: redisOk } });
  });

  const api = express.Router();
  // Rate limits (token buckets, ADR 0015). Order matters: the coarse per-IP ceiling first. The webhook is the
  // payment provider calling us, not a user, so it is exempt.
  const { limiter } = services;
  const writeKey = userOrIpKey(config.JWT_ACCESS_SECRET);
  api.use(/^\/(?!webhooks|dev\/)/, limiter.middleware(LIMITS.global, (req) => `ip:${clientIp(req)}`));
  api.use("/auth", limiter.middleware(LIMITS.auth, (req) => `ip:${clientIp(req)}`));
  api.use("/search", limiter.middleware(LIMITS.search, (req) => `ip:${clientIp(req)}`));
  api.use(["/bookings", "/waitlist"], (req, res, next) => (req.method === "GET" ? next() : limiter.middleware(LIMITS.write, writeKey)(req, res, next)));
  api.use(authRoutes(auth, config.JWT_ACCESS_SECRET));
  api.use(stopsRoutes(config.JWT_ACCESS_SECRET));
  api.use(routesRoutes(config.JWT_ACCESS_SECRET));
  api.use(busesRoutes(config.JWT_ACCESS_SECRET));
  api.use(tripsRoutes(trips, config.JWT_ACCESS_SECRET));
  api.use(searchRoutes(search));
  api.use(streamRoutes(hub, config.JWT_ACCESS_SECRET));
  api.use(waitingRoomRoutes(services.waitingRoom, config.JWT_ACCESS_SECRET));
  api.use(bookingsRoutes(bookings, config.JWT_ACCESS_SECRET, config.HOLD_TTL_SECONDS));
  api.use(waitlistRoutes(services.waitlist, config.JWT_ACCESS_SECRET));
  api.use(notificationsRoutes(services.notifications, config.JWT_ACCESS_SECRET));
  api.use(adminQueueRoutes(services.queue, config.JWT_ACCESS_SECRET));
  api.use(webhookRoutes(webhooks));
  if (config.NODE_ENV !== "production" && gateway instanceof MockGateway) {
    api.use(devGatewayRoutes(webhooks, config.WEBHOOK_SECRET, gateway));
  }
  app.use("/api/v1", api);

  app.use(notFoundHandler);
  app.use(errorHandler(log));
  return { app, auth, trips, searchCache, bookings, webhooks, holds, gateway, services, hub };
}
