import { Worker, type ClaimedJob } from "@busflow/queue";
import { OutboxModel } from "../src/db/models";
import { JobHandlers } from "../src/worker/handlers";
import { OutboxRelay } from "../src/worker/outbox-relay";
import { sleep } from "./util";
import type { TestContext } from "./helpers";

/**
 * Runs the real worker pieces (relay + handlers + queue consumer) inside the test process so tests can
 * `await settle()` instead of sleeping. Nothing is mocked: same Redis queue, same Mongo, same handlers.
 */
export function makeWorkers(ctx: TestContext, opts: { concurrency?: number; wrap?: (inner: (job: ClaimedJob) => Promise<void>) => (job: ClaimedJob) => Promise<void> } = {}) {
  const { services } = ctx;
  const handlers = new JobHandlers(ctx.log, services.bookings, services.waitlist, services.notifications, services.scheduler, services.realtime, services.waitingRoom);
  const relay = new OutboxRelay(ctx.log, services.queue, 20);
  const worker = new Worker(services.queue, opts.wrap ? opts.wrap(handlers.handle) : handlers.handle, {
    concurrency: opts.concurrency ?? 4,
    pollMs: 15,
    visibilityMs: 5000,
    backoff: { baseMs: 20, capMs: 100 },
  });

  /** Wait until nothing is pending: no unpublished outbox rows and no waiting/active jobs (delayed jobs are ignored). */
  async function settle(timeoutMs = 15_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    let quiet = 0;
    while (Date.now() < deadline) {
      await relay.runOnce();
      const [pending, stats] = [await OutboxModel.countDocuments({ status: "PENDING" }), await services.queue.stats()];
      if (pending === 0 && stats.waiting === 0 && stats.active === 0) {
        if (++quiet >= 3) return; // a handler may enqueue follow-up work; require a few quiet passes
      } else quiet = 0;
      await sleep(25);
    }
    throw new Error("settle() timed out: queue did not drain");
  }

  return {
    handlers,
    relay,
    worker,
    settle,
    start: () => {
      relay.start();
      worker.start();
    },
    stop: async () => {
      await relay.stop();
      await worker.stop(2000);
    },
  };
}
