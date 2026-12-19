import { spawn, type ChildProcess } from "node:child_process";
import { resolve } from "node:path";
import { Redis } from "ioredis";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { backoffDelay, NonRetryableError, Queue, Worker } from "../src";

const REDIS_URL = process.env.TEST_REDIS_URL ?? "redis://127.0.0.1:6379";
let redis: Redis;
let queue: Queue;
let n = 0;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(cond: () => Promise<boolean> | boolean, ms = 10_000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await cond()) return;
    await sleep(20);
  }
  throw new Error("timed out waiting for condition");
}

beforeAll(() => {
  redis = new Redis(REDIS_URL);
});
afterAll(async () => {
  await queue?.obliterate();
  await redis.quit();
});
beforeEach(async () => {
  queue = new Queue(redis, `test-${process.pid}-${++n}`);
  await queue.obliterate();
});

describe("backoff", () => {
  it("grows exponentially, is capped, and stays within the jitter band", () => {
    const mid = () => 0.5; // jitter factor 0.75
    expect(backoffDelay(1, { baseMs: 1000 }, mid)).toBe(750);
    expect(backoffDelay(2, { baseMs: 1000 }, mid)).toBe(1500);
    expect(backoffDelay(3, { baseMs: 1000 }, mid)).toBe(3000);
    expect(backoffDelay(30, { baseMs: 1000, capMs: 60_000 }, mid)).toBe(45_000);
    for (let a = 1; a <= 12; a++) {
      const full = Math.min(60_000, 1000 * 2 ** (a - 1));
      for (const r of [0, 0.3, 0.999]) {
        const d = backoffDelay(a, { baseMs: 1000, capMs: 60_000 }, () => r);
        expect(d).toBeGreaterThanOrEqual(full * 0.5 - 1);
        expect(d).toBeLessThanOrEqual(full);
      }
    }
  });
});

describe("basic lifecycle", () => {
  it("round-trips a payload: enqueue -> claim -> ack", async () => {
    await queue.enqueue("greet", { hello: "world", n: [1, 2] });
    expect(await queue.stats()).toMatchObject({ waiting: 1, active: 0 });
    const [job] = await queue.claim(10, 1000);
    expect(job).toMatchObject({ type: "greet", payload: { hello: "world", n: [1, 2] }, attempt: 1 });
    expect(await queue.stats()).toMatchObject({ waiting: 0, active: 1 });
    expect(await queue.ack(job!)).toBe(true);
    expect(await queue.stats()).toEqual({ waiting: 0, delayed: 0, active: 0, dead: 0 });
    expect(await queue.claim(10, 1000)).toEqual([]);
  });

  it("does not hand out a delayed job before its time", async () => {
    await queue.enqueue("later", {}, { delayMs: 300 });
    expect(await queue.claim(10, 1000)).toEqual([]);
    expect(await queue.stats()).toMatchObject({ delayed: 1, waiting: 0 });
    await sleep(350);
    expect((await queue.claim(10, 1000)).map((j) => j.type)).toEqual(["later"]);
  });

  it("rejects an invalid queue name", () => {
    expect(() => new Queue(redis, "bad name!")).toThrow();
  });
});

describe("competing workers", () => {
  it("200 jobs, 8 workers: every job runs exactly once and the queue ends empty", async () => {
    const total = 200;
    for (let i = 0; i < total; i++) await queue.enqueue("t", { i });
    const seen = new Map<number, number>();
    const workers = Array.from({ length: 8 }, () =>
      new Worker(
        queue,
        async (job) => {
          const i = (job.payload as { i: number }).i;
          seen.set(i, (seen.get(i) ?? 0) + 1);
          await sleep(2);
        },
        { concurrency: 5, pollMs: 10, visibilityMs: 5000 },
      ),
    );
    workers.forEach((w) => w.start());
    await until(async () => (await queue.stats()).waiting + (await queue.stats()).active === 0);
    await Promise.all(workers.map((w) => w.stop()));
    expect(seen.size).toBe(total);
    expect([...seen.values()].every((c) => c === 1)).toBe(true);
    expect(workers.reduce((s, w) => s + w.metrics.succeeded, 0)).toBe(total);
  });

  it("a delayed job fires exactly once with 10 workers competing for it", async () => {
    await queue.enqueue("once", {}, { delayMs: 200 });
    let runs = 0;
    const workers = Array.from({ length: 10 }, () =>
      new Worker(queue, async () => void runs++, { concurrency: 2, pollMs: 5 }),
    );
    workers.forEach((w) => w.start());
    await sleep(700);
    await Promise.all(workers.map((w) => w.stop()));
    expect(runs).toBe(1);
    expect((await queue.stats()).dead).toBe(0);
  });

  it("100 concurrent claim calls never return the same job twice", async () => {
    for (let i = 0; i < 50; i++) await queue.enqueue("t", { i });
    const batches = await Promise.all(Array.from({ length: 100 }, () => queue.claim(3, 5000)));
    const ids = batches.flat().map((j) => j.id);
    expect(ids.length).toBe(50);
    expect(new Set(ids).size).toBe(50);
  });
});

describe("crash recovery (visibility timeout and fencing)", () => {
  it("re-delivers a job whose worker never acked, and the stale worker can no longer ack or fail it", async () => {
    await queue.enqueue("t", { x: 1 }, { maxAttempts: 3 });
    const [first] = await queue.claim(1, 150); // worker A claims, then "crashes"
    expect(await queue.claim(1, 150)).toEqual([]); // invisible meanwhile
    await sleep(200);
    const [second] = await queue.claim(1, 5000); // worker B gets it after the deadline
    expect(second).toMatchObject({ id: first!.id, attempt: 2 });
    // A wakes up (e.g. a long GC pause) and tries to finish a job it no longer owns:
    expect(await queue.ack(first!)).toBe(false);
    expect(await queue.fail(first!, "late", 0)).toBe("lost");
    expect(await queue.extend(first!, 5000)).toBe(false);
    expect(await queue.stats()).toMatchObject({ active: 1 });
    expect(await queue.ack(second!)).toBe(true);
  });

  it("a job that keeps crashing workers ends in the DLQ after maxAttempts", async () => {
    await queue.enqueue("crashy", {}, { maxAttempts: 2 });
    await queue.claim(1, 60);
    await sleep(100);
    await queue.claim(1, 60); // attempt 2 also "crashes"
    await sleep(100);
    expect(await queue.claim(1, 60)).toEqual([]); // reclaimed into the DLQ, not run a third time
    expect(await queue.stats()).toMatchObject({ dead: 1, active: 0, waiting: 0 });
    expect((await queue.deadJobs())[0]).toMatchObject({ type: "crashy", attempts: 2, lastError: expect.stringContaining("visibility timeout") });
  });

  it("the heartbeat keeps a slow job from being reclaimed", async () => {
    await queue.enqueue("slow", {});
    let runs = 0;
    const w = new Worker(
      queue,
      async () => {
        runs++;
        await sleep(700); // far longer than the 200 ms visibility
      },
      { visibilityMs: 200, pollMs: 10 },
    );
    const thief = new Worker(queue, async () => void runs++, { visibilityMs: 200, pollMs: 10 });
    w.start();
    await sleep(30);
    thief.start();
    await until(() => w.metrics.succeeded === 1);
    await Promise.all([w.stop(), thief.stop()]);
    expect(runs).toBe(1);
    expect(w.metrics.lostOwnership).toBe(0);
  });
});

describe("retries, poison jobs and the DLQ", () => {
  it("retries with backoff until the handler succeeds", async () => {
    await queue.enqueue("flaky", {}, { maxAttempts: 5 });
    const times: number[] = [];
    const w = new Worker(
      queue,
      async (job) => {
        times.push(Date.now());
        if (job.attempt < 3) throw new Error(`boom ${job.attempt}`);
      },
      { pollMs: 10, backoff: { baseMs: 100, capMs: 1000 }, random: () => 1 },
    );
    w.start();
    await until(() => w.metrics.succeeded === 1);
    await w.stop();
    expect(times).toHaveLength(3);
    expect(times[1]! - times[0]!).toBeGreaterThanOrEqual(90); // ~100 ms (jitter factor 1)
    expect(times[2]! - times[1]!).toBeGreaterThanOrEqual(190); // ~200 ms: doubled
    expect(w.metrics).toMatchObject({ succeeded: 1, retried: 2, dead: 0 });
    expect(await queue.stats()).toEqual({ waiting: 0, delayed: 0, active: 0, dead: 0 });
  });

  it("a poison job goes to the DLQ after N attempts, keeps its last error, and can be retried by an operator", async () => {
    await queue.enqueue("poison", { id: 7 }, { maxAttempts: 3 });
    let runs = 0;
    let mode: "fail" | "ok" = "fail";
    const w = new Worker(
      queue,
      async () => {
        runs++;
        if (mode === "fail") throw new Error("always broken");
      },
      { pollMs: 10, backoff: { baseMs: 10, capMs: 20 } },
    );
    w.start();
    await until(async () => (await queue.stats()).dead === 1);
    expect(runs).toBe(3);
    expect(await queue.deadJobs()).toEqual([
      expect.objectContaining({ type: "poison", payload: { id: 7 }, attempts: 3, lastError: "Error: always broken" }),
    ]);
    mode = "ok";
    const dead = (await queue.deadJobs())[0]!;
    expect(await queue.retryDead(dead.id)).toBe(true);
    expect(await queue.retryDead(dead.id)).toBe(false);
    await until(() => w.metrics.succeeded === 1);
    await w.stop();
    expect((await queue.stats()).dead).toBe(0);
  });

  it("NonRetryableError skips the remaining attempts", async () => {
    await queue.enqueue("bad-input", {}, { maxAttempts: 10 });
    let runs = 0;
    const w = new Worker(queue, async () => {
      runs++;
      throw new NonRetryableError("payload is invalid");
    }, { pollMs: 10 });
    w.start();
    await until(async () => (await queue.stats()).dead === 1);
    await w.stop();
    expect(runs).toBe(1);
  });
});

describe("dedupe keys", () => {
  it("ignores a second enqueue with the same key, even after the first finished", async () => {
    const a = await queue.enqueue("t", { v: 1 }, { dedupe: { key: "evt-1" } });
    const b = await queue.enqueue("t", { v: 2 }, { dedupe: { key: "evt-1" } });
    expect(a.created).toBe(true);
    expect(b).toEqual({ id: a.id, created: false });
    const [job] = await queue.claim(5, 1000);
    expect(job!.payload).toEqual({ v: 1 });
    await queue.ack(job!);
    expect((await queue.enqueue("t", { v: 3 }, { dedupe: { key: "evt-1" } })).created).toBe(false);
    expect((await queue.enqueue("t", { v: 4 }, { dedupe: { key: "evt-2" } })).created).toBe(true);
  });

  it("the key expires after its ttl", async () => {
    await queue.enqueue("t", {}, { dedupe: { key: "short", ttlMs: 100 } });
    await sleep(150);
    expect((await queue.enqueue("t", {}, { dedupe: { key: "short", ttlMs: 100 } })).created).toBe(true);
  });

  it("50 simultaneous enqueues of one key create exactly one job", async () => {
    const results = await Promise.all(Array.from({ length: 50 }, () => queue.enqueue("t", {}, { dedupe: { key: "same" } })));
    expect(results.filter((r) => r.created)).toHaveLength(1);
    expect(new Set(results.map((r) => r.id)).size).toBe(1);
  });
});

describe("graceful shutdown", () => {
  it("stop() lets running jobs finish and claims nothing new", async () => {
    for (let i = 0; i < 6; i++) await queue.enqueue("t", { i });
    let finished = 0;
    const w = new Worker(queue, async () => {
      await sleep(200);
      finished++;
    }, { concurrency: 2, pollMs: 10 });
    w.start();
    await until(() => w.metrics.inFlight === 2);
    await w.stop(5000);
    expect(finished).toBe(2);
    expect(await queue.stats()).toMatchObject({ waiting: 4, active: 0 });
  });

  it("when jobs outlive the shutdown timeout they are handed back immediately (attempt not consumed)", async () => {
    await queue.enqueue("slow", {}, { maxAttempts: 1 });
    const w = new Worker(queue, async () => { await sleep(1500); }, { concurrency: 1, pollMs: 10, visibilityMs: 60_000 });
    w.start();
    await until(() => w.metrics.inFlight === 1);
    await w.stop(100);
    expect(await queue.stats()).toMatchObject({ waiting: 1, active: 0, dead: 0 });
    const [again] = await queue.claim(1, 1000);
    expect(again!.attempt).toBe(1); // the aborted run did not count
  });
});

describe("chaos: workers killed with SIGKILL at random moments", () => {
  it("300 jobs all complete, and the queue ends empty with an empty DLQ", async () => {
    const total = 300;
    for (let i = 0; i < total; i++) await queue.enqueue("t", { n: i }, { maxAttempts: 50 });
    const script = resolve(__dirname, "chaos-worker.ts");
    const children = new Set<ChildProcess>();
    const spawnOne = () => {
      const child = spawn(process.execPath, ["--import", "tsx", script], {
        env: { ...process.env, QUEUE: queue.name, REDIS_URL },
        stdio: "ignore",
        cwd: resolve(__dirname, ".."),
      });
      children.add(child);
      child.on("exit", () => children.delete(child));
    };
    for (let i = 0; i < 4; i++) spawnOne();

    let kills = 0;
    const end = Date.now() + 6000;
    while (Date.now() < end && (await redis.scard(`done:${queue.name}`)) < total) {
      await sleep(350);
      const victims = [...children];
      if (victims.length > 0) {
        victims[Math.floor(Math.random() * victims.length)]!.kill("SIGKILL"); // no cleanup, no goodbye
        kills++;
        spawnOne();
      }
    }
    // let a few survivors finish the rest without further violence
    await until(async () => (await redis.scard(`done:${queue.name}`)) === total, 20_000);
    await until(async () => {
      const s = await queue.stats();
      return s.waiting + s.delayed + s.active === 0;
    }, 10_000);
    children.forEach((c) => c.kill("SIGTERM"));

    expect(kills).toBeGreaterThanOrEqual(3); // the test really did kill workers
    expect(await redis.scard(`done:${queue.name}`)).toBe(total);
    expect((await queue.stats()).dead).toBe(0);
    // at-least-once: some jobs probably ran twice (crash after the work, before the ack); never fewer than total
    expect(Number(await redis.get(`runs:${queue.name}`))).toBeGreaterThanOrEqual(total);
    await redis.del(`done:${queue.name}`, `runs:${queue.name}`);
  }, 60_000);
});
