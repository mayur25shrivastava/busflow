import { Schema, model, type InferSchemaType, type HydratedDocument, Types } from "mongoose";
import { ROLES, TRIP_STATUSES } from "@busflow/shared";
import { BOOKING_EVENTS, BOOKING_STATES } from "@busflow/state-machine";

const objectId = Schema.Types.ObjectId;

/* ------------------------------ users ------------------------------ */

const userSchema = new Schema(
  {
    email: { type: String, required: true, lowercase: true, trim: true },
    passwordHash: { type: String, required: true },
    name: { type: String, required: true, trim: true },
    role: { type: String, enum: ROLES, required: true, default: "passenger" },
    /** Operators only: the brand shown to passengers. An operator's own _id is its operatorId. */
    companyName: { type: String, trim: true },
    isActive: { type: Boolean, default: true },
  },
  { timestamps: true },
);
userSchema.index({ email: 1 }, { unique: true });
export const UserModel = model("User", userSchema);
export type UserDoc = HydratedDocument<InferSchemaType<typeof userSchema>>;

/* --------------------------- refresh tokens --------------------------- */

/**
 * Refresh tokens are opaque random strings; only their SHA-256 is stored, so a database leak
 * does not leak usable tokens. They rotate on every use. A rotated token carries
 * `replacedByHash`; presenting it again means it was stolen/replayed, so the whole `familyId`
 * (every token descended from one login) is revoked.
 */
const refreshTokenSchema = new Schema(
  {
    userId: { type: objectId, required: true },
    familyId: { type: String, required: true },
    tokenHash: { type: String, required: true },
    expiresAt: { type: Date, required: true },
    revokedAt: { type: Date },
    replacedByHash: { type: String },
  },
  { timestamps: true },
);
refreshTokenSchema.index({ tokenHash: 1 }, { unique: true });
refreshTokenSchema.index({ familyId: 1 });
refreshTokenSchema.index({ userId: 1 });
export const RefreshTokenModel = model("RefreshToken", refreshTokenSchema);

/* ------------------------------- stops ------------------------------- */

const stopSchema = new Schema(
  {
    name: { type: String, required: true, trim: true },
    city: { type: String, required: true, trim: true },
    /** Lower-cased "city|name": makes "Bhopal / ISBT" and "bhopal / isbt" the same stop. */
    key: { type: String, required: true },
    location: { lat: Number, lng: Number },
  },
  { timestamps: true },
);
stopSchema.index({ key: 1 }, { unique: true });
stopSchema.index({ city: 1, name: 1 });
export const StopModel = model("Stop", stopSchema);
export const stopKey = (city: string, name: string) => `${city.trim().toLowerCase()}|${name.trim().toLowerCase()}`;

/* ------------------------------- routes ------------------------------- */

const routeSchema = new Schema(
  {
    operatorId: { type: objectId, required: true },
    name: { type: String, required: true, trim: true },
    stops: [
      {
        _id: false,
        stopId: { type: objectId, required: true },
        /** Position in the route, 0-based. Segment i runs from stop i to stop i+1. */
        index: { type: Number, required: true },
        distanceKm: { type: Number, required: true },
        minutesFromStart: { type: Number, required: true },
      },
    ],
  },
  { timestamps: true },
);
routeSchema.index({ operatorId: 1, createdAt: -1 });
// Multikey index: "which routes pass through stop X" (used by search in Phase 2).
routeSchema.index({ "stops.stopId": 1 });
export const RouteModel = model("Route", routeSchema);

/* -------------------------------- buses -------------------------------- */

const busSchema = new Schema(
  {
    operatorId: { type: objectId, required: true },
    regNo: { type: String, required: true, uppercase: true, trim: true },
    name: { type: String, trim: true },
    rows: { type: Number, required: true },
    cols: { type: Number, required: true },
    seatCount: { type: Number, required: true },
    /**
     * Every seat gets a stable `seatIndex` (0..seatCount-1). Inventory documents and, later,
     * Redis holds are keyed by it, so it must never change once trips exist.
     */
    seats: [
      {
        _id: false,
        seatIndex: { type: Number, required: true },
        label: { type: String, required: true },
        row: { type: Number, required: true },
        col: { type: Number, required: true },
      },
    ],
  },
  { timestamps: true },
);
busSchema.index({ regNo: 1 }, { unique: true });
busSchema.index({ operatorId: 1, createdAt: -1 });
export const BusModel = model("Bus", busSchema);

/* -------------------------------- trips -------------------------------- */

const tripSchema = new Schema(
  {
    operatorId: { type: objectId, required: true },
    routeId: { type: objectId, required: true },
    busId: { type: objectId, required: true },
    departureAt: { type: Date, required: true },
    arrivalAt: { type: Date, required: true },
    /** YYYY-MM-DD of departureAt in the application timezone. */
    serviceDate: { type: String, required: true },
    /** One price per segment, in paise. Length = number of route stops - 1. */
    segmentPrices: { type: [Number], required: true },
    seatCount: { type: Number, required: true },
    segmentCount: { type: Number, required: true },
    /** DRAFT while seat_inventory is being created, then SCHEDULED. See trips.service.ts. */
    status: { type: String, enum: TRIP_STATUSES, required: true, default: "DRAFT" },
    /** Admission control for hot trips (waitingroom.service.ts). Absent/disabled = anyone may hold. */
    waitingRoom: {
      type: new Schema({ enabled: { type: Boolean, required: true }, maxActive: { type: Number, required: true, min: 1 } }, { _id: false }),
      required: false,
    },
    version: { type: Number, default: 0 },
  },
  { timestamps: true },
);
tripSchema.index({ routeId: 1, serviceDate: 1 });
tripSchema.index({ operatorId: 1, departureAt: -1 });
tripSchema.index({ serviceDate: 1, status: 1 });
// Backstop for the overlap check in trips.service.ts: the same bus cannot depart twice at one instant.
tripSchema.index({ busId: 1, departureAt: 1 }, { unique: true });
export const TripModel = model("Trip", tripSchema);

/* ---------------------------- seat inventory ---------------------------- */

/**
 * One document per (trip, seat). `mask` has bit i set when the seat is sold for route segment i
 * (Phase 2 explains the maths). It starts at 0 (entirely free). `version` is for optimistic
 * concurrency control when bookings commit (Phase 3).
 */
const seatInventorySchema = new Schema({
  tripId: { type: objectId, required: true },
  seatIndex: { type: Number, required: true },
  mask: { type: Number, required: true, default: 0 },
  version: { type: Number, required: true, default: 0 },
});
seatInventorySchema.index({ tripId: 1, seatIndex: 1 }, { unique: true });
export const SeatInventoryModel = model("SeatInventory", seatInventorySchema);

/* -------------------------------- bookings -------------------------------- */

/**
 * A passenger's claim on seats for one segment range of one trip.
 *
 * `state` and `version` are only ever changed together by a compare-and-set
 * (`updateOne({_id, state, version}, {$set:{state}, $inc:{version:1}})`), driven by the pure
 * state machine in @busflow/state-machine. `history` is the audit trail of every transition.
 */
const bookingSchema = new Schema(
  {
    userId: { type: objectId, required: true },
    tripId: { type: objectId, required: true },
    operatorId: { type: objectId, required: true },
    fromStopId: { type: objectId, required: true },
    toStopId: { type: objectId, required: true },
    fromIdx: { type: Number, required: true },
    toIdx: { type: Number, required: true },
    /** Bitmask of the segments travelled (see @busflow/inventory segMask). Same for every seat. */
    segMask: { type: Number, required: true },
    seatIndexes: { type: [Number], required: true },
    /** Total fare in paise (per-seat fare x seats). */
    amount: { type: Number, required: true },
    state: { type: String, enum: BOOKING_STATES, required: true },
    /** When the current hold (or payment window) ends. Taken from Redis's clock. */
    holdExpiresAt: { type: Date, required: true },
    /** When the bus reaches the boarding stop. Refund tiers are measured against it. */
    boardingAt: { type: Date, required: true },
    /** Trip service date, kept so the search cache can be invalidated without a trip lookup. */
    serviceDate: { type: String, required: true },
    idempotencyKey: { type: String, required: true },
    paymentId: { type: objectId },
    refundAmount: { type: Number },
    version: { type: Number, required: true, default: 0 },
    history: [
      {
        _id: false,
        from: { type: String, enum: [...BOOKING_STATES, null] },
        to: { type: String, enum: BOOKING_STATES, required: true },
        event: { type: String, enum: [...BOOKING_EVENTS, "CREATED", "RECONCILE_CONFLICT"], required: true },
        at: { type: Date, required: true },
      },
    ],
  },
  { timestamps: true },
);
// The same user retrying the same hold request can never create a second booking, even if the
// Redis idempotency record was lost: this unique index is the durable backstop.
bookingSchema.index({ userId: 1, idempotencyKey: 1 }, { unique: true });
bookingSchema.index({ tripId: 1, state: 1 });
bookingSchema.index({ userId: 1, createdAt: -1 });
// The expiry sweep: "bookings still holding seats whose hold has run out".
bookingSchema.index({ state: 1, holdExpiresAt: 1 });
export const BookingModel = model("Booking", bookingSchema);

/* --------------------------------- payments --------------------------------- */

export const PAYMENT_STATUSES = ["CREATED", "CAPTURED", "FAILED", "REFUND_PENDING", "REFUNDED"] as const;

const paymentSchema = new Schema(
  {
    bookingId: { type: objectId, required: true },
    userId: { type: objectId, required: true },
    provider: { type: String, required: true },
    gatewayOrderId: { type: String, required: true },
    gatewayPaymentId: { type: String },
    amount: { type: Number, required: true },
    currency: { type: String, required: true, default: "INR" },
    status: { type: String, enum: PAYMENT_STATUSES, required: true, default: "CREATED" },
    /** Amount still owed back to the customer (set when status is REFUND_PENDING). */
    refundAmount: { type: Number },
    refundId: { type: String },
    refundReason: { type: String },
    capturedAt: { type: Date },
    /** When reconciliation should next ask the provider about this order (null = stop asking). See BookingService.reconcilePayments. */
    reconcileAt: { type: Date },
    reconcileAttempts: { type: Number },
  },
  { timestamps: true },
);
paymentSchema.index({ gatewayOrderId: 1 }, { unique: true });
paymentSchema.index({ status: 1, reconcileAt: 1 }); // the payment reconciliation sweep
// Sparse: a payment has no gatewayPaymentId until the gateway reports a capture.
paymentSchema.index({ gatewayPaymentId: 1 }, { unique: true, sparse: true });
paymentSchema.index({ bookingId: 1 });
paymentSchema.index({ status: 1, updatedAt: 1 }); // the refund retry sweep
export const PaymentModel = model("Payment", paymentSchema);

/* ----------------------------- webhook deliveries ----------------------------- */

/**
 * One document per webhook event id ever received. The unique index on `gatewayEventId` is the
 * dedupe: gateways deliver at-least-once, so the same event arrives repeatedly.
 */
const webhookEventSchema = new Schema(
  {
    gatewayEventId: { type: String, required: true },
    type: { type: String, required: true },
    payloadHash: { type: String, required: true },
    receivedAt: { type: Date, required: true },
    processedAt: { type: Date },
    outcome: { type: String },
    attempts: { type: Number, default: 1 },
  },
  { timestamps: true },
);
webhookEventSchema.index({ gatewayEventId: 1 }, { unique: true });
export const WebhookEventModel = model("WebhookEvent", webhookEventSchema);

/* ----------------------------- outbox ----------------------------- */

/**
 * TRANSACTIONAL OUTBOX. A state change that other parts of the system must react to (a seat freed,
 * a booking confirmed) writes a row here IN THE SAME MongoDB TRANSACTION as the change itself. So
 * "state changed" and "event recorded" succeed or fail together; there is no window where a crash
 * leaves the state changed but the event lost (the dual-write problem). The relay (worker/outbox-relay.ts)
 * later publishes PENDING rows to the job queue.
 */
export const OUTBOX_STATUSES = ["PENDING", "PUBLISHED"] as const;
const outboxSchema = new Schema(
  {
    type: { type: String, required: true },
    aggregateId: { type: String, required: true },
    payload: { type: Schema.Types.Mixed, default: {} },
    status: { type: String, enum: OUTBOX_STATUSES, default: "PENDING" },
    attempts: { type: Number, default: 0 },
    lastError: { type: String },
    publishedAt: { type: Date },
  },
  { timestamps: true },
);
outboxSchema.index({ status: 1, createdAt: 1 }); // the relay's scan
export const OutboxModel = model("Outbox", outboxSchema);

/* ----------------------------- counters ----------------------------- */

/** Named monotonic counters (`findOneAndUpdate $inc`), used for the strict waitlist order. */
const counterSchema = new Schema({ _id: { type: String }, value: { type: Number, default: 0 } });
export const CounterModel = model("Counter", counterSchema);

/* ----------------------------- waitlist ----------------------------- */

export const WAITLIST_STATES = ["WAITING", "OFFERED", "CONVERTED", "EXPIRED", "CANCELLED"] as const;
export type WaitlistState = (typeof WAITLIST_STATES)[number];

/**
 * A passenger waiting for seats on a sold-out (trip, from, to). `seq` is a strictly increasing
 * number, so FIFO order never depends on clocks or on ties between simultaneous joins. When seats
 * free up the promoter creates an ordinary HELD booking (the OFFER) for the entry and moves it to
 * OFFERED; paying that booking converts it, letting the offer's hold lapse expires it.
 */
const waitlistSchema = new Schema(
  {
    tripId: { type: objectId, required: true },
    userId: { type: objectId, required: true },
    fromStopId: { type: objectId, required: true },
    toStopId: { type: objectId, required: true },
    fromIdx: { type: Number, required: true },
    toIdx: { type: Number, required: true },
    segMask: { type: Number, required: true },
    seatCount: { type: Number, required: true, min: 1 },
    seq: { type: Number, required: true },
    state: { type: String, enum: WAITLIST_STATES, default: "WAITING" },
    offeredBookingId: { type: objectId },
    offerExpiresAt: { type: Date },
    version: { type: Number, default: 0 },
  },
  { timestamps: true },
);
waitlistSchema.index({ seq: 1 }, { unique: true });
waitlistSchema.index({ tripId: 1, state: 1, seq: 1 }); // the promoter's scan, in FIFO order
waitlistSchema.index({ userId: 1, createdAt: -1 });
// One ACTIVE entry per (trip, user, from, to): rejoining is only possible after leaving or expiring.
waitlistSchema.index(
  { tripId: 1, userId: 1, fromIdx: 1, toIdx: 1 },
  { unique: true, partialFilterExpression: { state: { $in: ["WAITING", "OFFERED"] } } },
);
waitlistSchema.index({ offeredBookingId: 1 }, { sparse: true });
export const WaitlistEntryModel = model("WaitlistEntry", waitlistSchema);

/* --------------------------- notifications --------------------------- */

/** In-app notifications. `key` makes creation idempotent (consumers run at least once). */
const notificationSchema = new Schema(
  {
    userId: { type: objectId, required: true },
    key: { type: String, required: true },
    type: { type: String, required: true },
    title: { type: String, required: true },
    body: { type: String, required: true },
    data: { type: Schema.Types.Mixed, default: {} },
    readAt: { type: Date },
    emailedAt: { type: Date },
  },
  { timestamps: true },
);
notificationSchema.index({ key: 1 }, { unique: true });
notificationSchema.index({ userId: 1, createdAt: -1 });
export const NotificationModel = model("Notification", notificationSchema);

export const ALL_MODELS = [
  UserModel,
  RefreshTokenModel,
  StopModel,
  RouteModel,
  BusModel,
  TripModel,
  SeatInventoryModel,
  BookingModel,
  PaymentModel,
  WebhookEventModel,
  OutboxModel,
  CounterModel,
  WaitlistEntryModel,
  NotificationModel,
];

export { Types };
