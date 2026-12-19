import type { Logger } from "@busflow/observability";
import type { Queue } from "@busflow/queue";
import { OutboxModel } from "../db/models";

/**
 * Publishes outbox rows to the job queue. At-least-once by construction: a row is marked PUBLISHED only
 * AFTER the job is enqueued, so a crash in between re-publishes it on restart; the dedupe key
 * `outbox:<id>` makes that second enqueue a no-op while the key lives (7 days), and consumers are
 * idempotent for the rest. Several relays can run at once for the same reason.
 *
 * ORDER: rows are published oldest first but handled by competing workers, so consumers must not
 * assume order. They re-read current state instead of trusting the event's snapshot.
 */
export class OutboxRelay {
  private timer: NodeJS.Timeout | undefined;
  private running = false;
  private inFlight: Promise<number> | undefined;

  constructor(
    private readonly log: Logger,
    private readonly queue: Queue,
    private readonly pollMs: number,
    private readonly batch = 100,
  ) {}

  /** One pass; returns how many events were published. Exposed so tests can drive it deterministically. */
  async runOnce(): Promise<number> {
    const rows = await OutboxModel.find({ status: "PENDING" }).sort({ createdAt: 1, _id: 1 }).limit(this.batch).lean();
    let published = 0;
    for (const row of rows) {
      try {
        await this.queue.enqueue(
          row.type,
          { outboxId: String(row._id), aggregateId: row.aggregateId, ...((row.payload as Record<string, unknown>) ?? {}) },
          { maxAttempts: 8, dedupe: { key: `outbox:${row._id}`, ttlMs: 7 * 24 * 3600_000 } },
        );
        await OutboxModel.updateOne({ _id: row._id, status: "PENDING" }, { $set: { status: "PUBLISHED", publishedAt: new Date() } });
        published++;
      } catch (err) {
        this.log.warn({ err: (err as Error).message, outboxId: String(row._id) }, "outbox publish failed; will retry");
        await OutboxModel.updateOne({ _id: row._id }, { $inc: { attempts: 1 }, $set: { lastError: (err as Error).message.slice(0, 500) } }).catch(() => undefined);
      }
    }
    return published;
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    const tick = () => {
      if (!this.running) return;
      this.inFlight = this.runOnce();
      void this.inFlight
        .catch((err: Error) => this.log.warn({ err: err.message }, "outbox relay pass failed"))
        .then((n) => {
          // keep draining without waiting when there was a full batch
          this.timer = setTimeout(tick, typeof n === "number" && n >= this.batch ? 0 : this.pollMs);
        });
    };
    tick();
  }

  async stop(): Promise<void> {
    this.running = false;
    if (this.timer) clearTimeout(this.timer);
    await this.inFlight?.catch(() => undefined);
  }
}
