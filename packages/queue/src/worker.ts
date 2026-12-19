import { backoffDelay } from "./backoff";
import type { ClaimedJob, Queue } from "./queue";

/** Throw this from a handler when retrying cannot help (bad payload, missing record): the job goes straight to the DLQ. */
export class NonRetryableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NonRetryableError";
  }
}

export interface WorkerOptions {
  /** Jobs processed at the same time by this worker. Default 5. */
  concurrency?: number;
  /** How long a claimed job stays invisible. A heartbeat renews it while the handler runs. Default 30 s. */
  visibilityMs?: number;
  /** How long to sleep when the queue is empty. Default 250 ms. */
  pollMs?: number;
  backoff?: { baseMs?: number; capMs?: number };
  onError?: (err: unknown, job: ClaimedJob) => void;
  /** Injected for tests. */
  random?: () => number;
}

export interface WorkerMetrics {
  claimed: number;
  succeeded: number;
  retried: number;
  dead: number;
  /** Handler finished but another worker already owned the job (our visibility lapsed). The job may run twice. */
  lostOwnership: number;
  inFlight: number;
  handlerMsTotal: number;
}

export type Handler = (job: ClaimedJob) => Promise<void>;

/**
 * Polls a queue and runs a handler for each job. Each worker is one loop; run several (in one
 * process or many) for more throughput: the atomic claim guarantees no job is handed out twice at
 * the same time, and the visibility timeout recovers jobs from workers that die.
 */
export class Worker {
  private running = false;
  private wake: () => void = () => undefined;
  private stopped: Promise<void> = Promise.resolve();
  private loop: Promise<void> | null = null;
  private readonly inFlight = new Map<string, { job: ClaimedJob; done: Promise<void> }>();
  readonly metrics: WorkerMetrics = { claimed: 0, succeeded: 0, retried: 0, dead: 0, lostOwnership: 0, inFlight: 0, handlerMsTotal: 0 };
  private readonly o: Required<Omit<WorkerOptions, "onError" | "backoff">> & Pick<WorkerOptions, "onError" | "backoff">;

  constructor(
    private readonly queue: Queue,
    private readonly handler: Handler,
    opts: WorkerOptions = {},
  ) {
    this.o = {
      concurrency: opts.concurrency ?? 5,
      visibilityMs: opts.visibilityMs ?? 30_000,
      pollMs: opts.pollMs ?? 250,
      random: opts.random ?? Math.random,
      ...(opts.backoff ? { backoff: opts.backoff } : {}),
      ...(opts.onError ? { onError: opts.onError } : {}),
    };
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.stopped = new Promise<void>((resolve) => (this.wake = resolve));
    this.loop = this.run();
  }

  /**
   * GRACEFUL SHUTDOWN: stop claiming, let running jobs finish for up to `timeoutMs`, then hand any
   * still-running job back to the queue (so another worker picks it up at once instead of after the
   * visibility timeout). The handler of a handed-back job may still be running: handlers must be idempotent.
   */
  async stop(timeoutMs = 10_000): Promise<void> {
    this.running = false;
    this.wake(); // interrupt the loop's sleep / wait-for-room so stopping never waits for a running job
    await this.loop;
    const pending = [...this.inFlight.values()];
    if (pending.length === 0) return;
    let timer: NodeJS.Timeout | undefined;
    const timedOut = await Promise.race([
      Promise.all(pending.map((p) => p.done)).then(() => false),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(true), timeoutMs);
      }),
    ]);
    clearTimeout(timer);
    if (timedOut) {
      await Promise.all([...this.inFlight.values()].map((p) => this.queue.release(p.job).catch(() => false)));
    }
  }

  private async run(): Promise<void> {
    while (this.running) {
      const room = this.o.concurrency - this.inFlight.size;
      let claimed: ClaimedJob[] = [];
      if (room > 0) {
        try {
          claimed = await this.queue.claim(room, this.o.visibilityMs);
        } catch (err) {
          this.o.onError?.(err, { id: "-", type: "claim", payload: null, attempt: 0 });
        }
      }
      for (const job of claimed) {
        this.metrics.claimed++;
        const done = this.process(job).finally(() => {
          this.inFlight.delete(job.id);
          this.metrics.inFlight = this.inFlight.size;
        });
        this.inFlight.set(job.id, { job, done });
        this.metrics.inFlight = this.inFlight.size;
      }
      if (claimed.length === 0) await this.sleep(this.o.pollMs * (0.5 + this.o.random()));
      else if (this.inFlight.size >= this.o.concurrency) await Promise.race([this.stopped, ...[...this.inFlight.values()].map((p) => p.done)]);
    }
  }

  private async process(job: ClaimedJob): Promise<void> {
    const started = Date.now();
    // Heartbeat: keep the job invisible while a slow handler runs. Stops on completion.
    const beat = setInterval(() => {
      this.queue.extend(job, this.o.visibilityMs).catch(() => undefined);
    }, Math.max(50, Math.floor(this.o.visibilityMs / 3)));
    try {
      await this.handler(job);
      this.metrics.handlerMsTotal += Date.now() - started;
      if (await this.queue.ack(job)) this.metrics.succeeded++;
      else this.metrics.lostOwnership++;
    } catch (err) {
      this.metrics.handlerMsTotal += Date.now() - started;
      this.o.onError?.(err, job);
      const message = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
      const retryIn = err instanceof NonRetryableError ? -1 : backoffDelay(job.attempt, this.o.backoff, this.o.random);
      try {
        const result = await this.queue.fail(job, message, retryIn);
        if (result === "retry") this.metrics.retried++;
        else if (result === "dead") this.metrics.dead++;
        else this.metrics.lostOwnership++;
      } catch (failErr) {
        this.o.onError?.(failErr, job); // Redis trouble: the visibility timeout will recover the job
      }
    } finally {
      clearInterval(beat);
    }
  }

  /** Sleep that ends early when the worker is stopped. */
  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const t = setTimeout(resolve, ms);
      void this.stopped.then(() => {
        clearTimeout(t);
        resolve();
      });
    });
  }
}
