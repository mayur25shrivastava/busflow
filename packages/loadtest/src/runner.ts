import { mkdirSync, writeFileSync } from "node:fs";
import os from "node:os";
import { join, resolve } from "node:path";
import { Redis } from "ioredis";
import { MongoClient, ObjectId } from "mongodb";
import { ChaosController, presetPlan, type ChaosAction, type Preset } from "./chaos/controller";
import { localRedisControl, Stack } from "./chaos/stack";
import { Api } from "./engine/client";
import { startDashboard } from "./engine/dashboard";
import { buildWorld, type World } from "./engine/fixtures";
import { DEFAULT_MIX, type Env, type Mix } from "./engine/journeys";
import { Metrics } from "./engine/metrics";
import { runLoad, type LoadPlan, type Stage } from "./engine/scheduler";
import { checkInvariants, formatReport, loadSnapshot, type Report } from "./invariants";
import { sleep } from "./rng";

export interface RunConfig {
  users: number;
  /** New sessions per second at steady state. */
  rate: number;
  /** Arrive all at once over this many seconds instead of a steady rate (a flash sale). */
  spikeSeconds?: number;
  trips: number;
  stops: number;
  rows: number;
  cols: number;
  workers: number;
  chaos: Preset;
  seed: number;
  rateLimit: boolean;
  waitingRoomTrips: number;
  waitingRoomMaxActive: number;
  apiPort: number;
  gatewayPort: number;
  dashboardPort: number;
  mongoBase: string;
  redisPort: number;
  redisDb: number;
  drainTimeoutS: number;
  outDir: string;
  repoRoot: string;
  mix: Partial<Mix>;
  /** Hold the process open after the run so the dashboard can be inspected. */
  keepAlive: boolean;
  /** Env overrides for the API and workers (e.g. to tune pool sizes in Phase 7). */
  appEnv: Record<string, string>;
  /** Env overrides for the mock gateway process. */
  gatewayEnv: Record<string, string>;
  log: (msg: string) => void;
}

export const DEFAULTS: Omit<RunConfig, "repoRoot" | "log"> = {
  users: 2000, rate: 40, trips: 20, stops: 5, rows: 10, cols: 4, workers: 2, chaos: "none", seed: 1, rateLimit: false, waitingRoomTrips: 0,
  waitingRoomMaxActive: 50, apiPort: 4300, gatewayPort: 4200, dashboardPort: 4400, mongoBase: "mongodb://127.0.0.1:27017", redisPort: 6379, redisDb: 9,
  drainTimeoutS: 180, outDir: "sim-runs", mix: {}, keepAlive: false, appEnv: {}, gatewayEnv: {},
};

export interface RunResult {
  ok: boolean;
  report: Report;
  summary: ReturnType<Metrics["summary"]>;
  runDir: string;
  gatewayStats: unknown;
  drain: { seconds: number; drained: boolean };
  sentinelMax: number;
  /** Payments the reconciler looked up at the provider at least once (a look is not a recovery: most find nothing new). */
  reconciledPayments: number;
}

const ADMIN = { email: "admin@sim.busflow.dev", password: "sim-admin-password-1" };

/** Build the arrival schedule: a short ramp-up, then the steady rate (or one sharp spike). */
export function stagesFor(cfg: Pick<RunConfig, "users" | "rate" | "spikeSeconds">): Stage[] {
  if (cfg.spikeSeconds) {
    const r = cfg.users / cfg.spikeSeconds;
    return [{ durationS: cfg.spikeSeconds, fromRate: r, toRate: r }];
  }
  const total = cfg.users / cfg.rate / 0.97; // a 10% ramp from 40% of the rate carries ~3% fewer sessions than steady state
  return [
    { durationS: total * 0.1, fromRate: cfg.rate * 0.4, toRate: cfg.rate },
    { durationS: total * 0.9 + 1, fromRate: cfg.rate, toRate: cfg.rate },
  ];
}

export async function runSimulation(partial: Partial<RunConfig> & Pick<RunConfig, "repoRoot" | "log">): Promise<RunResult> {
  const cfg: RunConfig = { ...DEFAULTS, ...partial };
  const log = cfg.log;
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const runDir = resolve(cfg.outDir, stamp);
  mkdirSync(runDir, { recursive: true });
  const dbName = `busflow_sim_${stamp.replace(/-/g, "").slice(0, 14)}`;
  const mongoUrl = `${cfg.mongoBase}/${dbName}`;
  const redisUrl = `redis://127.0.0.1:${cfg.redisPort}/${cfg.redisDb}`;

  const stack = new Stack({
    repoRoot: cfg.repoRoot, runDir, apiPort: cfg.apiPort, gatewayPort: cfg.gatewayPort, workers: cfg.workers, mongoUrl, redisUrl,
    webhookSecret: "sim-webhook-secret-0123456789", jwtSecret: "sim-jwt-secret-sim-jwt-secret-0123456789", adminEmail: ADMIN.email, adminPassword: ADMIN.password,
    rateLimit: cfg.rateLimit, seed: cfg.seed, env: cfg.appEnv, gatewayEnv: cfg.gatewayEnv,
  });
  const mongo = new MongoClient(mongoUrl);
  const redis = new Redis(redisUrl, { maxRetriesPerRequest: 3, lazyConnect: true });
  redis.on("error", () => undefined); // outages are expected during chaos; the samplers handle failed calls
  const metrics = new Metrics();
  let phase = "starting";
  let dashboard: Awaited<ReturnType<typeof startDashboard>> | undefined;
  let ticker: NodeJS.Timeout | undefined;
  let sampler: NodeJS.Timeout | undefined;
  let sentinelMax = 0;
  let tripIds: string[] = [];

  const gatewayApi = new Api(stack.gatewayUrl, metrics, 10_000);
  const redisCtl = localRedisControl(cfg.redisPort, join(runDir, "redis"));
  const controller = new ChaosController(stack, redisCtl, gatewayApi, metrics);

  try {
    log(`run dir ${runDir}; database ${dbName}; redis db ${cfg.redisDb}`);
    await redis.connect();
    await redis.flushdb(); // a clean slate: stale holds or jobs from an earlier run would be judged as this run's bugs
    await mongo.connect();
    log("starting gateway, API and workers...");
    await stack.start();

    dashboard = await startDashboard(cfg.dashboardPort, {
      metrics,
      meta: () => ({ phase, users: cfg.users, rate: cfg.spikeSeconds ? `spike ${cfg.spikeSeconds}s` : `${cfg.rate}/s`, chaos: cfg.chaos, workers: cfg.workers, seed: cfg.seed, rateLimit: cfg.rateLimit ? "on" : "off" }),
      onChaos: (a: ChaosAction) => controller.apply(a),
    });
    log(`dashboard: http://localhost:${dashboard.port}`);

    phase = "setup";
    const world: World = await buildWorld(stack.baseUrl, {
      adminEmail: ADMIN.email, adminPassword: ADMIN.password, trips: cfg.trips, stops: cfg.stops, rows: cfg.rows, cols: cfg.cols, users: cfg.users,
      waitingRoomTrips: cfg.waitingRoomTrips, waitingRoomMaxActive: cfg.waitingRoomMaxActive, log,
    });
    tripIds = world.trips.map((t) => t.id);
    log(`world ready: ${world.trips.length} trips x ${cfg.rows * cfg.cols} seats, ${world.stops.length} stops, ${world.users.length} passengers`);

    const db = mongo.db();
    const queueKey = "q:{busflow}:";
    const sample = async () => {
      try {
        const [sec, micro] = await redis.time();
        const now = Number(sec) * 1000 + Math.floor(Number(micro) / 1000);
        metrics.gauge("queue_due", await redis.zcount(`${queueKey}wait`, "-inf", now));
        metrics.gauge("queue_active", await redis.zcard(`${queueKey}active`));
        metrics.gauge("queue_dead", await redis.zcard(`${queueKey}dead`));
      } catch { /* redis is down (chaos) */ }
      try {
        metrics.gauge("outbox_pending", await db.collection("outboxes").countDocuments({ status: "PENDING" }));
        const s = (await (await fetch(`${stack.gatewayUrl}/stats`)).json()) as { undelivered: number };
        metrics.gauge("gateway_undelivered", s.undelivered);
      } catch { /* a dependency is briefly unavailable */ }
    };
    let sentinelBusy = false;
    const sentinel = async () => {
      if (sentinelBusy) return;
      sentinelBusy = true;
      try {
        const n = await countDoubleBookings(db, tripIds);
        metrics.gauge("double_bookings", n);
        if (n > sentinelMax) {
          sentinelMax = n;
          metrics.event("bug", `LIVE CHECK: ${n} overlapping CONFIRMED booking(s)`);
        }
      } catch { /* ignore */ } finally { sentinelBusy = false; }
    };
    let n = 0;
    ticker = setInterval(() => metrics.tick(1), 1000);
    sampler = setInterval(() => { void sample(); if (++n % 3 === 0) void sentinel(); }, 2000);

    const env: Env = {
      api: new Api(stack.baseUrl, metrics), gateway: gatewayApi, world, metrics, mix: { ...DEFAULT_MIX, ...cfg.mix },
      date: new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(new Date(Date.now() + 86_400_000)), seed: cfg.seed, timeScale: 1,
    };
    const stages = stagesFor(cfg);
    const loadSeconds = stages.reduce((a, s) => a + s.durationS, 0);
    const plan: LoadPlan = { stages, maxSessions: cfg.users, maxInflight: 20_000 };

    phase = "load";
    log(`load: ${cfg.users} sessions over ~${Math.round(loadSeconds)}s, chaos=${cfg.chaos}`);
    controller.start(presetPlan(cfg.chaos, loadSeconds));
    const load = await runLoad(env, plan);
    log(`load finished: ${load.started} sessions started, ${load.dropped} dropped by the generator`);

    phase = "draining";
    await controller.settle();
    const drain = await waitForDrain({ db, redis, stackGateway: stack.gatewayUrl, tripIds, timeoutS: cfg.drainTimeoutS, log, metrics });

    phase = "checking";
    await sentinel();
    clearInterval(sampler);
    const snapshot = await loadSnapshot({
      db, redis, tripIds,
      fetchLedger: async () => (await (await fetch(`${stack.gatewayUrl}/ledger`)).json()) as never,
    });
    const report = checkInvariants(snapshot);
    const gw = (await (await fetch(`${stack.gatewayUrl}/stats`)).json()) as { stats: { forgedAccepted: number } };
    // A forged webhook the API accepted is a failure even if it happened not to change money.
    if (gw.stats.forgedAccepted > 0) {
      report.ok = false;
      report.results[1]!.violations.push({ invariant: "I2_MONEY", code: "FORGED_WEBHOOK_ACCEPTED", message: `${gw.stats.forgedAccepted} forged webhook(s) got a 2xx` });
    }
    if ((metrics.counters.idempotency_violations ?? 0) > 0) {
      report.ok = false;
      report.results[2]!.violations.push({ invariant: "I3_LIFECYCLE", code: "IDEMPOTENCY_VIOLATED", message: `${metrics.counters.idempotency_violations} replayed hold(s) returned a different booking` });
    }
    if (sentinelMax > 0) report.ok = false;
    const reconciledPayments = await db.collection("payments").countDocuments({ reconcileAttempts: { $gte: 1 }, gatewayPaymentId: { $exists: true } });
    metrics.inc("payments_rechecked_at_provider", reconciledPayments);
    phase = report.ok ? "PASSED" : "FAILED";
    metrics.tick(1);
    clearInterval(ticker);

    const summary = metrics.summary();
    const result: RunResult = { ok: report.ok, report, summary, runDir, gatewayStats: gw.stats, drain, sentinelMax, reconciledPayments };
    writeReports(runDir, cfg, result, load);
    log("\n" + formatReport(report));
    log(`\n${report.ok ? "ALL INVARIANTS HOLD" : "INVARIANT VIOLATIONS FOUND"} (reports in ${runDir})`);
    if (cfg.keepAlive) {
      log(`dashboard stays up at http://localhost:${dashboard.port} (Ctrl-C to exit)`);
      await new Promise(() => undefined);
    }
    return result;
  } finally {
    if (ticker) clearInterval(ticker);
    if (sampler) clearInterval(sampler);
    controller.cancelPending();
    dashboard?.server.closeAllConnections();
    dashboard?.server.close();
    await stack.stop().catch(() => undefined);
    await Promise.allSettled([mongo.close(), redis.quit()]);
  }
}

/** Overlapping CONFIRMED bookings are a monotone fact (they can never legitimately appear), so this check is safe to run while traffic flows. */
export async function countDoubleBookings(db: ReturnType<MongoClient["db"]>, tripIds: string[]): Promise<number> {
  const rows = await db.collection("bookings").find({ tripId: { $in: tripIds.map((i) => new ObjectId(i)) }, state: "CONFIRMED" }, { projection: { tripId: 1, seatIndexes: 1, segMask: 1 } }).toArray();
  const seen = new Map<string, { id: ObjectId; mask: number }[]>();
  const suspects: [ObjectId, ObjectId][] = [];
  for (const b of rows) {
    for (const seat of b.seatIndexes as number[]) {
      const k = `${b.tripId}:${seat}`;
      const list = seen.get(k) ?? [];
      for (const o of list) if ((o.mask & (b.segMask as number)) !== 0) suspects.push([o.id, b._id]);
      list.push({ id: b._id, mask: b.segMask as number });
      seen.set(k, list);
    }
  }
  // Re-read both sides: a cancel and a new sale in the same instant must not look like a double booking.
  let confirmed = 0;
  for (const [a, b] of suspects) {
    const both = await db.collection("bookings").countDocuments({ _id: { $in: [a, b] }, state: "CONFIRMED" });
    if (both === 2) confirmed++;
  }
  return confirmed;
}

async function waitForDrain(a: { db: ReturnType<MongoClient["db"]>; redis: Redis; stackGateway: string; tripIds: string[]; timeoutS: number; log: (m: string) => void; metrics: Metrics }) {
  const started = Date.now();
  let calm = 0;
  const oids = a.tripIds.map((i) => new ObjectId(i));
  while ((Date.now() - started) / 1000 < a.timeoutS) {
    try {
      const [sec, micro] = await a.redis.time();
      const now = Number(sec) * 1000 + Math.floor(Number(micro) / 1000);
      const st = {
        due: await a.redis.zcount("q:{busflow}:wait", "-inf", now),
        active: await a.redis.zcard("q:{busflow}:active"),
        outbox: await a.db.collection("outboxes").countDocuments({ status: "PENDING" }),
        holding: await a.db.collection("bookings").countDocuments({ tripId: { $in: oids }, state: { $in: ["HELD", "PAYMENT_PENDING"] } }),
        refunds: await a.db.collection("payments").countDocuments({ status: "REFUND_PENDING" }),
        offers: await a.db.collection("waitlistentries").countDocuments({ tripId: { $in: oids }, state: "OFFERED" }),
        gateway: ((await (await fetch(`${a.stackGateway}/stats`)).json()) as { undelivered: number }).undelivered,
      };
      const busy = Object.values(st).some((v) => v > 0);
      calm = busy ? 0 : calm + 1;
      if (calm >= 4) return { seconds: Math.round((Date.now() - started) / 100) / 10, drained: true };
      if (Math.round((Date.now() - started) / 1000) % 10 === 0) a.log(`draining... ${JSON.stringify(st)}`);
    } catch { calm = 0; }
    await sleep(1000);
  }
  return { seconds: a.timeoutS, drained: false };
}

function writeReports(runDir: string, cfg: RunConfig, r: RunResult, load: { started: number; dropped: number }): void {
  const cpus = os.cpus();
  const machine = { cpus: cpus.length, cpuModel: cpus[0]?.model, memGB: Math.round(os.totalmem() / 2 ** 30), node: process.version, platform: `${os.platform()} ${os.release()}` };
  const { repoRoot: _r, log: _l, ...config } = cfg;
  writeFileSync(join(runDir, "report.json"), JSON.stringify({ config, machine, load, ...r }, null, 2));
  const s = r.summary;
  const md = [
    `# Simulation report`,
    ``,
    `**Result: ${r.ok ? "PASS, all invariants hold" : "FAIL"}**`,
    ``,
    `| | |`,
    `|---|---|`,
    `| Machine | ${machine.cpus} vCPU (${machine.cpuModel}), ${machine.memGB} GB, Node ${machine.node}. The load generator, API, ${cfg.workers} worker(s), gateway, MongoDB and Redis ALL ran on this one machine. |`,
    `| Load | ${cfg.users} passengers (distinct accounts), ${cfg.spikeSeconds ? `spike over ${cfg.spikeSeconds}s` : `${cfg.rate} new sessions/s`}, ${cfg.trips} trips x ${cfg.rows * cfg.cols} seats, ${cfg.stops - 1} segments, open model |`,
    `| Chaos | ${cfg.chaos} (seed ${cfg.seed}) |`,
    `| Requests | ${s.requests}, mean ${s.meanRps}/s, peak ${s.peakRps}/s over ${s.durationS}s |`,
    `| Errors (5xx, timeouts, connection errors) | ${s.errors} (${(s.errorRate * 100).toFixed(2)}%) |`,
    `| Latency, all calls | p50 ${s.latencyMs.p50} ms, p95 ${s.latencyMs.p95} ms, p99 ${s.latencyMs.p99} ms, max ${s.latencyMs.max} ms |`,
    `| Load generator lag (max) | ${s.maxLoadgenLagMs} ms; sessions dropped by the generator: ${load.dropped} |`,
    `| Drain after load | ${r.drain.drained ? `${r.drain.seconds}s` : `NOT DRAINED within ${r.drain.seconds}s`} |`,
    ``,
    `## Business outcomes`,
    ``,
    "```json",
    JSON.stringify(s.counters, null, 2),
    "```",
    ``,
    `## Latency by endpoint (ms)`,
    ``,
    `| op | count | ok | expected 4xx | errors | p50 | p95 | p99 |`,
    `|---|---|---|---|---|---|---|---|`,
    ...Object.entries(s.ops).map(([k, o]) => `| ${k} | ${o.latencyMs.count} | ${o.ok} | ${o.expected} | ${o.error} | ${o.latencyMs.p50} | ${o.latencyMs.p95} | ${o.latencyMs.p99} |`),
    ``,
    `## Invariants`,
    ``,
    "```",
    formatReport(r.report, 10),
    "```",
    ``,
    `## Gateway`,
    ``,
    "```json",
    JSON.stringify(r.gatewayStats, null, 2),
    "```",
  ].join("\n");
  writeFileSync(join(runDir, "report.md"), md);
}
