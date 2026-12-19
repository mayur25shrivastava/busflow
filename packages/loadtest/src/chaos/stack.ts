import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createWriteStream, existsSync, mkdirSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { sleep } from "../rng";

/**
 * Process manager for the system under test. The chaos controls need real OS processes they can
 * SIGKILL (a graceful stop proves nothing about crash safety), so the simulator starts the API,
 * the workers and the mock gateway itself and keeps handles to them.
 */
export interface ProcSpec {
  name: string;
  command: string;
  args: string[];
  env: Record<string, string>;
  /** URL that answers 200 when the process is ready. */
  readyUrl?: string;
}

export class Proc {
  child: ChildProcess | undefined;
  starts = 0;
  kills = 0;
  constructor(readonly spec: ProcSpec, private readonly logDir: string) {}

  get running(): boolean {
    return this.child !== undefined && this.child.exitCode === null && this.child.signalCode === null;
  }

  async start(waitReady = true): Promise<void> {
    if (this.running) return;
    mkdirSync(this.logDir, { recursive: true });
    const out = createWriteStream(join(this.logDir, `${this.spec.name}.log`), { flags: "a" });
    const child = spawn(this.spec.command, this.spec.args, { env: { ...process.env, ...this.spec.env }, stdio: ["ignore", "pipe", "pipe"] });
    child.stdout!.pipe(out);
    child.stderr!.pipe(out);
    this.child = child;
    this.starts++;
    if (waitReady && this.spec.readyUrl) await waitForUrl(this.spec.readyUrl, 60_000, this);
  }

  /** SIGKILL by default: no shutdown hooks, no flushing, exactly what an OOM kill or a node failure looks like. */
  async kill(signal: NodeJS.Signals = "SIGKILL"): Promise<void> {
    const c = this.child;
    if (!c || !this.running) return;
    this.kills++;
    const exited = new Promise<void>((r) => c.once("exit", () => r()));
    c.kill(signal);
    await Promise.race([exited, sleep(10_000)]);
  }
}

export async function waitForUrl(url: string, timeoutMs: number, proc?: Proc): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (proc && !proc.running) throw new Error(`${proc.spec.name} exited while starting (see its log)`);
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(1500) });
      if (r.ok) return;
    } catch {
      /* not up yet */
    }
    await sleep(250);
  }
  throw new Error(`timed out waiting for ${url}`);
}

/* --------------------------------- Redis --------------------------------- */

export interface RedisControl {
  /** Stop the server and start it again. `persist` saves a snapshot first (a durable Redis); `wipe` loses everything (a cache-only Redis). */
  restart(mode: "persist" | "wipe", downMs: number): Promise<void>;
  ping(): Promise<boolean>;
}

/** Controls a local redis-server through redis-cli and spawn. Remote/managed Redis would swap this for its own control. */
export function localRedisControl(port: number, dataDir: string): RedisControl {
  const cli = (...args: string[]) => spawnSync("redis-cli", ["-p", String(port), ...args], { encoding: "utf8" });
  return {
    async ping() {
      return cli("ping").stdout.trim() === "PONG";
    },
    async restart(mode, downMs) {
      mkdirSync(dataDir, { recursive: true });
      if (mode === "persist") {
        cli("config", "set", "dir", dataDir);
        cli("config", "set", "dbfilename", "chaos.rdb");
        cli("save");
      }
      cli("shutdown", "nosave");
      await sleep(downMs);
      const rdb = join(dataDir, "chaos.rdb");
      if (mode === "wipe" && existsSync(rdb)) rmSync(rdb);
      const child = spawn("redis-server", ["--port", String(port), "--bind", "127.0.0.1", "--save", "", "--appendonly", "no", "--dir", dataDir, "--dbfilename", "chaos.rdb"], { stdio: "ignore", detached: true });
      child.unref();
      for (let i = 0; i < 80; i++) {
        if (await this.ping()) return;
        await sleep(100);
      }
      throw new Error("redis did not come back after restart");
    },
  };
}

/* -------------------------------- the stack -------------------------------- */

export interface StackConfig {
  repoRoot: string;
  runDir: string;
  apiPort: number;
  gatewayPort: number;
  workers: number;
  mongoUrl: string;
  redisUrl: string;
  webhookSecret: string;
  jwtSecret: string;
  adminEmail: string;
  adminPassword: string;
  rateLimit: boolean;
  seed: number;
  /** Extra / overriding env vars for the API and workers (e.g. HOLD_TTL_SECONDS). */
  env?: Record<string, string>;
  /** Extra env for the mock gateway (e.g. MAX_ATTEMPTS=1 so webhooks are given up on at once). */
  gatewayEnv?: Record<string, string>;
}

export class Stack {
  readonly api: Proc;
  readonly workers: Proc[];
  readonly gateway: Proc;
  readonly baseUrl: string;
  readonly gatewayUrl: string;

  constructor(readonly cfg: StackConfig) {
    this.baseUrl = `http://127.0.0.1:${cfg.apiPort}/api/v1`;
    this.gatewayUrl = `http://127.0.0.1:${cfg.gatewayPort}`;
    const dist = resolve(cfg.repoRoot, "apps/api/dist");
    const appEnv: Record<string, string> = {
      NODE_ENV: "production",
      LOG_LEVEL: "warn",
      MONGO_URL: cfg.mongoUrl,
      REDIS_URL: cfg.redisUrl,
      JWT_ACCESS_SECRET: cfg.jwtSecret,
      WEBHOOK_SECRET: cfg.webhookSecret,
      ADMIN_EMAIL: cfg.adminEmail,
      ADMIN_PASSWORD: cfg.adminPassword,
      BCRYPT_ROUNDS: "4", // registering thousands of users must not be dominated by password hashing
      ACCESS_TOKEN_TTL_SECONDS: "14400",
      RATE_LIMIT_ENABLED: String(cfg.rateLimit),
      PAYMENT_PROVIDER: "http",
      GATEWAY_URL: this.gatewayUrl,
      // Shortened timers so holds expire, payments time out and sweeps run within a short test (production defaults are 300 s / 600 s / 15 s).
      HOLD_TTL_SECONDS: "20",
      PAYMENT_WINDOW_SECONDS: "30",
      OFFER_TTL_SECONDS: "20",
      SWEEP_INTERVAL_SECONDS: "5",
      PAYMENT_RECONCILE_AFTER_SECONDS: "10", // the provider-reconciliation safety net (production default: 120)
      QUEUE_VISIBILITY_SECONDS: "8",
      OUTBOX_POLL_MS: "100",
      WORKER_CONCURRENCY: "10",
      WORKERS_IN_API: "false",
      ...(cfg.env ?? {}),
    };
    this.api = new Proc({ name: "api", command: process.execPath, args: [join(dist, "server.js")], env: { ...appEnv, PORT: String(cfg.apiPort) }, readyUrl: `http://127.0.0.1:${cfg.apiPort}/ready` }, cfg.runDir);
    this.workers = Array.from({ length: cfg.workers }, (_, i) => new Proc({ name: `worker-${i + 1}`, command: process.execPath, args: [join(dist, "worker.js")], env: appEnv }, cfg.runDir));
    const tsx = resolve(cfg.repoRoot, "packages/loadtest/node_modules/.bin/tsx");
    this.gateway = new Proc(
      {
        name: "gateway",
        command: tsx,
        args: [resolve(cfg.repoRoot, "packages/loadtest/src/gateway/main.ts")],
        env: { GATEWAY_PORT: String(cfg.gatewayPort), WEBHOOK_URL: `${this.baseUrl}/webhooks/payments`, WEBHOOK_SECRET: cfg.webhookSecret, SEED: String(cfg.seed), ...(cfg.gatewayEnv ?? {}) },
        readyUrl: `${this.gatewayUrl}/health`,
      },
      cfg.runDir,
    );
  }

  async start(): Promise<void> {
    await this.gateway.start();
    await this.api.start();
    for (const w of this.workers) await w.start(false);
  }

  async stop(): Promise<void> {
    await Promise.all([this.api, this.gateway, ...this.workers].map((p) => p.kill("SIGTERM")));
  }
}
