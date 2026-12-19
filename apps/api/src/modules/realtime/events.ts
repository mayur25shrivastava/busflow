import type { Redis } from "ioredis";
import type { Logger } from "@busflow/observability";

export const tripChannel = (tripId: string) => `rt:trip:${tripId}`;

/**
 * Publishes "something about this trip's seats changed" on a Redis pub/sub channel.
 *
 * It is a HINT, not data: subscribers re-read the seat map. That keeps the stream trivially correct (a lost,
 * duplicated or reordered hint costs at most one redundant refetch) and means no per-client state has to be
 * kept in sync (ADR 0016). Pub/sub is fire-and-forget by design; failures are logged and never fail a booking.
 */
export class TripEvents {
  constructor(
    private readonly redis: Pick<Redis, "publish">,
    private readonly log: Logger,
  ) {}

  tripChanged(tripId: string): void {
    this.redis.publish(tripChannel(tripId), String(Date.now())).catch((err: Error) => this.log.debug({ err: err.message, tripId }, "realtime publish failed"));
  }
}
