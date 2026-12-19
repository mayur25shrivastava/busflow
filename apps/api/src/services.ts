import type { Redis } from "ioredis";
import type { Logger } from "@busflow/observability";
import { Queue } from "@busflow/queue";
import type { Config } from "./config";
import { APP_QUEUE, JobScheduler } from "./jobs/scheduler";
import { BookingService } from "./modules/bookings/booking.service";
import { HoldStore } from "./modules/bookings/hold.store";
import { NotificationService } from "./modules/notifications/notification.service";
import type { PaymentGateway } from "./modules/payments/gateway";
import { WaitingRoom } from "./modules/waitingroom/waitingroom.service";
import { TripEvents } from "./modules/realtime/events";
import { RateLimiter } from "./modules/ratelimit/limiter";
import { SearchCache } from "./modules/search/search.cache";
import { WaitlistService } from "./modules/waitlist/waitlist.service";

/**
 * The object graph shared by the API process and the worker process. Both build it from the same
 * code so they cannot drift apart (a booking expired by a worker follows exactly the rules of one
 * expired by the API).
 */
export function buildServices(deps: { config: Config; log: Logger; redis: Redis; gateway: PaymentGateway }) {
  const { config, log, redis, gateway } = deps;
  const searchCache = new SearchCache(redis, log);
  const holds = new HoldStore(redis);
  const limiter = new RateLimiter(redis, log, config.RATE_LIMIT_ENABLED);
  const queue = new Queue(redis, APP_QUEUE);
  const scheduler = new JobScheduler(queue);
  const realtime = new TripEvents(redis, log);
  const waitingRoom = new WaitingRoom(redis, config.WAITING_ROOM_ADMISSION_SECONDS, config.WAITING_ROOM_STALE_SECONDS);
  const notifications = new NotificationService(log);
  const bookings = new BookingService(log, holds, gateway, searchCache, {
    holdTtlSeconds: config.HOLD_TTL_SECONDS,
    paymentWindowSeconds: config.PAYMENT_WINDOW_SECONDS,
    offerTtlSeconds: config.OFFER_TTL_SECONDS,
    paymentReconcileAfterSeconds: config.PAYMENT_RECONCILE_AFTER_SECONDS,
    jobs: scheduler,
    realtime,
    admission: waitingRoom,
  });
  const waitlist = new WaitlistService(log, bookings, holds, notifications, config.OFFER_TTL_SECONDS);
  return { waitingRoom, realtime, limiter, searchCache, holds, queue, scheduler, notifications, bookings, waitlist };
}

export type Services = ReturnType<typeof buildServices>;
