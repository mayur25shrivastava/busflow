import { describe, expect, it } from "vitest";
import {
  BOOKING_EVENTS,
  BOOKING_STATES,
  HOLDING_STATES,
  IllegalTransitionError,
  SEAT_OCCUPYING_STATES,
  allowedEvents,
  canTransition,
  isBookingState,
  nextState,
  type BookingEvent,
  type BookingState,
} from "../src";

/** The specification, written independently of the implementation's table. */
const LEGAL: [BookingState, BookingEvent, BookingState][] = [
  ["HELD", "PAY_INITIATED", "PAYMENT_PENDING"],
  ["HELD", "HOLD_EXPIRED", "EXPIRED"],
  ["HELD", "USER_RELEASED", "CANCELLED"],
  ["PAYMENT_PENDING", "PAYMENT_CAPTURED", "CONFIRMED"],
  ["PAYMENT_PENDING", "PAYMENT_FAILED", "EXPIRED"],
  ["PAYMENT_PENDING", "HOLD_EXPIRED", "EXPIRED"],
  ["EXPIRED", "LATE_PAYMENT_CAPTURED", "CONFIRMED"],
  ["CONFIRMED", "CANCEL_CONFIRMED", "CANCELLED"],
  ["CANCELLED", "REFUND_SETTLED", "REFUNDED"],
];

describe("legal transitions", () => {
  it.each(LEGAL)("%s --%s--> %s", (from, event, to) => {
    expect(canTransition(from, event)).toBe(true);
    expect(nextState(from, event)).toBe(to);
  });
});

describe("illegal transitions", () => {
  it("rejects every (state, event) pair that is not in the specification, exhaustively", () => {
    const legal = new Set(LEGAL.map(([f, e]) => `${f}|${e}`));
    let checked = 0;
    for (const from of BOOKING_STATES) {
      for (const event of BOOKING_EVENTS) {
        if (legal.has(`${from}|${event}`)) continue;
        expect(canTransition(from, event), `${from}/${event}`).toBe(false);
        expect(() => nextState(from, event), `${from}/${event}`).toThrow(IllegalTransitionError);
        checked++;
      }
    }
    // 6 states x 8 events = 48 pairs, 9 legal
    expect(checked).toBe(BOOKING_STATES.length * BOOKING_EVENTS.length - LEGAL.length);
    expect(checked).toBe(39);
  });

  it("carries the offending state and event in the error", () => {
    try {
      nextState("REFUNDED", "PAY_INITIATED");
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(IllegalTransitionError);
      expect(e).toMatchObject({ from: "REFUNDED", event: "PAY_INITIATED" });
      expect((e as Error).message).toMatch(/REFUNDED.*PAY_INITIATED/);
    }
  });

  it("encodes the business rules that matter most", () => {
    // a paid booking can never silently expire
    expect(canTransition("CONFIRMED", "HOLD_EXPIRED")).toBe(false);
    // only a late PAYMENT can revive an expired booking, nothing else
    expect(allowedEvents("EXPIRED")).toEqual(["LATE_PAYMENT_CAPTURED"]);
    // a booking cannot be cancelled while payment is in flight
    expect(canTransition("PAYMENT_PENDING", "USER_RELEASED")).toBe(false);
    expect(canTransition("PAYMENT_PENDING", "CANCEL_CONFIRMED")).toBe(false);
    // you cannot pay twice or skip payment
    expect(canTransition("CONFIRMED", "PAYMENT_CAPTURED")).toBe(false);
    expect(canTransition("HELD", "PAYMENT_CAPTURED")).toBe(false);
    // refunds only follow cancellation
    expect(canTransition("CONFIRMED", "REFUND_SETTLED")).toBe(false);
  });
});

describe("shape of the graph", () => {
  it("has exactly one terminal state, REFUNDED", () => {
    expect(BOOKING_STATES.filter((s) => allowedEvents(s).length === 0)).toEqual(["REFUNDED"]);
  });

  it("makes every state reachable from HELD", () => {
    const seen = new Set<BookingState>(["HELD"]);
    const queue: BookingState[] = ["HELD"];
    while (queue.length) {
      const s = queue.shift()!;
      for (const e of allowedEvents(s)) {
        const n = nextState(s, e);
        if (!seen.has(n)) {
          seen.add(n);
          queue.push(n);
        }
      }
    }
    expect([...seen].sort()).toEqual([...BOOKING_STATES].sort());
  });

  it("has no cycles: a booking can never return to an earlier state", () => {
    const visiting = new Set<BookingState>();
    const done = new Set<BookingState>();
    const dfs = (s: BookingState) => {
      if (done.has(s)) return;
      expect(visiting.has(s), `cycle through ${s}`).toBe(false);
      visiting.add(s);
      for (const e of allowedEvents(s)) dfs(nextState(s, e));
      visiting.delete(s);
      done.add(s);
    };
    BOOKING_STATES.forEach(dfs);
  });

  it("classifies states for the seat logic", () => {
    expect(HOLDING_STATES).toEqual(["HELD", "PAYMENT_PENDING"]);
    expect(SEAT_OCCUPYING_STATES).toEqual(["CONFIRMED"]);
    expect(HOLDING_STATES.some((s) => SEAT_OCCUPYING_STATES.includes(s))).toBe(false);
  });

  it("recognises valid state names", () => {
    expect(isBookingState("HELD")).toBe(true);
    expect(isBookingState("held")).toBe(false);
    expect(isBookingState(undefined)).toBe(false);
  });
});
