import { timingSafeEqual } from "node:crypto";
import type { NextFunction, Request, RequestHandler, Response } from "express";
import { Counter, Gauge, Histogram, Registry, collectDefaultMetrics } from "prom-client";

export interface MetricsSources {
  queueStats: () => Promise<{ waiting: number; delayed: number; active: number; dead: number }>;
  streamStats: () => { connections: number };
}

/**
 * Prometheus metrics for the API process.
 *
 * Label cardinality is the thing to get right: `route` is the Express ROUTE PATTERN ("/bookings/:id/pay"),
 * never the raw URL, otherwise every booking id would create a new time series and exhaust the metrics store.
 * Requests that match no route share the single label "unmatched" (also protects against scanners).
 */
export function createMetrics(sources: MetricsSources) {
  const registry = new Registry();
  collectDefaultMetrics({ register: registry });

  const duration = new Histogram({
    name: "busflow_http_request_duration_seconds",
    help: "HTTP request latency by route pattern",
    labelNames: ["method", "route", "status_class"] as const,
    buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10],
    registers: [registry],
  });
  const searchCache = new Counter({
    name: "busflow_search_cache_total",
    help: "Search requests by cache outcome (HIT, MISS, BYPASS)",
    labelNames: ["status"] as const,
    registers: [registry],
  });
  new Gauge({
    name: "busflow_queue_jobs",
    help: "Jobs in the Redis queue by state (sampled at scrape time)",
    labelNames: ["state"] as const,
    registers: [registry],
    async collect() {
      try {
        const s = await sources.queueStats();
        this.set({ state: "waiting" }, s.waiting);
        this.set({ state: "delayed" }, s.delayed);
        this.set({ state: "active" }, s.active);
        this.set({ state: "dead" }, s.dead);
      } catch {
        // Redis unavailable: leave the gauge empty rather than failing the whole scrape.
      }
    },
  });
  new Gauge({
    name: "busflow_sse_connections",
    help: "Open live-update (SSE) connections on this process",
    registers: [registry],
    collect() {
      this.set(sources.streamStats().connections);
    },
  });

  /** Records every request when it finishes. Mount before the routers. */
  const middleware: RequestHandler = (req: Request, res: Response, next: NextFunction) => {
    const stop = duration.startTimer();
    res.on("finish", () => {
      // (Express has already reset req.baseUrl by now, so the label is the route's own pattern.)
      const route = req.route?.path !== undefined ? String(req.route.path) : "unmatched";
      stop({ method: req.method, route, status_class: `${Math.floor(res.statusCode / 100)}xx` });
      const cache = res.getHeader("X-Cache");
      if (typeof cache === "string") searchCache.inc({ status: cache });
    });
    next();
  };

  /** GET /metrics handler. Returns 404 when disabled so its existence is not advertised. */
  const handler = (token: string | undefined, production: boolean): RequestHandler => async (req, res) => {
    if (production && !token) return void res.status(404).json({ error: { code: "NOT_FOUND", message: "Not found" } });
    if (token) {
      const given = Buffer.from((req.header("authorization") ?? "").replace(/^Bearer /, ""));
      const want = Buffer.from(token);
      if (given.length !== want.length || !timingSafeEqual(given, want)) return void res.status(401).json({ error: { code: "UNAUTHORIZED", message: "Unauthorized" } });
    }
    res.setHeader("Content-Type", registry.contentType);
    res.end(await registry.metrics());
  };

  return { registry, middleware, handler };
}
