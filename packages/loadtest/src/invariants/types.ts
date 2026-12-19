/**
 * A plain-data picture of the system's durable state, taken after a run. The checker is a PURE
 * function over this shape (so its own tests can hand it deliberately corrupted data), and
 * snapshot.ts is the only part that talks to MongoDB, Redis and the gateway.
 *
 * Ids are strings everywhere; masks are the same segment bitmasks the API uses.
 */
export interface BookingRow {
  id: string;
  tripId: string;
  state: string;
  segMask: number;
  seatIndexes: number[];
  amount: number;
  version: number;
  refundAmount?: number | undefined;
  history: { from: string | null; to: string; event: string }[];
}

export interface PaymentRow {
  id: string;
  bookingId: string;
  status: string; // CREATED | CAPTURED | FAILED | REFUND_PENDING | REFUNDED
  amount: number;
  gatewayPaymentId?: string | undefined;
  refundAmount?: number | undefined;
  refundId?: string | undefined;
  refundReason?: string | undefined;
}

export interface SeatRow {
  tripId: string;
  seatIndex: number;
  mask: number;
}

export interface TripRow {
  id: string;
  segmentCount: number;
  seatCount: number;
}

/** One live (unexpired) hold entry in Redis. */
export interface HoldRow {
  tripId: string;
  seatIndex: number;
  bookingId: string;
  segMask: number;
  expiresAtMs: number;
}

export interface WaitlistRow {
  id: string;
  state: string; // WAITING | OFFERED | CONVERTED | EXPIRED | CANCELLED
  offeredBookingId?: string | undefined;
}

/** What the payment provider says happened (its ledger is the source of truth for money). */
export interface GatewayLedger {
  /** Every payment the provider captured. */
  captured: { paymentId: string; orderId: string; amount: number }[];
  /** Every refund the provider actually issued (one per idempotency key). */
  refunds: { key: string; paymentId: string; amount: number }[];
}

export interface Snapshot {
  takenAtMs: number;
  trips: TripRow[];
  seats: SeatRow[];
  bookings: BookingRow[];
  payments: PaymentRow[];
  holds: HoldRow[];
  waitlist: WaitlistRow[];
  gateway: GatewayLedger;
  /** Work still in flight in the system (jobs, outbox rows, webhooks). Used by the quiescence checks. */
  backlog: { outboxPending: number; queueWaiting: number; queueActive: number; queueDead: number; gatewayUndelivered: number };
}

export type InvariantId = "I1_INVENTORY" | "I2_MONEY" | "I3_LIFECYCLE" | "I4_HOLDS" | "Q_QUIESCENCE";

export interface Violation {
  invariant: InvariantId;
  code: string;
  message: string;
}

export interface InvariantResult {
  id: InvariantId;
  title: string;
  /** How many individual facts were examined (so "passed" is never "checked nothing"). */
  checked: number;
  violations: Violation[];
}

export interface Report {
  ok: boolean;
  results: InvariantResult[];
  totals: {
    bookingsByState: Record<string, number>;
    capturedPaise: number;
    refundedPaise: number;
    confirmedPaise: number;
    retainedPaise: number;
  };
}
