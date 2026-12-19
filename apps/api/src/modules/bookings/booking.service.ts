import { createHash } from "node:crypto";
import mongoose, { Types, type ClientSession } from "mongoose";
import { ERROR_CODES, type HoldBookingInput } from "@busflow/shared";
import type { Logger } from "@busflow/observability";
import { segMask, segmentPrice } from "@busflow/inventory";
import { HOLDING_STATES, nextState, type BookingEvent, type BookingState } from "@busflow/state-machine";
import { BookingModel, OutboxModel, PaymentModel, RouteModel, SeatInventoryModel, TripModel } from "../../db/models";
import { EVENTS, type DomainEvent } from "../outbox/events";
import { AppError, badRequest, conflict, notFound, serviceUnavailable } from "../../errors";
import type { AuthUser } from "../../middleware/auth";
import { toObjectId } from "../../utils/http";
import type { PaymentGateway } from "../payments/gateway";
import type { TripChangeListener } from "../trips/trips.service";
import type { HoldStore } from "./hold.store";
import { refundAmount, refundPercent } from "./refund-policy";

/**
 * BOOKING SERVICE: the only code that moves a booking between states or touches seat inventory
 * for a sale. The rules it enforces, in one place:
 *
 *  1. TWO LAYERS OF SEAT PROTECTION.
 *     - Redis Lua holds (hold.store.ts) are the TEMPORARY layer: fast, all-or-nothing across
 *       seats, expire by themselves. They decide who gets to *try* to pay.
 *     - A MongoDB transaction with conditional bit operations is the DURABLE layer. A sale is
 *       only real when `seat_inventory.mask` has its bits set, and that update is conditioned on
 *       `$bitsAllClear` of the booking's segments, so even if Redis lost every hold, two sales
 *       of overlapping segments cannot both commit. Redis is an optimisation for contention;
 *       Mongo is the source of truth (ADR 0007).
 *  2. EVERY STATE CHANGE IS A COMPARE-AND-SET on (state, version), and the legal transitions
 *     come from the pure state machine. Concurrent actors (webhook, sweeper, user) therefore
 *     cannot both win: exactly one CAS matches, the others re-read and re-decide.
 *  3. EXTERNAL SIDE EFFECTS ARE IDEMPOTENT. Orders and refunds carry stable idempotency keys
 *     derived from our own ids, so retrying after a crash or timeout never duplicates money.
 *  4. MONEY WINS OVER EXPIRY. If a captured payment arrives for a booking whose hold already
 *     lapsed, we still confirm it when the seats are free (state machine: EXPIRED ->
 *     CONFIRMED); only when they are gone do we refund (ADR 0009).
 */

export interface BookingLean {
  _id: Types.ObjectId;
  userId: Types.ObjectId;
  tripId: Types.ObjectId;
  operatorId: Types.ObjectId;
  fromStopId: Types.ObjectId;
  toStopId: Types.ObjectId;
  fromIdx: number;
  toIdx: number;
  segMask: number;
  seatIndexes: number[];
  amount: number;
  state: BookingState;
  holdExpiresAt: Date;
  boardingAt: Date;
  serviceDate: string;
  idempotencyKey: string;
  paymentId?: Types.ObjectId;
  refundAmount?: number;
  version: number;
  history: { from: BookingState | null; to: BookingState; event: string; at: Date }[];
  createdAt: Date;
  updatedAt: Date;
}

export interface PaymentLean {
  _id: Types.ObjectId;
  bookingId: Types.ObjectId;
  userId: Types.ObjectId;
  provider: string;
  gatewayOrderId: string;
  gatewayPaymentId?: string;
  amount: number;
  currency: string;
  status: "CREATED" | "CAPTURED" | "FAILED" | "REFUND_PENDING" | "REFUNDED";
  refundAmount?: number;
  refundId?: string;
  refundReason?: string;
}

export interface CaptureData {
  paymentId: string;
  amount: number;
  currency: string;
}

export const serializeBooking = (b: BookingLean) => ({
  id: String(b._id),
  tripId: String(b.tripId),
  fromStopId: String(b.fromStopId),
  toStopId: String(b.toStopId),
  seatIndexes: [...b.seatIndexes].sort((x, y) => x - y),
  amount: b.amount,
  state: b.state,
  holdExpiresAt: b.holdExpiresAt.toISOString(),
  boardingAt: b.boardingAt.toISOString(),
  refundAmount: b.refundAmount ?? null,
  version: b.version,
  createdAt: b.createdAt.toISOString(),
  history: b.history.map((h) => ({ from: h.from, to: h.to, event: h.event, at: h.at.toISOString() })),
});

/** The caller's CAS lost a race; the operation re-reads the booking and decides again. */
class CasLost extends Error {}
/** A seat's bits were already set by another sale inside the commit transaction. */
class SeatsTaken extends Error {
  constructor(readonly seatIndex: number) {
    super(`seat ${seatIndex} already sold`);
  }
}

const isDuplicateKey = (err: unknown) => (err as { code?: number }).code === 11000;
const lower = (id: unknown) => String(id).toLowerCase();

/** Hold requests that never got their booking row inserted are only cleaned up after this age. */
const ORPHAN_GRACE_MS = 30_000;

/**
 * The booking id is derived from (user, Idempotency-Key). This is the whole idempotency
 * mechanism for creating a hold: the same user retrying with the same key always targets the
 * same booking id, so (a) the Redis acquire is naturally idempotent (a booking's own entry is
 * ignored), and (b) the second insert hits the unique `_id`, which tells us "already done".
 * No lock, no separate idempotency table, nothing to lose when Redis restarts (ADR 0008).
 */
export function bookingIdFor(userId: string, idempotencyKey: string): Types.ObjectId {
  return new Types.ObjectId(createHash("sha256").update(`${userId}:${idempotencyKey}`).digest().subarray(0, 12));
}

/** Schedules the delayed job that expires a booking's hold. Implemented by the queue layer. */
export interface HoldExpiryScheduler {
  scheduleHoldExpiry(bookingId: string, at: Date): Promise<void>;
}

export interface BookingServiceOptions {
  holdTtlSeconds: number;
  paymentWindowSeconds: number;
  /** How long a waitlist offer (a HELD booking) stays payable. */
  offerTtlSeconds: number;
  /** First time reconciliation asks the provider about an unpaid order; later looks back off exponentially. Default 120. */
  paymentReconcileAfterSeconds?: number;
  /** Optional: without it, expiry relies on the sweeper alone (tests, scripts). */
  jobs?: HoldExpiryScheduler;
  /** Optional: tells live viewers (SSE) that a trip's seats changed. */
  realtime?: { tripChanged(tripId: string): void };
  /** Optional admission gate for hot trips (the waiting room). Applies to new holds only, never to replays or waitlist offers. */
  admission?: { assertAdmitted(trip: { _id: unknown; waitingRoom?: { enabled: boolean; maxActive: number } | null }, userId: string): Promise<void> };
}

/** Why a booking ended: shapes notifications and the refund reason. */
export type CancelReason = "user" | "trip_cancelled";

const bookingFacts = (b: BookingLean) => ({
  bookingId: String(b._id),
  userId: String(b.userId),
  tripId: String(b.tripId),
  seatIndexes: b.seatIndexes,
  amount: b.amount,
});

export class BookingService {
  constructor(
    private readonly log: Logger,
    private readonly holds: HoldStore,
    private readonly gateway: PaymentGateway,
    private readonly listener: TripChangeListener | undefined,
    private readonly opts: BookingServiceOptions,
  ) {}

  /* ============================ create a hold ============================ */

  /**
   * Hold seats for `holdTtlSeconds`. Order of operations (each step's reason in brackets):
   *  0. replay check: a booking with this (user, key) already exists -> return it, touch nothing
   *  1. validate trip/stops/seats and price [fail early, cheaply]
   *  2. read the COMMITTED masks from MongoDB [the Lua script cannot see Mongo, so we pass them in]
   *  3. Lua acquire [atomic, all seats or none; the contention point]
   *  4. re-read committed masks [closes the window where a sale committed between 2 and 3]
   *  5. insert the booking as HELD [its unique _id makes concurrent retries collapse into one]
   */
  async hold(user: AuthUser, idempotencyKey: string, input: HoldBookingInput): Promise<{ booking: BookingLean; replayed: boolean }> {
    const userId = new Types.ObjectId(user.id);
    const bookingId = bookingIdFor(user.id, idempotencyKey);

    const existing = await BookingModel.findById(bookingId).lean<BookingLean>();
    if (existing) return { booking: this.assertSameRequest(existing, input), replayed: true };

    const trip = await TripModel.findById(toObjectId(input.tripId, "tripId")).lean();
    if (!trip || trip.status !== "SCHEDULED") throw notFound("Trip");
    await this.opts.admission?.assertAdmitted(trip, user.id); // hot trips: only people admitted from the waiting room may take new holds
    const route = await RouteModel.findById(trip.routeId).lean();
    if (!route) throw notFound("Trip");
    const from = route.stops.find((s) => lower(s.stopId) === lower(input.from));
    const to = route.stops.find((s) => lower(s.stopId) === lower(input.to));
    if (!from || !to) throw badRequest("Both stops must be on this trip's route");
    if (from.index >= to.index) throw badRequest("The destination must come after the boarding stop on this trip's route");

    const boardingAt = new Date(trip.departureAt.getTime() + from.minutesFromStart * 60_000);
    if (boardingAt.getTime() <= Date.now()) throw new AppError(409, ERROR_CODES.TRIP_DEPARTED, "This bus has already left the boarding stop");

    const seats = [...input.seatIndexes].sort((a, b) => a - b);
    if (seats.some((s) => s >= trip.seatCount)) throw badRequest("seatIndexes contains a seat this bus does not have");

    const seg = segMask(from.index, to.index, trip.segmentCount);
    const amount = segmentPrice(trip.segmentPrices, from.index, to.index) * seats.length;

    const committed = await this.committedMasks(trip._id, seats);
    this.assertFree(seats, committed, seg);

    const acquired = await this.holds.acquire({
      tripId: String(trip._id),
      bookingId: String(bookingId),
      seatIndexes: seats,
      segMask: seg,
      ttlMs: this.opts.holdTtlSeconds * 1000,
      committed,
    });
    if (!acquired.ok) {
      throw conflict(ERROR_CODES.SEATS_UNAVAILABLE, "Some of those seats are no longer available", { seatIndexes: acquired.conflictSeats });
    }

    try {
      this.assertFree(seats, await this.committedMasks(trip._id, seats), seg);
    } catch (err) {
      await this.releaseHolds({ _id: bookingId, tripId: trip._id, seatIndexes: seats });
      throw err;
    }

    return this.insertHeldBooking({
      bookingId,
      userId,
      trip,
      from,
      to,
      seg,
      seats,
      amount,
      boardingAt,
      expiresAtMs: acquired.expiresAtMs,
      idempotencyKey,
      sameRequest: (b) => this.assertSameRequest(b, input),
    });
  }

  /**
   * Insert the HELD booking whose seats are already held in Redis. A duplicate `_id` means a
   * concurrent request with the same idempotency key won: its hold IS our hold (same booking id),
   * so we return its booking instead of failing. Any other error releases the hold.
   */
  private async insertHeldBooking(a: {
    bookingId: Types.ObjectId;
    userId: Types.ObjectId;
    trip: { _id: Types.ObjectId; operatorId: Types.ObjectId; serviceDate: string };
    from: { stopId: Types.ObjectId; index: number };
    to: { stopId: Types.ObjectId; index: number };
    seg: number;
    seats: number[];
    amount: number;
    boardingAt: Date;
    expiresAtMs: number;
    idempotencyKey: string;
    sameRequest: (existing: BookingLean) => BookingLean;
  }): Promise<{ booking: BookingLean; replayed: boolean }> {
    try {
      const doc = await BookingModel.create({
        _id: a.bookingId,
        userId: a.userId,
        tripId: a.trip._id,
        operatorId: a.trip.operatorId,
        fromStopId: a.from.stopId,
        toStopId: a.to.stopId,
        fromIdx: a.from.index,
        toIdx: a.to.index,
        segMask: a.seg,
        seatIndexes: a.seats,
        amount: a.amount,
        state: "HELD",
        holdExpiresAt: new Date(a.expiresAtMs),
        boardingAt: a.boardingAt,
        serviceDate: a.trip.serviceDate,
        idempotencyKey: a.idempotencyKey,
        version: 0,
        history: [{ from: null, to: "HELD", event: "CREATED", at: new Date() }],
      });
      const booking = doc.toObject() as unknown as BookingLean;
      await this.scheduleExpiry(booking);
      this.opts.realtime?.tripChanged(String(booking.tripId));
      return { booking, replayed: false };
    } catch (err) {
      if (isDuplicateKey(err)) {
        const winner = await BookingModel.findById(a.bookingId).lean<BookingLean>();
        if (winner) {
          // Two racing requests for one booking id may have picked DIFFERENT seats (waitlist promotion
          // chooses seats itself). Free the ones that are not in the winning booking so they do not leak.
          const extra = a.seats.filter((x) => !winner.seatIndexes.includes(x));
          if (extra.length > 0) await this.releaseHolds({ _id: a.bookingId, tripId: a.trip._id, seatIndexes: extra });
          return { booking: a.sameRequest(winner), replayed: true };
        }
      }
      await this.releaseHolds({ _id: a.bookingId, tripId: a.trip._id, seatIndexes: a.seats });
      throw err;
    }
  }

  /**
   * Fast path for expiry: a delayed job at `holdExpiresAt`. Best effort on purpose; if it is lost the
   * sweeper (sweepExpired) still expires the booking, and Redis ignores the lapsed hold regardless.
   */
  private async scheduleExpiry(b: BookingLean): Promise<void> {
    try {
      await this.opts.jobs?.scheduleHoldExpiry(String(b._id), b.holdExpiresAt);
    } catch (err) {
      this.log.warn({ err: (err as Error).message, bookingId: String(b._id) }, "could not schedule hold expiry; sweeper will cover it");
    }
  }

  /**
   * Handler of the delayed `hold.expire` job. Self-correcting: payment extends the hold after the
   * job was scheduled, so when it fires early it reports the new deadline and the caller reschedules.
   */
  async expireIfDue(bookingId: Types.ObjectId): Promise<{ expired: boolean; rescheduleAt?: Date }> {
    for (let attempt = 0; attempt < 3; attempt++) {
      const b = await BookingModel.findById(bookingId).lean<BookingLean>();
      if (!b || !HOLDING_STATES.includes(b.state)) return { expired: false };
      if (b.holdExpiresAt.getTime() > Date.now()) return { expired: false, rescheduleAt: b.holdExpiresAt };
      if (await this.expire(b, "HOLD_EXPIRED")) return { expired: true };
    }
    return { expired: false };
  }

  /**
   * WAITLIST OFFER: hold seats for a waiting passenger, as a normal HELD booking owned by them.
   * The booking id derives from the entry id, so promoting the same entry twice (two promoter runs,
   * a retried job) can only ever produce ONE booking. Seats are picked here (lowest free index first)
   * because the passenger waited for "any seats", not for specific ones. Returns null when the seats
   * are not there (after all) so the entry keeps its place in line.
   */
  async holdForWaitlist(entry: {
    _id: Types.ObjectId;
    userId: Types.ObjectId;
    tripId: Types.ObjectId;
    fromIdx: number;
    toIdx: number;
    segMask: number;
    seatCount: number;
  }): Promise<{ booking: BookingLean; created: boolean } | null> {
    const bookingId = bookingIdFor("waitlist", String(entry._id));
    const existing = await BookingModel.findById(bookingId).lean<BookingLean>();
    if (existing) return { booking: existing, created: false };

    const trip = await TripModel.findById(entry.tripId).lean();
    if (!trip || trip.status !== "SCHEDULED") return null;
    const route = await RouteModel.findById(trip.routeId).lean();
    const from = route?.stops.find((st) => st.index === entry.fromIdx);
    const to = route?.stops.find((st) => st.index === entry.toIdx);
    if (!from || !to) return null;
    const boardingAt = new Date(trip.departureAt.getTime() + from.minutesFromStart * 60_000);
    if (boardingAt.getTime() <= Date.now()) return null;

    for (let attempt = 0; attempt < 3; attempt++) {
      const rows = await SeatInventoryModel.find({ tripId: trip._id }).lean();
      const held = await this.holds.heldMasks(String(trip._id), rows.map((r) => r.seatIndex));
      const free = rows
        .filter((r) => ((r.mask | (held.get(r.seatIndex) ?? 0)) & entry.segMask) === 0)
        .map((r) => r.seatIndex)
        .sort((x, y) => x - y);
      if (free.length < entry.seatCount) return null;
      const seats = free.slice(0, entry.seatCount);
      const committed = await this.committedMasks(trip._id, seats);
      const acquired = await this.holds.acquire({
        tripId: String(trip._id),
        bookingId: String(bookingId),
        seatIndexes: seats,
        segMask: entry.segMask,
        ttlMs: this.opts.offerTtlSeconds * 1000,
        committed,
      });
      if (!acquired.ok) continue; // someone took one of them between our read and the acquire: look again
      try {
        this.assertFree(seats, await this.committedMasks(trip._id, seats), entry.segMask);
      } catch {
        await this.releaseHolds({ _id: bookingId, tripId: trip._id, seatIndexes: seats });
        continue;
      }
      const { booking, replayed } = await this.insertHeldBooking({
        bookingId,
        userId: entry.userId,
        trip,
        from: { stopId: from.stopId, index: from.index },
        to: { stopId: to.stopId, index: to.index },
        seg: entry.segMask,
        seats,
        amount: segmentPrice(trip.segmentPrices, entry.fromIdx, entry.toIdx) * seats.length,
        boardingAt,
        expiresAtMs: acquired.expiresAtMs,
        idempotencyKey: `waitlist:${entry._id}`,
        sameRequest: (b) => b,
      });
      return { booking, created: !replayed };
    }
    return null;
  }

  /** Reusing a key for a DIFFERENT request is a client bug; failing loudly beats silently returning the wrong booking. */
  private assertSameRequest(b: BookingLean, input: HoldBookingInput): BookingLean {
    const same =
      lower(b.tripId) === lower(input.tripId) &&
      lower(b.fromStopId) === lower(input.from) &&
      lower(b.toStopId) === lower(input.to) &&
      [...b.seatIndexes].sort((x, y) => x - y).join(",") === [...input.seatIndexes].sort((x, y) => x - y).join(",");
    if (!same) {
      throw new AppError(422, ERROR_CODES.IDEMPOTENCY_KEY_REUSED, "This Idempotency-Key was already used for a different request");
    }
    return b;
  }

  private async committedMasks(tripId: Types.ObjectId, seats: number[]): Promise<number[]> {
    const rows = await SeatInventoryModel.find({ tripId, seatIndex: { $in: seats } }).lean();
    const byseat = new Map(rows.map((r) => [r.seatIndex, r.mask]));
    return seats.map((s) => {
      const m = byseat.get(s);
      if (m === undefined) throw badRequest(`Seat ${s} does not exist on this trip`);
      return m;
    });
  }

  private assertFree(seats: number[], committed: number[], seg: number): void {
    const taken = seats.filter((_, i) => (committed[i]! & seg) !== 0);
    if (taken.length > 0) {
      throw conflict(ERROR_CODES.SEATS_UNAVAILABLE, "Some of those seats are no longer available", { seatIndexes: taken });
    }
  }

  /* ========================= start payment ========================= */

  /**
   * Create the gateway order and move HELD -> PAYMENT_PENDING, extending the hold to the payment
   * window. Idempotent: calling it again returns the same payment. The order id is returned to
   * the client, which pays the gateway directly; the result arrives as a signed webhook.
   */
  async startPayment(user: AuthUser, bookingId: string) {
    const b = await this.loadOwned(user, bookingId);

    if (b.state === "PAYMENT_PENDING") {
      const payment = await PaymentModel.findById(b._id).lean<PaymentLean>();
      if (!payment) throw new Error(`invariant: booking ${b._id} is PAYMENT_PENDING without a payment`);
      return { booking: b, payment };
    }
    if (b.state !== "HELD") {
      throw conflict(ERROR_CODES.BOOKING_STATE_INVALID, `Payment can only start while the booking is HELD (it is ${b.state})`);
    }
    if (b.holdExpiresAt.getTime() <= Date.now()) {
      await this.expire(b, "HOLD_EXPIRED");
      throw conflict(ERROR_CODES.HOLD_LOST, "Your hold expired before payment started. Please select seats again");
    }

    const extended = await this.holds.extend(String(b.tripId), String(b._id), b.seatIndexes, this.opts.paymentWindowSeconds * 1000);
    if (!extended.ok) {
      await this.expire(b, "HOLD_EXPIRED");
      throw conflict(ERROR_CODES.HOLD_LOST, "Your hold was lost before payment started. Please select seats again");
    }

    let orderId: string;
    try {
      // Same key every time -> racing "pay" calls share one order (see PaymentGateway.createOrder).
      ({ orderId } = await this.gateway.createOrder({ amount: b.amount, currency: "INR", receipt: String(b._id), idempotencyKey: String(b._id) }));
    } catch (err) {
      this.log.error({ err: (err as Error).message, bookingId: String(b._id) }, "payment order creation failed");
      throw serviceUnavailable("The payment provider is unavailable. Your seats stay held; please retry");
    }

    // Payment _id == booking _id: at most one payment per booking, enforced by the primary key.
    let payment: PaymentLean | null;
    try {
      payment = (
        await PaymentModel.create({
          _id: b._id,
          bookingId: b._id,
          userId: b.userId,
          provider: this.gateway.name,
          gatewayOrderId: orderId,
          amount: b.amount,
          currency: "INR",
          status: "CREATED",
          reconcileAt: new Date(Date.now() + this.reconcileAfterMs()),
          reconcileAttempts: 0,
        })
      ).toObject() as unknown as PaymentLean;
    } catch (err) {
      if (!isDuplicateKey(err)) throw err;
      payment = await PaymentModel.findById(b._id).lean<PaymentLean>();
    }
    if (!payment) throw new Error("invariant: payment insert reported duplicate but none found");

    const moved = await this.cas(b, "PAY_INITIATED", { holdExpiresAt: new Date(extended.expiresAtMs), paymentId: b._id });
    const current = await BookingModel.findById(b._id).lean<BookingLean>();
    if (!current) throw notFound("Booking");
    if (!moved && current.state !== "PAYMENT_PENDING") {
      throw conflict(ERROR_CODES.BOOKING_STATE_INVALID, `Booking changed while payment was starting (it is now ${current.state})`);
    }
    return { booking: current, payment };
  }

  /* ===================== payment results (from webhooks) ===================== */

  /**
   * A capture was reported for `payment`. Returns a short outcome label for the webhook log.
   * Decision table (booking state -> action):
   *   PAYMENT_PENDING  confirm
   *   EXPIRED          confirm if the seats are still free (late payment), else refund
   *   HELD             throw: the capture beat our own HELD -> PAYMENT_PENDING write; the gateway retries
   *   anything else    refund (the booking can no longer use the money)
   * The loop re-reads state after every lost CAS, because a concurrent sweeper/webhook/user may
   * have changed it; the CAS guarantees that only one actor wins each transition.
   */
  async applyCapture(paymentId: Types.ObjectId, data: CaptureData): Promise<string> {
    for (let attempt = 0; attempt < 4; attempt++) {
      const payment = await PaymentModel.findById(paymentId).lean<PaymentLean>();
      if (!payment) return "unknown_payment";

      if (payment.status === "CAPTURED" || payment.status === "REFUND_PENDING" || payment.status === "REFUNDED") {
        if (payment.gatewayPaymentId === data.paymentId) return "already_captured";
        return this.refundStray(payment, data, "duplicate_payment"); // a second, different payment on the same order
      }
      if (data.amount !== payment.amount || data.currency !== payment.currency) {
        return this.refundOwn(payment, data, "amount_mismatch");
      }

      const b = await BookingModel.findById(payment.bookingId).lean<BookingLean>();
      if (!b) return this.refundOwn(payment, data, "booking_missing");
      const trip = await TripModel.findById(b.tripId, "status").lean();
      if (trip?.status === "CANCELLED") return this.refundOwn(payment, data, "trip_cancelled"); // never take a seat on a cancelled trip

      if (b.state === "PAYMENT_PENDING" || b.state === "EXPIRED") {
        const result = await this.confirm(b, payment, data);
        if (result === "retry") continue;
        return result;
      }
      if (b.state === "HELD") {
        throw conflict(ERROR_CODES.BOOKING_STATE_INVALID, "Capture arrived before the booking reached PAYMENT_PENDING; retry later");
      }
      return this.refundOwn(payment, data, `booking_${b.state.toLowerCase()}`);
    }
    throw conflict(ERROR_CODES.CONFLICT, "Too much contention applying the payment; retry later");
  }

  /** The gateway reported a failed attempt: free the seats for others (PAYMENT_PENDING -> EXPIRED). */
  async applyFailure(paymentId: Types.ObjectId): Promise<string> {
    const payment = await PaymentModel.findById(paymentId).lean<PaymentLean>();
    if (!payment) return "unknown_payment";
    if (payment.status === "CREATED") await PaymentModel.updateOne({ _id: payment._id, status: "CREATED" }, { $set: { status: "FAILED" } });
    for (let attempt = 0; attempt < 3; attempt++) {
      const b = await BookingModel.findById(payment.bookingId).lean<BookingLean>();
      if (!b || b.state !== "PAYMENT_PENDING") return "ignored_state";
      if (await this.expire(b, "PAYMENT_FAILED")) return "expired";
    }
    return "ignored_state";
  }

  /** Commit the sale (seat bits + booking state + payment) in one transaction. */
  private async confirm(b: BookingLean, payment: PaymentLean, data: CaptureData): Promise<string> {
    const late = b.state === "EXPIRED";
    const event: BookingEvent = late ? "LATE_PAYMENT_CAPTURED" : "PAYMENT_CAPTURED";

    if (late) {
      // The Redis hold is gone and other people may be holding these seats right now. Re-take
      // the hold first (atomic, fails if anyone else holds an overlapping segment), so nobody can
      // start paying for them while we commit. The Mongo conditional update below is still the
      // final authority on whether the seats are really free.
      const committed = await this.committedMasks(b.tripId, b.seatIndexes);
      const acquired = await this.holds.acquire({
        tripId: String(b.tripId),
        bookingId: String(b._id),
        seatIndexes: b.seatIndexes,
        segMask: b.segMask,
        ttlMs: this.opts.paymentWindowSeconds * 1000,
        committed,
      });
      if (!acquired.ok) return this.refundOwn(payment, data, "late_payment_seats_taken");
    }

    try {
      await this.inTransaction(async (session) => {
        await this.commitSeats(b, session);
        const confirmedEvent = { type: EVENTS.bookingConfirmed, aggregateId: String(b._id), payload: { ...bookingFacts(b), late } };
        if (!(await this.cas(b, event, {}, session, [confirmedEvent]))) throw new CasLost();
        const paid = await PaymentModel.updateOne(
          { _id: payment._id, status: { $in: ["CREATED", "FAILED"] } },
          { $set: { status: "CAPTURED", gatewayPaymentId: data.paymentId, capturedAt: new Date() } },
          { session },
        );
        if (paid.matchedCount !== 1) throw new CasLost();
      });
    } catch (err) {
      if (err instanceof CasLost) {
        if (late) await this.releaseHolds(b);
        return "retry";
      }
      if (err instanceof SeatsTaken) {
        // Someone else's sale committed these seats first. Free the booking and give the money back.
        if (late) await this.releaseHolds(b);
        else await this.expire(b, "HOLD_EXPIRED");
        return this.refundOwn(payment, data, "seats_taken");
      }
      throw err;
    }

    await this.releaseHolds(b); // the sale is durable now; the temporary hold is redundant
    await this.listener?.bumpForServiceDate(b.serviceDate);
    return late ? "confirmed_late" : "confirmed";
  }

  /**
   * Mark seats sold. `$bitsAllClear` makes the update match only if EVERY bit of this
   * booking's segments is still 0 on that seat; `$bit: {or}` sets them. One atomic
   * document update per seat, all inside the caller's transaction, so a conflict on any seat
   * rolls the others back (all-or-nothing, same guarantee as the Lua script but durable).
   */
  private async commitSeats(b: BookingLean, session: ClientSession): Promise<void> {
    for (const seatIndex of b.seatIndexes) {
      const res = await SeatInventoryModel.updateOne(
        { tripId: b.tripId, seatIndex, mask: { $bitsAllClear: b.segMask } },
        { $bit: { mask: { or: b.segMask } }, $inc: { version: 1 } },
        { session },
      );
      if (res.matchedCount !== 1) throw new SeatsTaken(seatIndex);
    }
  }

  private async inTransaction(fn: (session: ClientSession) => Promise<void>): Promise<void> {
    const session = await mongoose.startSession();
    try {
      // withTransaction retries the callback on TransientTransactionError (e.g. a write conflict
      // with another sale touching the same seat). The retry then sees the other sale's bits
      // and fails the $bitsAllClear check, which is exactly the outcome we want.
      await session.withTransaction(fn, { readConcern: { level: "snapshot" }, writeConcern: { w: "majority" } });
    } finally {
      await session.endSession();
    }
  }

  /* ============================ cancellation ============================ */

  /**
   * Cancel a booking. HELD: just release. CONFIRMED: free the seats and start a refund by the
   * tiered policy. Already cancelled/refunded: returns the current state (idempotent).
   */
  async cancel(user: AuthUser, bookingId: string): Promise<{ booking: BookingLean; refund: { percent: number; amount: number } | null }> {
    for (let attempt = 0; attempt < 3; attempt++) {
      const b = await this.loadOwned(user, bookingId);
      if (b.state === "CANCELLED" || b.state === "REFUNDED") return { booking: b, refund: this.refundInfo(b) };

      if (b.state === "HELD") {
        if (await this.cas(b, "USER_RELEASED", {}, undefined, this.cancelEvents(b, "user"))) {
          await this.releaseHolds(b);
          return { booking: await this.reload(b._id), refund: null };
        }
        continue;
      }

      if (b.state === "CONFIRMED") {
        const msBefore = b.boardingAt.getTime() - Date.now();
        if (msBefore <= 0) throw new AppError(409, ERROR_CODES.TRIP_DEPARTED, "This bus has already left; the booking can no longer be cancelled");
        const refund = refundAmount(b.amount, msBefore);
        if (!(await this.cancelConfirmedTx(b, refund, "user"))) continue;
        return { booking: await this.reload(b._id), refund: { percent: refundPercent(msBefore), amount: refund } };
      }

      throw conflict(ERROR_CODES.BOOKING_STATE_INVALID, `A booking that is ${b.state} cannot be cancelled`);
    }
    throw conflict(ERROR_CODES.CONFLICT, "The booking is being changed by another request; retry");
  }

  /** Outbox rows for a booking that ended by cancellation: the passenger notice and the freed seats. */
  private cancelEvents(b: BookingLean, reason: CancelReason, refund = 0): DomainEvent[] {
    return [
      { type: EVENTS.bookingCancelled, aggregateId: String(b._id), payload: { ...bookingFacts(b), reason, refundAmount: refund } },
      { type: EVENTS.inventoryFreed, aggregateId: String(b.tripId), payload: { tripId: String(b.tripId) } },
    ];
  }

  /**
   * CONFIRMED -> CANCELLED in one transaction: clear the seat bits, flip the state, queue the refund,
   * and record the outbox events. Returns false if the booking changed under us (caller re-reads).
   * AND with the complement clears exactly this booking's bits and is idempotent by nature.
   */
  private async cancelConfirmedTx(b: BookingLean, refund: number, reason: CancelReason): Promise<boolean> {
    try {
      await this.inTransaction(async (session) => {
        for (const seatIndex of b.seatIndexes) {
          await SeatInventoryModel.updateOne(
            { tripId: b.tripId, seatIndex },
            { $bit: { mask: { and: ~b.segMask } }, $inc: { version: 1 } },
            { session },
          );
        }
        if (!(await this.cas(b, "CANCEL_CONFIRMED", { refundAmount: refund }, session, this.cancelEvents(b, reason, refund)))) throw new CasLost();
        if (refund > 0) {
          const moved = await PaymentModel.updateOne(
            { _id: b.paymentId ?? b._id, status: "CAPTURED" },
            { $set: { status: "REFUND_PENDING", refundAmount: refund, refundReason: reason === "user" ? "user_cancelled" : "trip_cancelled" } },
            { session },
          );
          if (moved.matchedCount !== 1) throw new CasLost();
        }
      });
    } catch (err) {
      if (err instanceof CasLost) return false;
      throw err;
    }
    await this.listener?.bumpForServiceDate(b.serviceDate);
    if (refund > 0) await this.settleRefund(b.paymentId ?? b._id).catch((e: Error) => this.log.warn({ err: e.message }, "refund will be retried"));
    return true;
  }

  /**
   * The OPERATOR cancelled the trip: end this booking whatever its state, refunding 100% of any
   * captured money. Idempotent and safe to repeat (the fan-out job is retried). HELD is released,
   * PAYMENT_PENDING is expired (a capture that still arrives is refunded by applyCapture, because
   * the trip is cancelled), CONFIRMED is cancelled with a full refund. Other states need nothing.
   */
  async cancelByOperator(bookingId: Types.ObjectId): Promise<string> {
    for (let attempt = 0; attempt < 4; attempt++) {
      const b = await BookingModel.findById(bookingId).lean<BookingLean>();
      if (!b) return "missing";
      switch (b.state) {
        case "HELD":
          if (await this.cas(b, "USER_RELEASED", {}, undefined, this.cancelEvents(b, "trip_cancelled"))) {
            await this.releaseHolds(b);
            return "released";
          }
          break;
        case "PAYMENT_PENDING":
          if (await this.expire(b, "HOLD_EXPIRED")) return "expired";
          break;
        case "CONFIRMED":
          if (await this.cancelConfirmedTx(b, b.amount, "trip_cancelled")) return "cancelled_refunded";
          break;
        default:
          return `unchanged:${b.state}`;
      }
    }
    throw conflict(ERROR_CODES.CONFLICT, "Booking kept changing during trip cancellation; retry");
  }

  /** Release a HELD booking on someone's behalf (a passenger leaving the waitlist while holding an offer). */
  async releaseHeld(bookingId: Types.ObjectId, reason: CancelReason): Promise<boolean> {
    for (let attempt = 0; attempt < 3; attempt++) {
      const b = await BookingModel.findById(bookingId).lean<BookingLean>();
      if (!b || b.state !== "HELD") return false;
      if (await this.cas(b, "USER_RELEASED", {}, undefined, this.cancelEvents(b, reason))) {
        await this.releaseHolds(b);
        return true;
      }
    }
    return false;
  }

  private refundInfo(b: BookingLean) {
    return b.refundAmount === undefined ? null : { percent: Math.round((b.refundAmount * 100) / b.amount), amount: b.refundAmount };
  }

  /* ================================ refunds ================================ */

  /** Refund the money of the booking's own payment (it was captured but cannot be used). */
  private async refundOwn(payment: PaymentLean, data: CaptureData, reason: string): Promise<string> {
    const res = await PaymentModel.updateOne(
      { _id: payment._id, status: { $in: ["CREATED", "FAILED"] } },
      { $set: { status: "REFUND_PENDING", gatewayPaymentId: data.paymentId, capturedAt: new Date(), refundAmount: data.amount, refundReason: reason } },
    );
    if (res.modifiedCount === 0) {
      // The payment moved on between our read and this write. If ANOTHER payment of the same order won it (the customer
      // paid twice and both captures raced), this one has no record yet and its money would never be refunded: treat it
      // as the stray it now is. (Found by the Phase 6 chaos run: double-pay + concurrent webhooks lost money, ADR 0020.)
      const current = await PaymentModel.findById(payment._id).lean<PaymentLean>();
      if (current && current.gatewayPaymentId !== data.paymentId) return this.refundStray(current, data, "duplicate_payment");
    }
    await this.settleRefund(payment._id).catch((e: Error) => this.log.warn({ err: e.message }, "refund will be retried"));
    return `refunded:${reason}`;
  }

  /** A SECOND payment arrived for an order that is already paid: it gets its own record so it can be refunded. */
  private async refundStray(payment: PaymentLean, data: CaptureData, reason: string): Promise<string> {
    const strayId = new Types.ObjectId(createHash("sha256").update(`stray:${data.paymentId}`).digest().subarray(0, 12));
    try {
      await PaymentModel.create({
        _id: strayId,
        bookingId: payment.bookingId,
        userId: payment.userId,
        provider: payment.provider,
        gatewayOrderId: `${payment.gatewayOrderId}#${data.paymentId}`,
        gatewayPaymentId: data.paymentId,
        amount: data.amount,
        currency: data.currency,
        status: "REFUND_PENDING",
        refundAmount: data.amount,
        refundReason: reason,
        capturedAt: new Date(),
      });
    } catch (err) {
      if (!isDuplicateKey(err)) throw err; // the same stray payment reported twice
    }
    await this.settleRefund(strayId).catch((e: Error) => this.log.warn({ err: e.message }, "refund will be retried"));
    return `refunded:${reason}`;
  }

  /**
   * Send a pending refund to the gateway and record the result. Safe to call any number of
   * times, concurrently or after a crash: the gateway call carries a stable idempotency key
   * (`refund:<paymentId>`), and the status flip is a conditional update. If the gateway is down
   * the payment stays REFUND_PENDING and retryPendingRefunds() picks it up.
   */
  async settleRefund(paymentId: Types.ObjectId): Promise<"refunded" | "pending" | "skipped"> {
    const p = await PaymentModel.findById(paymentId).lean<PaymentLean>();
    if (!p || p.status !== "REFUND_PENDING") return "skipped";
    const amount = p.refundAmount ?? 0;
    let refundId = "none";
    if (amount > 0) {
      if (!p.gatewayPaymentId) {
        this.log.error({ paymentId: String(p._id) }, "invariant: refund pending without a gateway payment id");
        return "pending";
      }
      try {
        ({ refundId } = await this.gateway.refund({ paymentId: p.gatewayPaymentId, amount, idempotencyKey: `refund:${p._id}` }));
      } catch (err) {
        this.log.warn({ err: (err as Error).message, paymentId: String(p._id) }, "gateway refund failed; will retry");
        return "pending";
      }
    }
    await PaymentModel.updateOne({ _id: p._id, status: "REFUND_PENDING" }, { $set: { status: "REFUNDED", refundId } });

    if (p.refundReason === "user_cancelled" || p.refundReason === "trip_cancelled") {
      for (let attempt = 0; attempt < 3; attempt++) {
        const b = await BookingModel.findById(p.bookingId).lean<BookingLean>();
        if (!b || b.state !== "CANCELLED") break;
        const refunded = { type: EVENTS.bookingRefunded, aggregateId: String(b._id), payload: { ...bookingFacts(b), refundAmount: amount } };
        if (await this.cas(b, "REFUND_SETTLED", {}, undefined, [refunded])) break;
      }
    }
    return "refunded";
  }

  /** Background task: retry refunds that failed earlier. Returns how many were settled. */
  async retryPendingRefunds(limit = 50): Promise<number> {
    const pending = await PaymentModel.find({ status: "REFUND_PENDING" }).sort({ updatedAt: 1 }).limit(limit).lean();
    let settled = 0;
    for (const p of pending) if ((await this.settleRefund(p._id)) === "refunded") settled++;
    return settled;
  }

  /* ===================== expiry and reconciliation ===================== */

  /**
   * Background task: expire bookings whose hold ran out. Redis already ignores expired holds
   * (lazy expiry), so seats become available again on their own; this makes the booking row
   * say so (and is what lets a later "late payment" be recognised).
   */
  private reconcileAfterMs(): number {
    return (this.opts.paymentReconcileAfterSeconds ?? 120) * 1000;
  }

  /**
   * PAYMENT RECONCILIATION (ADR 0018). A webhook is the fast path, not a guarantee: the provider
   * retries for a limited time, and if we were down or overloaded for longer than that, the customer
   * has paid and we never learn it. This is the slow path that cannot be missed: for every order that
   * is still unpaid on our side and past its check time, ask the provider what it holds and feed any
   * capture through the SAME code the webhook uses (applyCapture), whose decision table already
   * handles "booking still pending -> confirm", "expired but seats free -> confirm" and "expired and
   * seats taken -> refund". Idempotent: running it twice, or racing a late webhook, changes nothing
   * the second time (applyCapture answers "already_captured").
   *
   * Cost control: each order is looked at on a schedule that backs off (after, 2x, 4x, ...), at most
   * MAX_LOOKS times, so abandoned checkouts do not become permanent background load.
   * Provider errors leave the payment due, so the next sweep tries again.
   */
  async reconcilePayments(limit = 50): Promise<{ checked: number; recovered: number }> {
    const MAX_LOOKS = 8;
    const now = Date.now();
    // Settled payments are re-checked too: a SECOND capture on an order we already marked CAPTURED
    // (customer paid twice) whose webhook is lost would otherwise never be seen. Stray-refund rows
    // (gatewayOrderId "<order>#<payment>") are our own bookkeeping, not provider orders.
    const due = await PaymentModel.find({
      status: { $in: ["CREATED", "FAILED", "CAPTURED", "REFUND_PENDING", "REFUNDED"] },
      gatewayOrderId: { $not: /#/ },
      reconcileAt: { $lte: new Date(now) },
    })
      .sort({ reconcileAt: 1 })
      .limit(limit)
      .lean<(PaymentLean & { reconcileAttempts?: number })[]>();
    let recovered = 0;
    for (const p of due) {
      let remote;
      try {
        remote = await this.gateway.fetchOrderPayments(p.gatewayOrderId);
      } catch (err) {
        this.log.warn({ err: (err as Error).message, paymentId: String(p._id) }, "payment reconciliation: provider unavailable; will retry");
        continue;
      }
      let finished = true;
      for (const r of remote.filter((x) => x.status === "captured")) {
        try {
          const outcome = await this.applyCapture(p._id, { paymentId: r.paymentId, amount: r.amount, currency: r.currency });
          if (outcome !== "already_captured") recovered++;
          this.log.info({ paymentId: String(p._id), outcome }, "payment reconciliation: capture found at the provider that no webhook reported");
        } catch (err) {
          finished = false; // e.g. the capture beat our own HELD -> PAYMENT_PENDING write: look again next sweep
          this.log.warn({ err: (err as Error).message, paymentId: String(p._id) }, "payment reconciliation: could not apply capture yet");
        }
      }
      if (!finished) continue;
      const looks = (p.reconcileAttempts ?? 0) + 1;
      const next = looks >= MAX_LOOKS ? null : new Date(Date.now() + this.reconcileAfterMs() * 2 ** looks);
      await PaymentModel.updateOne({ _id: p._id }, { $set: { reconcileAt: next, reconcileAttempts: looks } });
    }
    return { checked: due.length, recovered };
  }

  async sweepExpired(limit = 200): Promise<number> {
    const due = await BookingModel.find({ state: { $in: HOLDING_STATES }, holdExpiresAt: { $lte: new Date() } })
      .limit(limit)
      .lean<BookingLean[]>();
    let expired = 0;
    for (const b of due) if (await this.expire(b, "HOLD_EXPIRED")) expired++;
    return expired;
  }

  /**
   * Make Redis agree with MongoDB (ADR 0010). MongoDB wins every disagreement because it is
   * durable; Redis can lose data (restart without persistence, eviction, failover).
   *  - A live booking (HELD/PAYMENT_PENDING) must have its seats held in Redis. If entries are
   *    missing they are re-created for the REMAINING time. If someone else now holds the seats
   *    the booking is expired (a late capture would still be honoured: money wins).
   *  - A hold entry whose booking is no longer holding (cancelled, confirmed, expired, deleted)
   *    is removed so it cannot block other people.
   * Safe to run at any time and concurrently with traffic.
   */
  async reconcileHolds(): Promise<{ checked: number; reacquired: number; expired: number; orphansRemoved: number }> {
    const now = Date.now();
    const entries = await this.holds.listAll();
    const present = new Set(entries.filter((e) => e.expiresAtMs > now).map((e) => `${e.bookingId}:${e.seatIndex}`));

    const live = await BookingModel.find({ state: { $in: HOLDING_STATES }, holdExpiresAt: { $gt: new Date(now) } }).lean<BookingLean[]>();
    let reacquired = 0;
    let expired = 0;
    for (const b of live) {
      const complete = b.seatIndexes.every((s) => present.has(`${b._id}:${s}`));
      if (complete) continue;
      const acquired = await this.holds.acquire({
        tripId: String(b.tripId),
        bookingId: String(b._id),
        seatIndexes: b.seatIndexes,
        segMask: b.segMask,
        ttlMs: Math.max(1000, b.holdExpiresAt.getTime() - now),
        committed: await this.committedMasks(b.tripId, b.seatIndexes),
      });
      if (acquired.ok) {
        reacquired++;
      } else {
        this.log.warn({ bookingId: String(b._id), conflicts: acquired.conflictSeats }, "reconcile: hold lost and seats re-held by others; expiring booking");
        if (await this.expire(b, "HOLD_EXPIRED", { keepHolds: true })) expired++;
      }
    }

    const ownerIds = [...new Set(entries.map((e) => e.bookingId))].filter((id) => Types.ObjectId.isValid(id));
    const docs = await BookingModel.find({ _id: { $in: ownerIds.map((id) => new Types.ObjectId(id)) } }, "state seatIndexes").lean();
    const states = new Map(docs.map((d) => [String(d._id), d.state as BookingState]));
    const seatsOf = new Map(docs.map((d) => [String(d._id), d.seatIndexes as number[]]));
    let orphansRemoved = 0;
    for (const e of entries) {
      const state = states.get(e.bookingId);
      // a live booking only owns the seats it lists; a hold on any other seat is a leftover
      if (state && HOLDING_STATES.includes(state) && (seatsOf.get(e.bookingId) ?? []).includes(e.seatIndex)) continue;
      // No booking row yet may just mean a hold request is between "Redis acquired" and "Mongo
      // inserted"; only treat it as an orphan once it is clearly old.
      const ageMs = now - (e.expiresAtMs - this.opts.holdTtlSeconds * 1000);
      if (!state && e.expiresAtMs > now && ageMs < ORPHAN_GRACE_MS) continue;
      await this.holds.release(e.tripId, e.bookingId, [e.seatIndex]);
      orphansRemoved++;
    }
    return { checked: live.length, reacquired, expired, orphansRemoved };
  }

  /* ================================ queries ================================ */

  async get(user: AuthUser, id: string): Promise<BookingLean> {
    return this.loadOwned(user, id);
  }

  async list(user: AuthUser, q: { page: number; limit: number; state?: BookingState | undefined }) {
    const filter: Record<string, unknown> = { userId: new Types.ObjectId(user.id) };
    if (q.state) filter.state = q.state;
    const [items, total] = await Promise.all([
      BookingModel.find(filter)
        .sort({ createdAt: -1 })
        .skip((q.page - 1) * q.limit)
        .limit(q.limit)
        .lean<BookingLean[]>(),
      BookingModel.countDocuments(filter),
    ]);
    return { items, total };
  }

  /* ================================ helpers ================================ */

  /** Bookings are private: someone else's booking looks exactly like one that does not exist. */
  private async loadOwned(user: AuthUser, id: string): Promise<BookingLean> {
    const b = await BookingModel.findById(toObjectId(id, "booking id")).lean<BookingLean>();
    if (!b || (String(b.userId) !== user.id && user.role !== "admin")) throw notFound("Booking");
    return b;
  }

  private async reload(id: Types.ObjectId): Promise<BookingLean> {
    const b = await BookingModel.findById(id).lean<BookingLean>();
    if (!b) throw notFound("Booking");
    return b;
  }

  /**
   * THE compare-and-set. Applies `event` to the booking only if it is still in the state and
   * version we read; the next state comes from the pure state machine (throws on an illegal
   * transition, a programming error). Returns false if someone else changed the booking first.
   */
  private async cas(
    b: BookingLean,
    event: BookingEvent,
    set: Record<string, unknown> = {},
    session?: ClientSession,
    events: DomainEvent[] = [],
  ): Promise<boolean> {
    if (!session && events.length > 0) {
      // The state change and its outbox rows must commit together: run them in one transaction.
      let ok = false;
      await this.inTransaction(async (s) => {
        ok = await this.cas(b, event, set, s, events);
      });
      return ok;
    }
    const to = nextState(b.state, event);
    const res = await BookingModel.updateOne(
      { _id: b._id, state: b.state, version: b.version },
      { $set: { ...set, state: to }, $inc: { version: 1 }, $push: { history: { from: b.state, to, event, at: new Date() } } },
      session ? { session } : {},
    );
    if (res.matchedCount !== 1) return false;
    if (events.length > 0) await OutboxModel.insertMany(events, session ? { session } : {});
    return true;
  }

  /** HELD/PAYMENT_PENDING -> EXPIRED, then free the Redis seats. False if another actor changed the booking first. */
  private async expire(b: BookingLean, event: "HOLD_EXPIRED" | "PAYMENT_FAILED", opts: { keepHolds?: boolean } = {}): Promise<boolean> {
    const events = [
      { type: EVENTS.bookingExpired, aggregateId: String(b._id), payload: bookingFacts(b) },
      { type: EVENTS.inventoryFreed, aggregateId: String(b.tripId), payload: { tripId: String(b.tripId) } },
    ];
    if (!(await this.cas(b, event, {}, undefined, events))) return false;
    if (!opts.keepHolds) await this.releaseHolds(b);
    return true;
  }

  /** Best effort: a failed release only means the entries expire on their own TTL. */
  private async releaseHolds(b: Pick<BookingLean, "_id" | "tripId" | "seatIndexes">): Promise<void> {
    try {
      await this.holds.release(String(b.tripId), String(b._id), b.seatIndexes);
      this.opts.realtime?.tripChanged(String(b.tripId));
    } catch (err) {
      this.log.warn({ err: (err as Error).message, bookingId: String(b._id) }, "could not release holds; they will expire by TTL");
    }
  }
}
