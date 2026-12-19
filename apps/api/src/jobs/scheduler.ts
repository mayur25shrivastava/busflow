import type { Queue } from "@busflow/queue";
import type { HoldExpiryScheduler } from "../modules/bookings/booking.service";

/** Name of the one queue the application uses; job `type` selects the handler. */
export const APP_QUEUE = "busflow";

/**
 * The application's way of putting jobs on the queue (the queue package itself knows nothing
 * about bookings). Job types are listed in worker/handlers.ts.
 */
export class JobScheduler implements HoldExpiryScheduler {
  constructor(readonly queue: Queue) {}

  /**
   * Delayed job that fires just after the hold's deadline. The 1 s grace absorbs small differences
   * between Redis's clock (which sets the deadline) and this server's clock. The dedupe key includes
   * the deadline so an extended hold (payment started) gets a fresh job while a repeat for the same
   * deadline is ignored.
   */
  async scheduleHoldExpiry(bookingId: string, at: Date): Promise<void> {
    const delayMs = Math.max(0, at.getTime() - Date.now()) + 1000;
    await this.queue.enqueue(
      "hold.expire",
      { bookingId },
      { delayMs, maxAttempts: 8, dedupe: { key: `hold.expire:${bookingId}:${at.getTime()}`, ttlMs: delayMs + 3600_000 } },
    );
  }

  /** Safety-net jobs from the maintenance timer: at most one per time window, however many workers run it. */
  async enqueueMaintenance(type: "sweep" | "reconcile", windowMs: number): Promise<void> {
    const bucket = Math.floor(Date.now() / windowMs);
    await this.queue.enqueue(type, {}, { maxAttempts: 3, dedupe: { key: `${type}:${bucket}`, ttlMs: windowMs * 2 } });
  }
}
