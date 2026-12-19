import { randomUUID } from "node:crypto";
import type { Redis } from "ioredis";
import { ACK, CLAIM, ENQUEUE, EXTEND, FAIL, RELEASE, RETRY_DEAD } from "./scripts";

export interface EnqueueOptions {
  /** Run no earlier than this many ms from now (a delayed job). Default 0. */
  delayMs?: number;
  /** Total tries before the job goes to the dead-letter queue. Default 5. */
  maxAttempts?: number;
  /**
   * While a job with this key was enqueued within `ttlMs`, enqueueing it again is a no-op. The key
   * is kept after the job finishes, so a re-enqueue of work that is already done (e.g. an outbox
   * relay retrying after a crash) is ignored too. Consumers must still be idempotent: dedupe is
   * best-effort protection against duplicates, not a guarantee of exactly-once.
   */
  dedupe?: { key: string; ttlMs?: number };
}

export interface ClaimedJob<T = unknown> {
  id: string;
  type: string;
  payload: T;
  /** 1 for the first run. Also the fencing token for ack/fail/extend. */
  attempt: number;
}

export interface QueueStats {
  /** Due now or soon: waiting with a score at or before now. */
  waiting: number;
  /** Waiting for a future time (delayed or backing off). */
  delayed: number;
  active: number;
  dead: number;
}

export interface DeadJob {
  id: string;
  type: string;
  payload: unknown;
  attempts: number;
  lastError: string;
  failedAt: number;
}

type Cmd = (...args: (string | number)[]) => Promise<never>;

/**
 * A named job queue on Redis. AT-LEAST-ONCE delivery: a job whose worker crashes is handed to
 * another worker after the visibility timeout, so handlers can run more than once and MUST be
 * idempotent. See scripts.ts for the data layout and the atomicity argument.
 */
export class Queue {
  readonly name: string;
  private readonly prefix: string;
  private readonly cmds: Record<"enqueue" | "claim" | "ack" | "fail" | "extend" | "release" | "retryDead", Cmd>;

  constructor(
    private readonly redis: Redis,
    name: string,
  ) {
    if (!/^[A-Za-z0-9_.-]+$/.test(name)) throw new Error("queue name may contain only letters, digits, . _ -");
    this.name = name;
    this.prefix = `q:{${name}}:`;
    const scripts = { enqueue: ENQUEUE, claim: CLAIM, ack: ACK, fail: FAIL, extend: EXTEND, release: RELEASE, retryDead: RETRY_DEAD };
    const defs: Record<string, Cmd> = {};
    for (const [key, lua] of Object.entries(scripts)) {
      const cmd = `bfq_${key}`;
      // Registered on first use, so constructing a Queue never touches the client (tests pass partial Redis stubs).
      // numberOfKeys 0: every key is derived from the prefix inside the script (one slot, thanks to the {name} hash tag).
      defs[key] = ((...args: (string | number)[]) => {
        const r = redis as unknown as Record<string, unknown>;
        if (!r[cmd]) redis.defineCommand(cmd, { numberOfKeys: 0, lua });
        return (r[cmd] as Cmd)(...args);
      }) as Cmd;
    }
    this.cmds = defs as Queue["cmds"];
  }

  /** Returns the job id, and `created: false` (with the existing job's id) if the dedupe key matched. */
  async enqueue<T>(type: string, payload: T, opts: EnqueueOptions = {}): Promise<{ id: string; created: boolean }> {
    const res = (await this.cmds.enqueue(
      this.prefix,
      randomUUID(),
      type,
      JSON.stringify(payload ?? null),
      Math.max(0, Math.round(opts.delayMs ?? 0)),
      opts.maxAttempts ?? 5,
      opts.dedupe?.key ?? "",
      opts.dedupe?.ttlMs ?? 24 * 3600_000,
    )) as unknown as [number, string];
    return { id: res[1], created: res[0] === 1 };
  }

  /** Atomically take up to `limit` due jobs, each invisible to other workers for `visibilityMs`. */
  async claim(limit: number, visibilityMs: number): Promise<ClaimedJob[]> {
    const flat = (await this.cmds.claim(this.prefix, limit, visibilityMs)) as unknown as (string | number)[];
    const jobs: ClaimedJob[] = [];
    for (let i = 0; i < flat.length; i += 4) {
      jobs.push({ id: String(flat[i]), attempt: Number(flat[i + 1]), type: String(flat[i + 2]), payload: JSON.parse(String(flat[i + 3])) });
    }
    return jobs;
  }

  /** True if the job was completed; false if this worker had already lost ownership (the job ran elsewhere). */
  async ack(job: Pick<ClaimedJob, "id" | "attempt">): Promise<boolean> {
    return ((await this.cmds.ack(this.prefix, job.id, job.attempt)) as unknown as number) === 1;
  }

  /** `retryInMs` < 0 sends the job straight to the DLQ. Returns "retry", "dead", or "lost" (ownership lost). */
  async fail(job: Pick<ClaimedJob, "id" | "attempt">, error: string, retryInMs: number): Promise<"retry" | "dead" | "lost"> {
    const r = (await this.cmds.fail(this.prefix, job.id, job.attempt, error.slice(0, 2000), Math.round(retryInMs))) as unknown as number;
    return r === 1 ? "retry" : r === 2 ? "dead" : "lost";
  }

  async extend(job: Pick<ClaimedJob, "id" | "attempt">, visibilityMs: number): Promise<boolean> {
    return ((await this.cmds.extend(this.prefix, job.id, job.attempt, visibilityMs)) as unknown as number) === 1;
  }

  async release(job: Pick<ClaimedJob, "id" | "attempt">): Promise<boolean> {
    return ((await this.cmds.release(this.prefix, job.id, job.attempt)) as unknown as number) === 1;
  }

  async stats(): Promise<QueueStats> {
    const [sec, micro] = await this.redis.time();
    const now = Number(sec) * 1000 + Math.floor(Number(micro) / 1000);
    const [waiting, total, active, dead] = await Promise.all([
      this.redis.zcount(`${this.prefix}wait`, "-inf", now),
      this.redis.zcard(`${this.prefix}wait`),
      this.redis.zcard(`${this.prefix}active`),
      this.redis.zcard(`${this.prefix}dead`),
    ]);
    return { waiting, delayed: total - waiting, active, dead };
  }

  /** The dead-letter queue, oldest first, for inspection. */
  async deadJobs(limit = 50): Promise<DeadJob[]> {
    const rows = await this.redis.zrange(`${this.prefix}dead`, 0, limit - 1, "WITHSCORES");
    const out: DeadJob[] = [];
    for (let i = 0; i < rows.length; i += 2) {
      const id = rows[i]!;
      const h = await this.redis.hgetall(`${this.prefix}job:${id}`);
      out.push({
        id,
        type: h.type ?? "?",
        payload: h.payload ? JSON.parse(h.payload) : null,
        attempts: Number(h.attempts ?? 0),
        lastError: h.lastError ?? "",
        failedAt: Number(rows[i + 1]),
      });
    }
    return out;
  }

  /** Put a dead job back in the queue with a fresh attempt budget (after fixing the cause). */
  async retryDead(id: string): Promise<boolean> {
    return ((await this.cmds.retryDead(this.prefix, id)) as unknown as number) === 1;
  }

  /** Remove everything belonging to this queue (tests and tools; never called by the library itself). */
  async obliterate(): Promise<void> {
    let cursor = "0";
    do {
      const [next, keys] = await this.redis.scan(cursor, "MATCH", `${this.prefix}*`, "COUNT", 500);
      cursor = next;
      if (keys.length > 0) await this.redis.del(...keys);
    } while (cursor !== "0");
  }
}
