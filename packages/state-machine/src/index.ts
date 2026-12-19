/**
 * BOOKING STATE MACHINE
 *
 * The only place that decides which booking status changes are legal. The service layer never
 * writes a status directly: it asks `nextState(current, event)` for the target (which throws on
 * an illegal move) and then applies it with a compare-and-set on (state, version), so two
 * racing requests cannot both perform the same transition.
 *
 *                 PAY_INITIATED            PAYMENT_CAPTURED
 *      HELD ───────────────────► PAYMENT_PENDING ────────────► CONFIRMED ──CANCEL_CONFIRMED──► CANCELLED ──REFUND_SETTLED──► REFUNDED
 *       │  │                            │   │                      ▲
 *       │  └─ USER_RELEASED ─► CANCELLED│   └─ PAYMENT_FAILED /    │ LATE_PAYMENT_CAPTURED
 *       │                               │      HOLD_EXPIRED        │
 *       └──────── HOLD_EXPIRED ─────────┴──────────► EXPIRED ──────┘
 *
 * Events are named for what HAPPENED, not for the desired status, so the table also documents
 * the business rules (for example only a late payment can bring an EXPIRED booking back).
 */

export const BOOKING_STATES = ["HELD", "PAYMENT_PENDING", "CONFIRMED", "EXPIRED", "CANCELLED", "REFUNDED"] as const;
export type BookingState = (typeof BOOKING_STATES)[number];

export const BOOKING_EVENTS = [
  "PAY_INITIATED", // passenger started payment; a gateway order exists
  "HOLD_EXPIRED", // the hold (or payment window) ran out before payment
  "USER_RELEASED", // passenger gave the seats up before paying
  "PAYMENT_CAPTURED", // verified webhook: money received while the hold was alive
  "PAYMENT_FAILED", // verified webhook: payment attempt failed
  "LATE_PAYMENT_CAPTURED", // verified webhook: money received AFTER the booking expired and the seats were re-acquired
  "CANCEL_CONFIRMED", // passenger cancelled a paid booking
  "REFUND_SETTLED", // the gateway refunded (or no refund was owed)
] as const;
export type BookingEvent = (typeof BOOKING_EVENTS)[number];

const TRANSITIONS: Readonly<Record<BookingState, Readonly<Partial<Record<BookingEvent, BookingState>>>>> = {
  HELD: { PAY_INITIATED: "PAYMENT_PENDING", HOLD_EXPIRED: "EXPIRED", USER_RELEASED: "CANCELLED" },
  PAYMENT_PENDING: { PAYMENT_CAPTURED: "CONFIRMED", PAYMENT_FAILED: "EXPIRED", HOLD_EXPIRED: "EXPIRED" },
  CONFIRMED: { CANCEL_CONFIRMED: "CANCELLED" },
  EXPIRED: { LATE_PAYMENT_CAPTURED: "CONFIRMED" },
  CANCELLED: { REFUND_SETTLED: "REFUNDED" },
  REFUNDED: {},
};

export class IllegalTransitionError extends Error {
  constructor(
    public readonly from: BookingState,
    public readonly event: BookingEvent,
  ) {
    super(`Illegal booking transition: ${from} cannot handle ${event}`);
    this.name = "IllegalTransitionError";
  }
}

export function canTransition(from: BookingState, event: BookingEvent): boolean {
  return TRANSITIONS[from][event] !== undefined;
}

/** The state `event` leads to from `from`. Throws IllegalTransitionError if the move is not allowed. */
export function nextState(from: BookingState, event: BookingEvent): BookingState {
  const to = TRANSITIONS[from][event];
  if (to === undefined) throw new IllegalTransitionError(from, event);
  return to;
}

/** Events that are legal in `state`. */
export function allowedEvents(state: BookingState): BookingEvent[] {
  return Object.keys(TRANSITIONS[state]) as BookingEvent[];
}

/** States in which a booking occupies seats only through a temporary hold. */
export const HOLDING_STATES: readonly BookingState[] = ["HELD", "PAYMENT_PENDING"];

/** States in which the seats are sold (the segment bits are set in the inventory). */
export const SEAT_OCCUPYING_STATES: readonly BookingState[] = ["CONFIRMED"];

export function isBookingState(value: unknown): value is BookingState {
  return typeof value === "string" && (BOOKING_STATES as readonly string[]).includes(value);
}
