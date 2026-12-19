#!/usr/bin/env tsx
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { Redis } from "ioredis";
import { MongoClient } from "mongodb";
import { checkInvariants, formatReport, loadSnapshot } from "./invariants";
import { DEFAULTS, runSimulation, type RunConfig } from "./runner";
import type { Preset } from "./chaos/controller";

const USAGE = `busflow-sim: traffic simulator, chaos mode and invariant checker

  pnpm sim run [options]      start the stack, run traffic (and chaos), verify the invariants, write a report
    --users N            distinct passengers / sessions        (default ${DEFAULTS.users})
    --rate R             new sessions per second               (default ${DEFAULTS.rate})
    --spike S            all users arrive within S seconds (flash sale) instead of --rate
    --chaos MODE         none | webhooks | full                (default none)
    --workers N          worker processes                      (default ${DEFAULTS.workers})
    --trips N --stops N --rows N --cols N                      (defaults ${DEFAULTS.trips}/${DEFAULTS.stops}/${DEFAULTS.rows}/${DEFAULTS.cols})
    --waiting-room N     put the N hottest trips behind the virtual waiting room
    --rate-limit         leave API rate limiting ON (off by default so capacity, not the limiter, is measured)
    --seed N             seed for traffic and chaos decisions  (default ${DEFAULTS.seed})
    --mix JSON           override the traffic mix, e.g. '{"pHold":0.8,"skew":1.4}'
    --gateway-env JSON   env for the mock gateway, e.g. '{"MAX_ATTEMPTS":"1"}' (give up on webhooks at once: forces reconciliation)
    --env JSON           env overrides for the API/workers, e.g. '{"WORKER_CONCURRENCY":"20"}'
    --keep-alive         keep the dashboard up after the run
  pnpm sim check --mongo URL --redis URL --gateway URL   verify invariants on an already-running system
Dashboard: http://localhost:4400 during a run.`;

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  const { values } = parseArgs({
    args: rest,
    options: {
      users: { type: "string" }, rate: { type: "string" }, spike: { type: "string" }, chaos: { type: "string" }, workers: { type: "string" },
      trips: { type: "string" }, stops: { type: "string" }, rows: { type: "string" }, cols: { type: "string" }, "waiting-room": { type: "string" },
      "rate-limit": { type: "boolean" }, seed: { type: "string" }, mix: { type: "string" }, env: { type: "string" }, "gateway-env": { type: "string" }, "keep-alive": { type: "boolean" },
      mongo: { type: "string" }, redis: { type: "string" }, gateway: { type: "string" }, out: { type: "string" },
    },
    strict: true,
  });
  const repoRoot = resolve(__dirname, "../../..");
  const num = (v: string | undefined, d: number) => (v === undefined ? d : Number(v));

  if (cmd === "run") {
    const chaos = (values.chaos ?? "none") as Preset;
    if (!["none", "webhooks", "full"].includes(chaos)) throw new Error("--chaos must be none, webhooks or full");
    const cfg: Partial<RunConfig> = {
      repoRoot, log: (m) => console.log(m), chaos,
      users: num(values.users, DEFAULTS.users), rate: num(values.rate, DEFAULTS.rate), workers: num(values.workers, DEFAULTS.workers),
      trips: num(values.trips, DEFAULTS.trips), stops: num(values.stops, DEFAULTS.stops), rows: num(values.rows, DEFAULTS.rows), cols: num(values.cols, DEFAULTS.cols),
      waitingRoomTrips: num(values["waiting-room"], 0), rateLimit: values["rate-limit"] ?? false, seed: num(values.seed, DEFAULTS.seed),
      keepAlive: values["keep-alive"] ?? false,
      mix: values.mix ? JSON.parse(values.mix) : {}, appEnv: values.env ? JSON.parse(values.env) : {}, gatewayEnv: values["gateway-env"] ? JSON.parse(values["gateway-env"]) : {},
      ...(values.spike ? { spikeSeconds: Number(values.spike) } : {}), ...(values.out ? { outDir: values.out } : {}),
    };
    const result = await runSimulation(cfg as RunConfig);
    process.exit(result.ok ? 0 : 1);
  }

  if (cmd === "check") {
    if (!values.mongo || !values.redis || !values.gateway) throw new Error("check needs --mongo, --redis and --gateway");
    const mongo = new MongoClient(values.mongo);
    await mongo.connect();
    const redis = new Redis(values.redis);
    const snap = await loadSnapshot({ db: mongo.db(), redis, fetchLedger: async () => (await (await fetch(`${values.gateway}/ledger`)).json()) as never });
    const report = checkInvariants(snap);
    console.log(formatReport(report, 20));
    await Promise.allSettled([mongo.close(), redis.quit()]);
    process.exit(report.ok ? 0 : 1);
  }

  console.log(USAGE);
  process.exit(cmd ? 2 : 0);
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
