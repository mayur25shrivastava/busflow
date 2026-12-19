import type { Logger } from "@busflow/observability";
import { Worker } from "@busflow/queue";
import type { Config } from "../config";
import type { Services } from "../services";
import { JobHandlers } from "./handlers";
import { OutboxRelay } from "./outbox-relay";

export interface WorkerRuntime {
  handlers: JobHandlers;
  relay: OutboxRelay;
  worker: Worker;
  stop(timeoutMs?: number): Promise<void>;
}

/**
 * Starts everything a worker process does: the outbox relay, the queue consumer, and the maintenance timer
 * that enqueues the safety-net jobs. Used by the standalone worker (worker.ts) and, when WORKERS_IN_API=true,
 * by the API process. Several instances may run at once: claims are atomic, enqueues are deduped.
 */
export function startWorkerRuntime(deps: { config: Config; log: Logger; services: Services }): WorkerRuntime {
  const { config, log, services } = deps;
  const handlers = new JobHandlers(log, services.bookings, services.waitlist, services.notifications, services.scheduler, services.realtime, services.waitingRoom);
  const relay = new OutboxRelay(log, services.queue, config.OUTBOX_POLL_MS);
  const worker = new Worker(services.queue, handlers.handle, {
    concurrency: config.WORKER_CONCURRENCY,
    visibilityMs: config.QUEUE_VISIBILITY_SECONDS * 1000,
    onError: (err, job) => log.warn({ err: err instanceof Error ? err.message : String(err), jobType: job.type, jobId: job.id, attempt: job.attempt }, "job failed"),
  });
  relay.start();
  worker.start();

  let maintenance: NodeJS.Timeout | undefined;
  if (config.SWEEP_INTERVAL_SECONDS > 0) {
    const windowMs = config.SWEEP_INTERVAL_SECONDS * 1000;
    const tick = () => {
      services.scheduler.enqueueMaintenance("sweep", windowMs).catch((e: Error) => log.warn({ err: e.message }, "could not enqueue sweep"));
      services.scheduler.enqueueMaintenance("reconcile", Math.max(60_000, windowMs * 4)).catch(() => undefined);
    };
    tick(); // a reconcile at startup rebuilds holds after a Redis restart
    maintenance = setInterval(tick, windowMs);
    maintenance.unref();
  }

  return {
    handlers,
    relay,
    worker,
    async stop(timeoutMs = 10_000) {
      if (maintenance) clearInterval(maintenance);
      await relay.stop();
      await worker.stop(timeoutMs);
    },
  };
}
