import type { Logger } from "@busflow/observability";
import { NonRetryableError, type ClaimedJob } from "@busflow/queue";
import { Types } from "mongoose";
import { BookingModel, TripModel } from "../db/models";
import type { JobScheduler } from "../jobs/scheduler";
import type { BookingService } from "../modules/bookings/booking.service";
import type { NotificationService } from "../modules/notifications/notification.service";
import { rupees } from "../modules/notifications/notification.service";
import { EVENTS } from "../modules/outbox/events";
import type { WaitlistService } from "../modules/waitlist/waitlist.service";

/**
 * One handler per job type. EVERY handler is idempotent, because the queue is at-least-once: a job can
 * run twice (a worker died after the work but before the ack; a duplicate event). Each handler either
 * re-reads current state and acts only if needed, or writes through a compare-and-set / unique key.
 *
 *   hold.expire            expire a booking whose hold ran out (reschedules itself if payment extended the hold)
 *   booking.confirmed      notify; mark the waitlist entry CONVERTED
 *   booking.cancelled      notify the passenger; if it was a waitlist offer, close the entry
 *   booking.expired        close the waitlist entry of an offer that lapsed
 *   booking.refunded       notify
 *   inventory.freed        promote the waitlist of that trip
 *   trip.cancelled         cancel + refund every booking of the trip, cancel its waitlist
 *   sweep / reconcile      safety nets (see maintenance.ts)
 */
export class JobHandlers {
  constructor(
    private readonly log: Logger,
    private readonly bookings: BookingService,
    private readonly waitlist: WaitlistService,
    private readonly notifications: NotificationService,
    private readonly scheduler: JobScheduler,
    private readonly realtime?: { tripChanged(tripId: string): void },
    private readonly waitingRoom?: { leave(tripId: string, userId: string, cfg: { enabled: boolean; maxActive: number }): Promise<void> },
  ) {}

  readonly handle = async (job: ClaimedJob): Promise<void> => {
    const p = job.payload as Record<string, unknown>;
    switch (job.type) {
      case "hold.expire":
        return this.holdExpire(this.id(p, "bookingId"));
      case EVENTS.bookingConfirmed:
        return this.onConfirmed(p);
      case EVENTS.bookingCancelled:
        return this.onCancelled(p);
      case EVENTS.bookingExpired:
        if (typeof p.tripId === "string") this.realtime?.tripChanged(p.tripId);
        await this.waitlist.onOfferBookingEnded(this.id(p, "bookingId"), "expired");
        return;
      case EVENTS.bookingRefunded:
        return this.onRefunded(p);
      case EVENTS.inventoryFreed:
      case "waitlist.promote":
        this.realtime?.tripChanged(String(this.id(p, "tripId")));
        await this.waitlist.promote(this.id(p, "tripId"));
        return;
      case EVENTS.tripCancelled:
        return this.onTripCancelled(this.id(p, "tripId"));
      case "sweep":
        return this.sweep();
      case "reconcile":
        this.log.info(await this.bookings.reconcileHolds(), "hold reconciliation finished");
        return;
      default:
        throw new NonRetryableError(`unknown job type: ${job.type}`);
    }
  };

  private id(p: Record<string, unknown>, field: string): Types.ObjectId {
    const v = p[field];
    if (typeof v !== "string" || !Types.ObjectId.isValid(v)) throw new NonRetryableError(`payload.${field} is not an id`);
    return new Types.ObjectId(v);
  }

  private async holdExpire(bookingId: Types.ObjectId): Promise<void> {
    const r = await this.bookings.expireIfDue(bookingId);
    if (r.rescheduleAt) await this.scheduler.scheduleHoldExpiry(String(bookingId), r.rescheduleAt);
  }

  private async onConfirmed(p: Record<string, unknown>): Promise<void> {
    const bookingId = this.id(p, "bookingId");
    // Post-commit, so a viewer that refetches now sees the seat as booked.
    if (typeof p.tripId === "string") this.realtime?.tripChanged(p.tripId);
    await this.waitlist.onBookingConfirmed(bookingId);
    await this.releaseAdmission(p);
    await this.notifications.notify(this.id(p, "userId"), {
      key: `booking.confirmed:${bookingId}`,
      type: "booking.confirmed",
      title: "Booking confirmed",
      body: `Your booking is confirmed (${rupees(Number(p.amount))}).${p.late ? " Your payment arrived after the hold expired, but the seats were still free." : ""}`,
      data: { bookingId: String(bookingId) },
    });
  }

  /** A paid booking has finished its trip through the funnel: free the waiting-room slot for the next person. */
  private async releaseAdmission(p: Record<string, unknown>): Promise<void> {
    if (!this.waitingRoom || typeof p.tripId !== "string" || typeof p.userId !== "string") return;
    const trip = await TripModel.findById(p.tripId, "waitingRoom").lean();
    if (trip?.waitingRoom?.enabled) await this.waitingRoom.leave(p.tripId, p.userId, trip.waitingRoom);
  }

  private async onCancelled(p: Record<string, unknown>): Promise<void> {
    const bookingId = this.id(p, "bookingId");
    if (typeof p.tripId === "string") this.realtime?.tripChanged(p.tripId); // seats came back: viewers refetch
    await this.waitlist.onOfferBookingEnded(bookingId, "cancelled");
    const tripCancelled = p.reason === "trip_cancelled";
    const refund = Number(p.refundAmount ?? 0);
    await this.notifications.notify(this.id(p, "userId"), {
      key: `booking.cancelled:${bookingId}`,
      type: "booking.cancelled",
      title: tripCancelled ? "Your trip was cancelled" : "Booking cancelled",
      body: tripCancelled
        ? refund > 0
          ? `The operator cancelled this trip. A full refund of ${rupees(refund)} is on its way.`
          : "The operator cancelled this trip."
        : refund > 0
          ? `Your booking was cancelled. A refund of ${rupees(refund)} is on its way.`
          : "Your booking was cancelled.",
      data: { bookingId: String(bookingId), refundAmount: refund, reason: p.reason },
    });
  }

  private async onRefunded(p: Record<string, unknown>): Promise<void> {
    const bookingId = this.id(p, "bookingId");
    await this.notifications.notify(this.id(p, "userId"), {
      key: `booking.refunded:${bookingId}`,
      type: "booking.refunded",
      title: "Refund issued",
      body: `${rupees(Number(p.refundAmount))} has been refunded to your original payment method.`,
      data: { bookingId: String(bookingId) },
    });
  }

  /** Fan-out for a cancelled trip. Retried as a whole if any booking fails; per-booking work is idempotent. */
  private async onTripCancelled(tripId: Types.ObjectId): Promise<void> {
    this.realtime?.tripChanged(String(tripId));
    await this.waitlist.cancelAllForTrip(tripId);
    const ids = await BookingModel.find({ tripId, state: { $in: ["HELD", "PAYMENT_PENDING", "CONFIRMED"] } }, "_id").limit(5000).lean();
    const failures: string[] = [];
    for (const { _id } of ids) {
      try {
        await this.bookings.cancelByOperator(_id);
      } catch (err) {
        failures.push(`${_id}: ${(err as Error).message}`);
      }
    }
    this.log.info({ tripId: String(tripId), bookings: ids.length, failures: failures.length }, "trip cancellation fan-out");
    if (failures.length > 0) throw new Error(`could not cancel ${failures.length} booking(s): ${failures.slice(0, 3).join("; ")}`);
  }

  /** Safety net for everything the event path might miss. */
  private async sweep(): Promise<void> {
    const expired = await this.bookings.sweepExpired();
    const refunded = await this.bookings.retryPendingRefunds();
    const reconciled = await this.bookings.reconcilePayments();
    let offered = 0;
    for (const tripId of await this.waitlist.tripsWithWaiting()) offered += (await this.waitlist.promote(tripId)).offered;
    if (expired || refunded || offered || reconciled.recovered) this.log.info({ expired, refunded, offered, recoveredPayments: reconciled.recovered }, "sweep");
  }
}
