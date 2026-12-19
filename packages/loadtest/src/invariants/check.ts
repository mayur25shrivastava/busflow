import { IllegalTransitionError, nextState, type BookingEvent, type BookingState } from "@busflow/state-machine";
import type { BookingRow, InvariantResult, PaymentRow, Report, Snapshot, Violation } from "./types";

/**
 * INVARIANT-BASED VERIFICATION
 *
 * A load test that only reports latency proves the system is fast, not that it is right. After a
 * run (traffic plus chaos) we stop the world, let the background work drain, and then check facts
 * that must be true no matter what interleaving of requests, retries, crashes and duplicate
 * webhooks happened. We never compare against an "expected" run; we compare the final state
 * against itself, which is the only thing that scales to random traffic.
 *
 *   I1  Inventory: sold seat bits == exactly the CONFIRMED bookings, and no two overlap (no double booking).
 *   I2  Money:     every rupee the gateway captured is either a ticket, a refund, or a retained cancellation fee;
 *                  nothing is refunded twice, nothing is lost, nothing was accepted without a real payment.
 *   I3  Lifecycle: every booking's audit trail is a legal walk of the state machine ending in its current state,
 *                  and nothing is stuck mid-flight.
 *   I4  Holds:     Redis holds exist only for bookings that are still holding, and never overlap.
 *   Q   Quiescence: the outbox, queue and gateway have nothing left to do (otherwise I2/I3 might just be "not yet").
 *
 * The function is pure: tests feed it corrupted snapshots and assert it notices (the checker is
 * itself code, so it needs tests; a checker that always says "ok" is worse than none).
 */

export interface CheckOptions {
  /** True (default) when the system has drained, so "in flight" states count as violations. */
  quiescent?: boolean;
}

const HOLDING = new Set<string>(["HELD", "PAYMENT_PENDING"]);

const v = (invariant: Violation["invariant"], code: string, message: string): Violation => ({ invariant, code, message });

/* ----------------------------------- I1 ----------------------------------- */

function checkInventory(s: Snapshot): InvariantResult {
  const violations: Violation[] = [];
  let checked = 0;
  const confirmedBySeat = new Map<string, BookingRow[]>();
  for (const b of s.bookings) {
    if (b.state !== "CONFIRMED") continue;
    checked++;
    for (const seat of b.seatIndexes) {
      const k = `${b.tripId}:${seat}`;
      confirmedBySeat.set(k, [...(confirmedBySeat.get(k) ?? []), b]);
    }
  }

  const seatKeys = new Set<string>();
  const tripById = new Map(s.trips.map((t) => [t.id, t]));
  const seatsPerTrip = new Map<string, number>();
  for (const row of s.seats) {
    checked++;
    const key = `${row.tripId}:${row.seatIndex}`;
    seatKeys.add(key);
    seatsPerTrip.set(row.tripId, (seatsPerTrip.get(row.tripId) ?? 0) + 1);
    const holders = confirmedBySeat.get(key) ?? [];

    // Double booking: two CONFIRMED bookings whose segments overlap on one seat.
    let expected = 0;
    for (const h of holders) {
      if ((expected & h.segMask) !== 0) {
        violations.push(v("I1_INVENTORY", "DOUBLE_BOOKED", `trip ${row.tripId} seat ${row.seatIndex}: booking ${h.id} overlaps another CONFIRMED booking`));
      }
      expected |= h.segMask;
    }
    if (row.mask !== expected) {
      const leaked = row.mask & ~expected;
      const missing = expected & ~row.mask;
      if (leaked !== 0) violations.push(v("I1_INVENTORY", "LEAKED_SEAT_BITS", `trip ${row.tripId} seat ${row.seatIndex}: bits ${leaked} are sold but no CONFIRMED booking owns them`));
      if (missing !== 0) violations.push(v("I1_INVENTORY", "MISSING_SEAT_BITS", `trip ${row.tripId} seat ${row.seatIndex}: CONFIRMED booking(s) hold bits ${missing} that are not marked sold (it could be sold again)`));
    }
    const trip = tripById.get(row.tripId);
    if (trip && row.mask >>> trip.segmentCount !== 0) {
      violations.push(v("I1_INVENTORY", "MASK_OUT_OF_RANGE", `trip ${row.tripId} seat ${row.seatIndex}: mask ${row.mask} has bits beyond the ${trip.segmentCount} segments`));
    }
  }
  for (const [key, list] of confirmedBySeat) {
    if (!seatKeys.has(key)) violations.push(v("I1_INVENTORY", "UNKNOWN_SEAT", `CONFIRMED booking ${list[0]!.id} refers to a seat with no inventory row (${key})`));
  }
  for (const t of s.trips) {
    const n = seatsPerTrip.get(t.id) ?? 0;
    if (n !== t.seatCount) violations.push(v("I1_INVENTORY", "SEAT_ROW_COUNT", `trip ${t.id}: ${n} inventory rows for ${t.seatCount} seats`));
  }
  return { id: "I1_INVENTORY", title: "Seat inventory equals the confirmed bookings; no seat sold twice", checked, violations };
}

/* ----------------------------------- I2 ----------------------------------- */

function checkMoney(s: Snapshot, quiescent: boolean): { result: InvariantResult; totals: Report["totals"] } {
  const violations: Violation[] = [];
  let checked = 0;
  const bookingById = new Map(s.bookings.map((b) => [b.id, b]));
  const capturedAtGateway = new Map(s.gateway.captured.map((c) => [c.paymentId, c]));
  const refundsByPayment = new Map<string, { key: string; amount: number }[]>();
  for (const r of s.gateway.refunds) refundsByPayment.set(r.paymentId, [...(refundsByPayment.get(r.paymentId) ?? []), r]);
  const paymentsByGatewayId = new Map<string, PaymentRow>();
  const paymentsByBooking = new Map<string, PaymentRow[]>();
  for (const p of s.payments) {
    if (p.gatewayPaymentId) paymentsByGatewayId.set(p.gatewayPaymentId, p);
    paymentsByBooking.set(p.bookingId, [...(paymentsByBooking.get(p.bookingId) ?? []), p]);
  }

  // (a) every ticket was really paid for, exactly once, for the right amount.
  for (const b of s.bookings) {
    if (b.state !== "CONFIRMED") continue;
    checked++;
    const captured = (paymentsByBooking.get(b.id) ?? []).filter((p) => p.status === "CAPTURED");
    if (captured.length !== 1) {
      violations.push(v("I2_MONEY", captured.length === 0 ? "CONFIRMED_WITHOUT_PAYMENT" : "MULTIPLE_CAPTURES_KEPT", `booking ${b.id} is CONFIRMED with ${captured.length} captured payment(s)`));
      continue;
    }
    const p = captured[0]!;
    if (p.amount !== b.amount) violations.push(v("I2_MONEY", "AMOUNT_MISMATCH", `booking ${b.id}: fare ${b.amount} but payment ${p.amount}`));
    const g = p.gatewayPaymentId ? capturedAtGateway.get(p.gatewayPaymentId) : undefined;
    if (!g) violations.push(v("I2_MONEY", "PAYMENT_NOT_AT_GATEWAY", `booking ${b.id} was confirmed on payment ${p.gatewayPaymentId ?? "(none)"} that the gateway never captured (forged or replayed webhook accepted?)`));
    else if (g.amount !== b.amount) violations.push(v("I2_MONEY", "GATEWAY_AMOUNT_MISMATCH", `booking ${b.id}: fare ${b.amount} but gateway captured ${g.amount}`));
    if (refundsByPayment.has(p.gatewayPaymentId ?? "")) violations.push(v("I2_MONEY", "REFUNDED_TICKET", `booking ${b.id} is CONFIRMED but its payment was refunded`));
  }

  // (b) every payment record is consistent with its booking and with the gateway.
  let expectedRetained = 0;
  for (const p of s.payments) {
    checked++;
    const b = bookingById.get(p.bookingId);
    if (!b) {
      violations.push(v("I2_MONEY", "ORPHAN_PAYMENT", `payment ${p.id} refers to a missing booking`));
      continue;
    }
    if (p.status === "CAPTURED") {
      const keptByCancellation = (b.state === "CANCELLED" || b.state === "REFUNDED") && b.refundAmount === 0;
      if (b.state !== "CONFIRMED" && !keptByCancellation) {
        violations.push(v("I2_MONEY", "CAPTURED_NO_TICKET", `payment ${p.id} is CAPTURED but booking ${b.id} is ${b.state}: money taken, no ticket, no refund`));
      }
      if (keptByCancellation) expectedRetained += p.amount;
    }
    if (p.status === "REFUND_PENDING" && quiescent) {
      violations.push(v("I2_MONEY", "STUCK_REFUND", `payment ${p.id} is still REFUND_PENDING after the system drained`));
    }
    if (p.status === "REFUNDED") {
      const g = p.gatewayPaymentId ? capturedAtGateway.get(p.gatewayPaymentId) : undefined;
      const refunds = refundsByPayment.get(p.gatewayPaymentId ?? "") ?? [];
      const owed = p.refundAmount ?? 0;
      const issued = refunds.reduce((sum, r) => sum + r.amount, 0);
      if (!g) {
        violations.push(v("I2_MONEY", "REFUND_WITHOUT_CAPTURE", `payment ${p.id} was refunded but the gateway never captured ${p.gatewayPaymentId ?? "(none)"}`));
      } else {
        if (owed > g.amount) violations.push(v("I2_MONEY", "REFUND_EXCEEDS_PAYMENT", `payment ${p.id}: refund ${owed} exceeds captured ${g.amount}`));
        // Anything other than a passenger cancellation must give ALL the money back.
        if (p.refundReason !== "user_cancelled" && owed !== g.amount) {
          violations.push(v("I2_MONEY", "PARTIAL_REFUND_FOR_OUR_FAULT", `payment ${p.id} (${p.refundReason ?? "no reason"}): refunded ${owed} of ${g.amount}`));
        }
        if (p.refundReason === "user_cancelled") expectedRetained += g.amount - owed;
      }
      if (issued !== owed) violations.push(v("I2_MONEY", "LEDGER_MISMATCH", `payment ${p.id}: record says refunded ${owed}, gateway ledger says ${issued}`));
      if (b.refundAmount !== undefined && (p.refundReason === "user_cancelled" || p.refundReason === "trip_cancelled") && b.refundAmount !== owed) {
        violations.push(v("I2_MONEY", "BOOKING_REFUND_MISMATCH", `booking ${b.id} says refund ${b.refundAmount}, payment says ${owed}`));
      }
    }
  }

  // (c) from the gateway's side: no captured money is unaccounted for, nothing is refunded twice.
  for (const g of s.gateway.captured) {
    checked++;
    const p = paymentsByGatewayId.get(g.paymentId);
    if (!p) {
      violations.push(v("I2_MONEY", "LOST_PAYMENT", `gateway captured ${g.amount} (${g.paymentId}) but we have no record of it`));
    } else if (p.status === "CREATED" || p.status === "FAILED") {
      violations.push(v("I2_MONEY", "UNRECORDED_CAPTURE", `gateway captured ${g.paymentId} but payment ${p.id} is still ${p.status}`));
    }
    const refunds = refundsByPayment.get(g.paymentId) ?? [];
    if (refunds.length > 1) violations.push(v("I2_MONEY", "DOUBLE_REFUND", `payment ${g.paymentId} was refunded ${refunds.length} times (${refunds.map((r) => r.key).join(", ")})`));
    if (refunds.reduce((sum, r) => sum + r.amount, 0) > g.amount) violations.push(v("I2_MONEY", "OVER_REFUND", `payment ${g.paymentId}: refunded more than was captured`));
    if (refunds.length > 0 && p && p.status !== "REFUNDED" && quiescent) {
      violations.push(v("I2_MONEY", "REFUND_NOT_RECORDED", `gateway refunded ${g.paymentId} but payment ${p.id} is ${p.status}`));
    }
  }
  for (const r of s.gateway.refunds) {
    if (!capturedAtGateway.has(r.paymentId)) violations.push(v("I2_MONEY", "PHANTOM_REFUND", `gateway issued refund ${r.key} for a payment it never captured`));
  }

  // (d) conservation: captured - refunded = tickets + retained cancellation fees.
  const capturedPaise = s.gateway.captured.reduce((sum, c) => sum + c.amount, 0);
  const refundedPaise = s.gateway.refunds.reduce((sum, r) => sum + r.amount, 0);
  const confirmedPaise = s.bookings.filter((b) => b.state === "CONFIRMED").reduce((sum, b) => sum + b.amount, 0);
  const retainedPaise = capturedPaise - refundedPaise - confirmedPaise;
  checked++;
  if (quiescent && retainedPaise !== expectedRetained) {
    violations.push(v("I2_MONEY", "CONSERVATION_BROKEN", `captured ${capturedPaise} - refunded ${refundedPaise} - tickets ${confirmedPaise} = ${retainedPaise}, but cancellation fees explain only ${expectedRetained}`));
  }

  const bookingsByState: Record<string, number> = {};
  for (const b of s.bookings) bookingsByState[b.state] = (bookingsByState[b.state] ?? 0) + 1;
  return {
    result: { id: "I2_MONEY", title: "Money is conserved: captured = tickets + refunds + retained fees; no double or phantom refunds", checked, violations },
    totals: { bookingsByState, capturedPaise, refundedPaise, confirmedPaise, retainedPaise },
  };
}

/* ----------------------------------- I3 ----------------------------------- */

function checkLifecycle(s: Snapshot, quiescent: boolean): InvariantResult {
  const violations: Violation[] = [];
  let checked = 0;
  const bookingById = new Map(s.bookings.map((b) => [b.id, b]));
  const paymentsByBooking = new Map<string, PaymentRow[]>();
  for (const p of s.payments) paymentsByBooking.set(p.bookingId, [...(paymentsByBooking.get(p.bookingId) ?? []), p]);

  for (const b of s.bookings) {
    checked++;
    const h = b.history;
    if (h.length === 0 || h[0]!.event !== "CREATED" || h[0]!.from !== null || h[0]!.to !== "HELD") {
      violations.push(v("I3_LIFECYCLE", "BAD_START", `booking ${b.id}: history does not start with CREATED -> HELD`));
      continue;
    }
    for (let i = 1; i < h.length; i++) {
      const e = h[i]!;
      if (e.from !== h[i - 1]!.to) {
        violations.push(v("I3_LIFECYCLE", "BROKEN_CHAIN", `booking ${b.id}: step ${i} starts in ${e.from} but the previous step ended in ${h[i - 1]!.to}`));
        break;
      }
      try {
        const to = nextState(e.from as BookingState, e.event as BookingEvent);
        if (to !== e.to) violations.push(v("I3_LIFECYCLE", "WRONG_TARGET", `booking ${b.id}: ${e.from} --${e.event}--> ${e.to}, the state machine says ${to}`));
      } catch (err) {
        if (err instanceof IllegalTransitionError) violations.push(v("I3_LIFECYCLE", "ILLEGAL_TRANSITION", `booking ${b.id}: ${err.message}`));
        else throw err;
      }
    }
    if (h[h.length - 1]!.to !== b.state) violations.push(v("I3_LIFECYCLE", "STATE_HISTORY_MISMATCH", `booking ${b.id}: state ${b.state} but history ends in ${h[h.length - 1]!.to}`));
    // Every transition is a CAS that bumps `version` once, so version counts the transitions.
    if (b.version !== h.length - 1) violations.push(v("I3_LIFECYCLE", "VERSION_MISMATCH", `booking ${b.id}: version ${b.version} but ${h.length - 1} transition(s) recorded`));
    if (quiescent && HOLDING.has(b.state)) violations.push(v("I3_LIFECYCLE", "STUCK_BOOKING", `booking ${b.id} is still ${b.state} after the system drained (expiry never ran?)`));
    if (quiescent && b.state === "CANCELLED" && (b.refundAmount ?? 0) > 0) {
      const pay = (paymentsByBooking.get(b.id) ?? []).some((p) => p.status === "REFUNDED");
      if (pay) violations.push(v("I3_LIFECYCLE", "REFUND_NOT_SETTLED", `booking ${b.id}: refund was paid but the booking never reached REFUNDED`));
    }
  }

  for (const w of s.waitlist) {
    checked++;
    const offered = w.offeredBookingId ? bookingById.get(w.offeredBookingId) : undefined;
    if (w.state === "CONVERTED" && offered?.state !== "CONFIRMED") {
      violations.push(v("I3_LIFECYCLE", "CONVERTED_WITHOUT_BOOKING", `waitlist ${w.id} is CONVERTED but its offer booking is ${offered?.state ?? "missing"}`));
    }
    if (quiescent && w.state === "OFFERED") violations.push(v("I3_LIFECYCLE", "STUCK_OFFER", `waitlist ${w.id} is still OFFERED after the system drained`));
    if (w.state === "OFFERED" && offered && offered.state === "CONFIRMED" && quiescent) {
      violations.push(v("I3_LIFECYCLE", "PAID_OFFER_NOT_CONVERTED", `waitlist ${w.id}: its offer was paid but the entry was not converted`));
    }
  }
  return { id: "I3_LIFECYCLE", title: "Every booking followed a legal state-machine path; nothing is stuck", checked, violations };
}

/* ----------------------------------- I4 ----------------------------------- */

function checkHolds(s: Snapshot): InvariantResult {
  const violations: Violation[] = [];
  let checked = 0;
  const bookingById = new Map(s.bookings.map((b) => [b.id, b]));
  const live = s.holds.filter((h) => h.expiresAtMs > s.takenAtMs);
  const bySeat = new Map<string, typeof live>();
  for (const h of live) {
    checked++;
    const b = bookingById.get(h.bookingId);
    if (!b) violations.push(v("I4_HOLDS", "HOLD_FOR_UNKNOWN_BOOKING", `live hold on trip ${h.tripId} seat ${h.seatIndex} belongs to unknown booking ${h.bookingId}`));
    else {
      if (!HOLDING.has(b.state)) violations.push(v("I4_HOLDS", "LEAKED_HOLD", `live hold on trip ${h.tripId} seat ${h.seatIndex} belongs to ${b.state} booking ${b.id}: the seat is blocked for nobody`));
      if (h.segMask !== b.segMask) violations.push(v("I4_HOLDS", "HOLD_MASK_MISMATCH", `hold of booking ${b.id}: mask ${h.segMask} but booking says ${b.segMask}`));
      if (!b.seatIndexes.includes(h.seatIndex)) violations.push(v("I4_HOLDS", "HOLD_ON_FOREIGN_SEAT", `booking ${b.id} holds seat ${h.seatIndex} which is not one of its seats`));
    }
    const k = `${h.tripId}:${h.seatIndex}`;
    bySeat.set(k, [...(bySeat.get(k) ?? []), h]);
  }
  for (const [k, list] of bySeat) {
    for (let i = 0; i < list.length; i++) {
      for (let j = i + 1; j < list.length; j++) {
        if ((list[i]!.segMask & list[j]!.segMask) !== 0) violations.push(v("I4_HOLDS", "OVERLAPPING_HOLDS", `seat ${k}: bookings ${list[i]!.bookingId} and ${list[j]!.bookingId} hold overlapping segments at once`));
      }
    }
  }
  // A live hold must not overlap sold bits belonging to somebody else.
  const seatMask = new Map(s.seats.map((r) => [`${r.tripId}:${r.seatIndex}`, r.mask]));
  for (const h of live) {
    const b = bookingById.get(h.bookingId);
    if (b && HOLDING.has(b.state) && ((seatMask.get(`${h.tripId}:${h.seatIndex}`) ?? 0) & h.segMask) !== 0) {
      violations.push(v("I4_HOLDS", "HOLD_ON_SOLD_SEAT", `booking ${b.id} holds trip ${h.tripId} seat ${h.seatIndex} segments that are already sold`));
    }
  }
  return { id: "I4_HOLDS", title: "Redis holds belong only to holding bookings and never overlap or cover sold seats", checked, violations };
}

/* ------------------------------- quiescence ------------------------------- */

function checkQuiescence(s: Snapshot): InvariantResult {
  const b = s.backlog;
  const items: [string, number][] = [
    ["outbox rows pending", b.outboxPending],
    ["jobs waiting", b.queueWaiting],
    ["jobs active", b.queueActive],
    ["dead-letter jobs", b.queueDead],
    ["webhooks not yet delivered", b.gatewayUndelivered],
  ];
  const violations = items.filter(([, n]) => n !== 0).map(([what, n]) => v("Q_QUIESCENCE", "NOT_DRAINED", `${n} ${what}`));
  return { id: "Q_QUIESCENCE", title: "The system drained: no outbox rows, jobs or webhooks left", checked: items.length, violations };
}

/** Run every invariant over a snapshot. */
export function checkInvariants(snapshot: Snapshot, opts: CheckOptions = {}): Report {
  const quiescent = opts.quiescent ?? true;
  const money = checkMoney(snapshot, quiescent);
  const results = [checkInventory(snapshot), money.result, checkLifecycle(snapshot, quiescent), checkHolds(snapshot)];
  if (quiescent) results.push(checkQuiescence(snapshot));
  return { ok: results.every((r) => r.violations.length === 0), results, totals: money.totals };
}

export function formatReport(report: Report, maxPerInvariant = 5): string {
  const lines: string[] = [];
  for (const r of report.results) {
    lines.push(`${r.violations.length === 0 ? "PASS" : "FAIL"}  ${r.id.padEnd(14)} ${r.title}  (${r.checked} facts checked)`);
    for (const x of r.violations.slice(0, maxPerInvariant)) lines.push(`        - [${x.code}] ${x.message}`);
    if (r.violations.length > maxPerInvariant) lines.push(`        ... and ${r.violations.length - maxPerInvariant} more`);
  }
  const t = report.totals;
  lines.push(`money (paise): captured ${t.capturedPaise}, refunded ${t.refundedPaise}, tickets ${t.confirmedPaise}, retained fees ${t.retainedPaise}`);
  lines.push(`bookings: ${Object.entries(t.bookingsByState).map(([k, n]) => `${k}=${n}`).join(" ")}`);
  return lines.join("\n");
}
