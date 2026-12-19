import type { Logger } from "@busflow/observability";
import { ERROR_CODES, MAX_ACTIVE_WAITLIST_ENTRIES, type JoinWaitlistInput } from "@busflow/shared";
import { segMask } from "@busflow/inventory";
import type { Types } from "mongoose";
import { CounterModel, RouteModel, SeatInventoryModel, TripModel, WaitlistEntryModel } from "../../db/models";
import { AppError, badRequest, conflict, notFound } from "../../errors";
import type { AuthUser } from "../../middleware/auth";
import { toObjectId } from "../../utils/http";
import type { BookingService } from "../bookings/booking.service";
import type { HoldStore } from "../bookings/hold.store";
import type { NotificationService} from "../notifications/notification.service";
import { rupees } from "../notifications/notification.service";

export interface WaitlistLean {
  _id: Types.ObjectId;
  tripId: Types.ObjectId;
  userId: Types.ObjectId;
  fromStopId: Types.ObjectId;
  toStopId: Types.ObjectId;
  fromIdx: number;
  toIdx: number;
  segMask: number;
  seatCount: number;
  seq: number;
  state: "WAITING" | "OFFERED" | "CONVERTED" | "EXPIRED" | "CANCELLED";
  offeredBookingId?: Types.ObjectId;
  offerExpiresAt?: Date;
  createdAt: Date;
}

export const serializeEntry = (e: WaitlistLean) => ({
  id: String(e._id),
  tripId: String(e.tripId),
  fromStopId: String(e.fromStopId),
  toStopId: String(e.toStopId),
  seatCount: e.seatCount,
  state: e.state,
  position: undefined as number | undefined,
  offeredBookingId: e.offeredBookingId ? String(e.offeredBookingId) : null,
  offerExpiresAt: e.offerExpiresAt ? e.offerExpiresAt.toISOString() : null,
  createdAt: e.createdAt.toISOString(),
});

/**
 * WAITLIST. A passenger who wants seats on a sold-out (trip, from, to) joins in strict arrival order
 * (`seq`). When seats free up, the PROMOTER (run by an `inventory.freed` event, plus a safety-net sweep)
 * walks the line from the front and gives each entry an OFFER: an ordinary HELD booking in the
 * passenger's name that they can pay for like any other (ADR 0011).
 *
 * Why this cannot double-promote: the offer booking's id derives from the entry id (so two promoter runs
 * create at most one booking), and the entry moves WAITING -> OFFERED by compare-and-set (so exactly one
 * run records the offer). An entry gets ONE offer: if it lapses unpaid the entry is EXPIRED (rejoin to try again).
 *
 * Fairness: strict FIFO among entries that FIT. An entry needing more seats than are free is skipped but keeps
 * its place, so a big party at the front cannot block a single traveller behind it when one seat frees up.
 */
export class WaitlistService {
  constructor(
    private readonly log: Logger,
    private readonly bookings: BookingService,
    private readonly holds: HoldStore,
    private readonly notifications: NotificationService,
    private readonly offerTtlSeconds: number,
    private readonly onOffer?: (bookingId: string, at: Date) => Promise<void>,
  ) {}

  /* ------------------------------ passenger actions ------------------------------ */

  async join(user: AuthUser, input: JoinWaitlistInput): Promise<WaitlistLean> {
    const userId = toObjectId(user.id);
    const trip = await TripModel.findById(toObjectId(input.tripId, "tripId")).lean();
    if (!trip || trip.status !== "SCHEDULED") throw notFound("Trip");
    const route = await RouteModel.findById(trip.routeId).lean();
    const from = route?.stops.find((s) => String(s.stopId).toLowerCase() === input.from.toLowerCase());
    const to = route?.stops.find((s) => String(s.stopId).toLowerCase() === input.to.toLowerCase());
    if (!from || !to) throw badRequest("Both stops must be on this trip's route");
    if (from.index >= to.index) throw badRequest("The destination must come after the boarding stop on this trip's route");
    if (trip.departureAt.getTime() + from.minutesFromStart * 60_000 <= Date.now()) {
      throw new AppError(409, ERROR_CODES.TRIP_DEPARTED, "This bus has already left the boarding stop");
    }
    if (input.seatCount > trip.seatCount) throw badRequest("seatCount exceeds the seats on this bus");

    const seg = segMask(from.index, to.index, trip.segmentCount);
    // Advisory: if enough seats are free right now the passenger should just book them. Not airtight
    // (seats can fill a moment later), and it does not need to be: joining anyway is harmless.
    if ((await this.freeSeats(trip._id, seg)).length >= input.seatCount) {
      throw conflict(ERROR_CODES.WAITLIST_NOT_NEEDED, "Seats are available for this journey; book them instead of waiting");
    }
    const active = await WaitlistEntryModel.countDocuments({ userId, state: { $in: ["WAITING", "OFFERED"] } });
    if (active >= MAX_ACTIVE_WAITLIST_ENTRIES) {
      throw conflict(ERROR_CODES.WAITLIST_LIMIT, `You can wait for at most ${MAX_ACTIVE_WAITLIST_ENTRIES} journeys at once`);
    }

    const seq = (await CounterModel.findOneAndUpdate({ _id: "waitlist" }, { $inc: { value: 1 } }, { upsert: true, new: true }).lean())!.value;
    try {
      const doc = await WaitlistEntryModel.create({
        tripId: trip._id,
        userId,
        fromStopId: from.stopId,
        toStopId: to.stopId,
        fromIdx: from.index,
        toIdx: to.index,
        segMask: seg,
        seatCount: input.seatCount,
        seq,
        state: "WAITING",
      });
      return doc.toObject() as unknown as WaitlistLean;
    } catch (err) {
      if ((err as { code?: number }).code === 11000) throw conflict(ERROR_CODES.ALREADY_ON_WAITLIST, "You are already waiting for this journey");
      throw err;
    }
  }

  /** Leave the waitlist. If an offer is open its held seats are released (and offered to the next person). */
  async leave(user: AuthUser, id: string): Promise<WaitlistLean> {
    const entry = await this.loadOwned(user, id);
    if (entry.state === "CANCELLED") return entry;
    if (entry.state !== "WAITING" && entry.state !== "OFFERED") {
      throw conflict(ERROR_CODES.CONFLICT, `An entry that is ${entry.state} cannot be cancelled`);
    }
    const res = await WaitlistEntryModel.updateOne({ _id: entry._id, state: entry.state }, { $set: { state: "CANCELLED" }, $inc: { version: 1 } });
    if (res.matchedCount === 1 && entry.state === "OFFERED" && entry.offeredBookingId) {
      await this.bookings.releaseHeld(entry.offeredBookingId, "user");
    }
    return (await WaitlistEntryModel.findById(entry._id).lean<WaitlistLean>())!;
  }

  async list(user: AuthUser): Promise<(ReturnType<typeof serializeEntry>)[]> {
    const entries = await WaitlistEntryModel.find({ userId: toObjectId(user.id) }).sort({ createdAt: -1 }).limit(50).lean<WaitlistLean[]>();
    return Promise.all(
      entries.map(async (e) => {
        const out = serializeEntry(e);
        if (e.state === "WAITING") {
          out.position = 1 + (await WaitlistEntryModel.countDocuments({ tripId: e.tripId, state: "WAITING", seq: { $lt: e.seq }, fromIdx: { $lt: e.toIdx }, toIdx: { $gt: e.fromIdx } }));
        }
        return out;
      }),
    );
  }

  /* ---------------------------------- promoter ---------------------------------- */

  /** Offer freed seats to waiting passengers, front of the line first. Safe to run concurrently and repeatedly. */
  async promote(tripId: Types.ObjectId): Promise<{ offered: number; skipped: number }> {
    const trip = await TripModel.findById(tripId, "status").lean();
    if (!trip || trip.status !== "SCHEDULED") return { offered: 0, skipped: 0 };
    const entries = await WaitlistEntryModel.find({ tripId, state: "WAITING" }).sort({ seq: 1 }).limit(100).lean<WaitlistLean[]>();
    let offered = 0;
    let skipped = 0;
    for (const entry of entries) {
      const result = await this.holdSeatsFor(entry);
      if (result === "offered") offered++;
      else skipped++;
    }
    return { offered, skipped };
  }

  private async holdSeatsFor(entry: WaitlistLean): Promise<"offered" | "skipped"> {
    const held = await this.bookings.holdForWaitlist(entry);
    if (!held) return "skipped"; // no room for this party right now; keeps its place
    const { booking } = held;

    if (booking.state !== "HELD" && booking.state !== "PAYMENT_PENDING") {
      // An earlier offer for this entry already ended (crash before the entry was updated): treat it as lapsed.
      await this.expireEntry(entry._id, "WAITING");
      return "skipped";
    }
    const res = await WaitlistEntryModel.updateOne(
      { _id: entry._id, state: "WAITING" },
      { $set: { state: "OFFERED", offeredBookingId: booking._id, offerExpiresAt: booking.holdExpiresAt }, $inc: { version: 1 } },
    );
    if (res.matchedCount !== 1) {
      const current = await WaitlistEntryModel.findById(entry._id).lean<WaitlistLean>();
      const sameOffer = current?.state === "OFFERED" && String(current.offeredBookingId) === String(booking._id);
      if (!sameOffer && held.created) {
        // The passenger left (or it ended) while we were holding seats for them: give the seats back.
        await this.bookings.releaseHeld(booking._id, "user");
      }
      return "skipped";
    }
    await this.notifications.notify(entry.userId, {
      key: `waitlist.offered:${entry._id}`,
      type: "waitlist.offered",
      title: "Seats are available",
      body: `Seats opened up on your waitlisted journey. They are held for you until ${booking.holdExpiresAt.toISOString()}; pay ${rupees(booking.amount)} to confirm.`,
      data: { bookingId: String(booking._id), entryId: String(entry._id), expiresAt: booking.holdExpiresAt.toISOString() },
    });
    this.log.info({ entryId: String(entry._id), bookingId: String(booking._id) }, "waitlist offer made");
    return "offered";
  }

  /* ------------------------- reactions to booking events ------------------------- */

  /** The offered booking was paid for. */
  async onBookingConfirmed(bookingId: Types.ObjectId): Promise<boolean> {
    const res = await WaitlistEntryModel.updateOne({ offeredBookingId: bookingId, state: "OFFERED" }, { $set: { state: "CONVERTED" }, $inc: { version: 1 } });
    return res.matchedCount === 1;
  }

  /** The offered booking lapsed (hold expired or the passenger cancelled it): the entry is over. */
  async onOfferBookingEnded(bookingId: Types.ObjectId, reason: "expired" | "cancelled"): Promise<boolean> {
    const entry = await WaitlistEntryModel.findOneAndUpdate(
      { offeredBookingId: bookingId, state: "OFFERED" },
      { $set: { state: reason === "expired" ? "EXPIRED" : "CANCELLED" }, $inc: { version: 1 } },
      { new: true },
    ).lean<WaitlistLean>();
    if (!entry) return false;
    if (reason === "expired") {
      await this.notifications.notify(entry.userId, {
        key: `waitlist.offer_expired:${entry._id}`,
        type: "waitlist.offer_expired",
        title: "Your seat offer expired",
        body: "The seats were not paid for in time and have been offered to the next person. You can join the waitlist again.",
        data: { entryId: String(entry._id) },
      });
    }
    return true;
  }

  /** The operator cancelled the trip: nobody is waiting for it any more. */
  async cancelAllForTrip(tripId: Types.ObjectId): Promise<number> {
    const entries = await WaitlistEntryModel.find({ tripId, state: { $in: ["WAITING", "OFFERED"] } }).lean<WaitlistLean[]>();
    let n = 0;
    for (const e of entries) {
      const res = await WaitlistEntryModel.updateOne({ _id: e._id, state: e.state }, { $set: { state: "CANCELLED" }, $inc: { version: 1 } });
      if (res.matchedCount === 1) {
        n++;
        await this.notifications.notify(e.userId, {
          key: `waitlist.trip_cancelled:${e._id}`,
          type: "waitlist.trip_cancelled",
          title: "Trip cancelled",
          body: "The trip you were waiting for has been cancelled by the operator.",
          data: { entryId: String(e._id), tripId: String(tripId) },
        });
      }
    }
    return n;
  }

  /** Safety net: trips that still have waiting passengers (promote them even if an event was missed). */
  async tripsWithWaiting(limit = 200): Promise<Types.ObjectId[]> {
    const ids = await WaitlistEntryModel.distinct("tripId", { state: "WAITING" });
    return (ids as Types.ObjectId[]).slice(0, limit);
  }

  /* --------------------------------- helpers --------------------------------- */

  private async expireEntry(id: Types.ObjectId, from: WaitlistLean["state"]): Promise<void> {
    await WaitlistEntryModel.updateOne({ _id: id, state: from }, { $set: { state: "EXPIRED" }, $inc: { version: 1 } });
  }

  /** Seats free for `seg` counting both sold seats and live holds. */
  private async freeSeats(tripId: Types.ObjectId, seg: number): Promise<number[]> {
    const rows = await SeatInventoryModel.find({ tripId }).lean();
    const held = await this.holds.heldMasks(String(tripId), rows.map((r) => r.seatIndex)).catch(() => new Map<number, number>());
    return rows.filter((r) => ((r.mask | (held.get(r.seatIndex) ?? 0)) & seg) === 0).map((r) => r.seatIndex);
  }

  private async loadOwned(user: AuthUser, id: string): Promise<WaitlistLean> {
    const e = await WaitlistEntryModel.findById(toObjectId(id, "waitlist id")).lean<WaitlistLean>();
    if (!e || String(e.userId) !== user.id) throw notFound("Waitlist entry");
    return e;
  }
}
