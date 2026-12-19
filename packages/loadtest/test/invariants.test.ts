import { describe, expect, it } from "vitest";
import { checkInvariants, formatReport, type BookingRow, type PaymentRow, type Snapshot } from "../src/invariants";

/** A small, fully consistent world. Each test corrupts exactly one thing and expects exactly that to be noticed. */
function clean(): Snapshot {
  const hist = (...steps: [string | null, string, string][]) => steps.map(([from, to, event]) => ({ from, to, event }));
  const created: [null, string, string] = [null, "HELD", "CREATED"];
  const paid = (id: string, extra: Partial<BookingRow>): BookingRow => ({
    id, tripId: "T", state: "CONFIRMED", segMask: 3, seatIndexes: [0], amount: 1000, version: 3,
    history: hist(created, ["HELD", "PAYMENT_PENDING", "PAY_INITIATED"], ["PAYMENT_PENDING", "CONFIRMED", "PAYMENT_CAPTURED"]),
    ...extra,
  });
  const bookings: BookingRow[] = [
    paid("A", { version: 2 }), // seat 0, segments 0-1
    paid("B", { segMask: 12, version: 2 }), // seat 0, segments 2-3
    // C: confirmed, then cancelled with a 50% refund, refund settled
    {
      id: "C", tripId: "T", state: "REFUNDED", segMask: 3, seatIndexes: [1], amount: 1000, version: 4, refundAmount: 500,
      history: hist(created, ["HELD", "PAYMENT_PENDING", "PAY_INITIATED"], ["PAYMENT_PENDING", "CONFIRMED", "PAYMENT_CAPTURED"], ["CONFIRMED", "CANCELLED", "CANCEL_CONFIRMED"], ["CANCELLED", "REFUNDED", "REFUND_SETTLED"]),
    },
    // D: never paid, hold expired
    { id: "D", tripId: "T", state: "EXPIRED", segMask: 3, seatIndexes: [2], amount: 1000, version: 1, history: hist(created, ["HELD", "EXPIRED", "HOLD_EXPIRED"]) },
    // E: expired, then a late payment arrived and the seats were gone: refunded in full, booking stays EXPIRED
    { id: "E", tripId: "T", state: "EXPIRED", segMask: 3, seatIndexes: [0], amount: 1000, version: 1, history: hist(created, ["HELD", "EXPIRED", "HOLD_EXPIRED"]) },
  ];
  const pay = (id: string, extra: Partial<PaymentRow>): PaymentRow => ({ id, bookingId: id, status: "CAPTURED", amount: 1000, gatewayPaymentId: `pay_${id}`, ...extra });
  const payments: PaymentRow[] = [
    pay("A", {}),
    pay("B", {}),
    pay("C", { status: "REFUNDED", refundAmount: 500, refundId: "rf_C", refundReason: "user_cancelled" }),
    pay("E", { status: "REFUNDED", refundAmount: 1000, refundId: "rf_E", refundReason: "late_payment_seats_taken" }),
  ];
  return {
    takenAtMs: 1_000_000,
    trips: [{ id: "T", segmentCount: 4, seatCount: 3 }],
    seats: [
      { tripId: "T", seatIndex: 0, mask: 15 },
      { tripId: "T", seatIndex: 1, mask: 0 },
      { tripId: "T", seatIndex: 2, mask: 0 },
    ],
    bookings,
    payments,
    holds: [],
    waitlist: [],
    gateway: {
      captured: ["A", "B", "C", "E"].map((id) => ({ paymentId: `pay_${id}`, orderId: `ord_${id}`, amount: 1000 })),
      refunds: [
        { key: "refund:C", paymentId: "pay_C", amount: 500 },
        { key: "refund:E", paymentId: "pay_E", amount: 1000 },
      ],
    },
    backlog: { outboxPending: 0, queueWaiting: 0, queueActive: 0, queueDead: 0, gatewayUndelivered: 0 },
  };
}

const codes = (s: Snapshot, opts?: { quiescent?: boolean }) => checkInvariants(s, opts).results.flatMap((r) => r.violations.map((x) => x.code)).sort();
const get = <T>(xs: T[], pred: (x: T) => boolean): T => xs.find(pred)!;

describe("invariant checker: accepts a consistent world", () => {
  it("reports ok, and says how much it examined", () => {
    const r = checkInvariants(clean());
    expect(formatReport(r)).not.toContain("FAIL");
    expect(r.ok).toBe(true);
    for (const res of r.results.filter((x) => x.id !== "I4_HOLDS")) expect(res.checked).toBeGreaterThan(0); // the clean world has no live holds
    // 4 captured; refunds 1500; tickets 2000; retained = 4000 - 1500 - 2000 = 500 (the 50% cancellation fee)
    expect(r.totals).toMatchObject({ capturedPaise: 4000, refundedPaise: 1500, confirmedPaise: 2000, retainedPaise: 500 });
  });
});

describe("I1 inventory: detects corrupted seat state", () => {
  it("two CONFIRMED bookings overlapping on one seat", () => {
    const s = clean();
    get(s.bookings, (b) => b.id === "B").segMask = 6; // segments 1-2 overlap A's 0-1
    expect(codes(s)).toContain("DOUBLE_BOOKED");
  });
  it("sold bits with no booking behind them (a leaked seat)", () => {
    const s = clean();
    get(s.seats, (r) => r.seatIndex === 2).mask = 1;
    expect(codes(s)).toEqual(["LEAKED_SEAT_BITS"]);
  });
  it("a CONFIRMED booking whose bits were never set (could be sold twice)", () => {
    const s = clean();
    get(s.seats, (r) => r.seatIndex === 0).mask = 3;
    expect(codes(s)).toEqual(["MISSING_SEAT_BITS"]);
  });
  it("bits beyond the trip's segment count", () => {
    const s = clean();
    get(s.seats, (r) => r.seatIndex === 0).mask = 15 | 16;
    expect(codes(s)).toContain("MASK_OUT_OF_RANGE");
  });
  it("a missing inventory row", () => {
    const s = clean();
    s.seats.pop();
    expect(codes(s)).toContain("SEAT_ROW_COUNT");
  });
});

describe("I2 money: detects corrupted payments and refunds", () => {
  it("a ticket confirmed on a payment the gateway never captured (forged webhook accepted)", () => {
    const s = clean();
    s.gateway.captured = s.gateway.captured.filter((c) => c.paymentId !== "pay_A");
    expect(codes(s)).toContain("PAYMENT_NOT_AT_GATEWAY");
  });
  it("money captured by the gateway that we have no record of", () => {
    const s = clean();
    s.gateway.captured.push({ paymentId: "pay_X", orderId: "ord_X", amount: 700 });
    expect(codes(s)).toEqual(expect.arrayContaining(["LOST_PAYMENT", "CONSERVATION_BROKEN"]));
  });
  it("a refund issued twice for one payment under different keys", () => {
    const s = clean();
    s.gateway.refunds.push({ key: "refund:C#2", paymentId: "pay_C", amount: 500 });
    expect(codes(s)).toEqual(expect.arrayContaining(["DOUBLE_REFUND", "LEDGER_MISMATCH"]));
  });
  it("a refund the gateway issued for a payment it never captured", () => {
    const s = clean();
    s.gateway.refunds.push({ key: "refund:Z", paymentId: "pay_Z", amount: 5 });
    expect(codes(s)).toContain("PHANTOM_REFUND");
  });
  it("our record says refunded but the gateway never refunded", () => {
    const s = clean();
    s.gateway.refunds = s.gateway.refunds.filter((r) => r.paymentId !== "pay_E");
    expect(codes(s)).toEqual(expect.arrayContaining(["LEDGER_MISMATCH"]));
  });
  it("payment CAPTURED for a booking that is not CONFIRMED (money taken, no ticket)", () => {
    const s = clean();
    get(s.bookings, (b) => b.id === "E").state = "EXPIRED";
    get(s.payments, (p) => p.id === "E").status = "CAPTURED";
    s.gateway.refunds = s.gateway.refunds.filter((r) => r.paymentId !== "pay_E");
    expect(codes(s)).toContain("CAPTURED_NO_TICKET");
  });
  it("a refund stuck in REFUND_PENDING after the system drained, but fine while still running", () => {
    const s = clean();
    const p = get(s.payments, (x) => x.id === "E");
    p.status = "REFUND_PENDING";
    s.gateway.refunds = s.gateway.refunds.filter((r) => r.paymentId !== "pay_E");
    expect(codes(s)).toContain("STUCK_REFUND");
    expect(codes(s, { quiescent: false })).not.toContain("STUCK_REFUND");
  });
  it("our-fault refunds must be full", () => {
    const s = clean();
    get(s.payments, (p) => p.id === "E").refundAmount = 400;
    s.gateway.refunds.find((r) => r.paymentId === "pay_E")!.amount = 400;
    expect(codes(s)).toContain("PARTIAL_REFUND_FOR_OUR_FAULT");
  });
  it("a refund larger than the payment", () => {
    const s = clean();
    get(s.payments, (p) => p.id === "C").refundAmount = 1500;
    s.gateway.refunds.find((r) => r.paymentId === "pay_C")!.amount = 1500;
    expect(codes(s)).toContain("REFUND_EXCEEDS_PAYMENT");
  });
  it("a confirmed amount that differs from the fare", () => {
    const s = clean();
    get(s.payments, (p) => p.id === "A").amount = 900;
    expect(codes(s)).toContain("AMOUNT_MISMATCH");
  });
  it("a cancelled booking's money kept with no recorded cancellation fee (conservation)", () => {
    const s = clean();
    get(s.payments, (p) => p.id === "C").refundAmount = 400; // record says 400, ledger says 500
    expect(codes(s)).toContain("LEDGER_MISMATCH");
  });
});

describe("I3 lifecycle: detects illegal histories", () => {
  it("an illegal transition", () => {
    const s = clean();
    get(s.bookings, (b) => b.id === "D").history[1] = { from: "HELD", to: "CONFIRMED", event: "PAYMENT_CAPTURED" };
    expect(codes(s)).toEqual(expect.arrayContaining(["ILLEGAL_TRANSITION", "STATE_HISTORY_MISMATCH"]));
  });
  it("a state that disagrees with the last history entry", () => {
    const s = clean();
    get(s.bookings, (b) => b.id === "D").state = "HELD";
    expect(codes(s)).toContain("STATE_HISTORY_MISMATCH");
  });
  it("a version that does not count the transitions (a lost or doubled CAS)", () => {
    const s = clean();
    get(s.bookings, (b) => b.id === "A").version = 5;
    expect(codes(s)).toEqual(["VERSION_MISMATCH"]);
  });
  it("a history that does not start at CREATED", () => {
    const s = clean();
    get(s.bookings, (b) => b.id === "D").history.shift();
    expect(codes(s)).toContain("BAD_START");
  });
  it("a booking stuck HELD after the system drained", () => {
    const s = clean();
    const d = get(s.bookings, (b) => b.id === "D");
    d.state = "HELD";
    d.history = [{ from: null, to: "HELD", event: "CREATED" }];
    d.version = 0;
    expect(codes(s)).toEqual(["STUCK_BOOKING"]);
    expect(codes(s, { quiescent: false })).toEqual([]);
  });
  it("a refund that was paid but never recorded on the booking", () => {
    const s = clean();
    const c = get(s.bookings, (b) => b.id === "C");
    c.state = "CANCELLED";
    c.history.pop();
    c.version = 3;
    expect(codes(s)).toContain("REFUND_NOT_SETTLED");
  });
  it("waitlist: an offer left OFFERED, and a CONVERTED entry without a confirmed booking", () => {
    const s = clean();
    s.waitlist = [{ id: "W1", state: "OFFERED", offeredBookingId: "D" }, { id: "W2", state: "CONVERTED", offeredBookingId: "D" }];
    expect(codes(s)).toEqual(expect.arrayContaining(["STUCK_OFFER", "CONVERTED_WITHOUT_BOOKING"]));
  });
});

describe("I4 holds: detects bad Redis holds", () => {
  const live = (over: object) => ({ tripId: "T", seatIndex: 2, bookingId: "D", segMask: 3, expiresAtMs: 2_000_000, ...over });
  it("a live hold for a booking that is no longer holding (a leaked hold)", () => {
    const s = clean();
    s.holds = [live({})];
    expect(codes(s)).toEqual(["LEAKED_HOLD"]);
  });
  it("an EXPIRED hold entry is ignored (lazy expiry)", () => {
    const s = clean();
    s.holds = [live({ expiresAtMs: 999_999 })];
    expect(codes(s)).toEqual([]);
  });
  it("two live holds overlapping on one seat", () => {
    const s = clean();
    for (const id of ["D", "E"]) {
      const b = get(s.bookings, (x) => x.id === id);
      b.state = "HELD";
      b.history = [{ from: null, to: "HELD", event: "CREATED" }];
      b.version = 0;
      b.seatIndexes = [2];
      b.segMask = id === "E" ? 6 : 3;
    }
    s.holds = [live({ bookingId: "D" }), live({ bookingId: "E", segMask: 6 })];
    expect(codes(s, { quiescent: false })).toEqual(["OVERLAPPING_HOLDS"]);
  });
  it("a hold on sold segments, and a hold for an unknown booking", () => {
    const s = clean();
    const d = get(s.bookings, (b) => b.id === "D");
    d.state = "HELD";
    d.history = [{ from: null, to: "HELD", event: "CREATED" }];
    d.version = 0;
    d.seatIndexes = [0];
    s.holds = [live({ bookingId: "D", seatIndex: 0, segMask: 3 }), live({ bookingId: "ghost" })];
    expect(codes(s, { quiescent: false })).toEqual(expect.arrayContaining(["HOLD_ON_SOLD_SEAT", "HOLD_FOR_UNKNOWN_BOOKING"]));
  });
});

describe("quiescence", () => {
  it("flags work still in flight", () => {
    const s = clean();
    s.backlog = { outboxPending: 2, queueWaiting: 0, queueActive: 1, queueDead: 1, gatewayUndelivered: 3 };
    expect(codes(s)).toEqual(["NOT_DRAINED", "NOT_DRAINED", "NOT_DRAINED", "NOT_DRAINED"]);
  });
  it("is skipped for a live (mid-run) check", () => {
    const s = clean();
    s.backlog = { outboxPending: 2, queueWaiting: 5, queueActive: 1, queueDead: 0, gatewayUndelivered: 3 };
    expect(codes(s, { quiescent: false })).toEqual([]);
  });
});
