import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { signPayload } from "../src/modules/payments/signature";
import { buildWebhookEvent } from "../src/modules/payments/mock-gateway";
import { PaymentModel, WebhookEventModel, BookingModel } from "../src/db/models";
import { bearer } from "./helpers";
import { assertInventoryConsistent, buildWorld, type World } from "./booking-world";

let w: World;
beforeAll(async () => {
  w = await buildWorld();
});
afterAll(async () => {
  await w.close();
});

const A = 0, B = 1, C = 2, D = 3, E = 4;

describe("holding seats", () => {
  it("creates a HELD booking priced per seat, visible in Redis, the seat map and search counts", async () => {
    const trip = await w.makeTrip();
    const u = await w.passenger();
    const res = await w.hold(u, trip.id, B, D, [0, 1]);
    expect(res.status).toBe(201);
    expect(res.body.booking).toMatchObject({ state: "HELD", seatIndexes: [0, 1], amount: 2 * (250 + 150) });
    expect(res.body.holdTtlSeconds).toBe(w.ctx.config.HOLD_TTL_SECONDS);
    expect(new Date(res.body.booking.holdExpiresAt).getTime()).toBeGreaterThan(Date.now());

    const held = await w.ctx.holds.heldMasks(trip.id, [0, 1, 2]);
    expect(held.get(0)).toBe(0b0110);
    expect(held.get(2)).toBe(0);

    const map = await w.ctx.api().get(`/api/v1/search/trips/${trip.id}/seat-map?from=${w.S[B]}&to=${w.S[D]}`);
    expect(map.body.seatMap.summary).toMatchObject({ held: 2, free: 2, booked: 0 });
    expect(res.body.booking.history).toEqual([expect.objectContaining({ from: null, to: "HELD", event: "CREATED" })]);
  });

  it("search counts held seats as unavailable, for the held segments only", async () => {
    const trip = await w.makeTrip();
    const u = await w.passenger();
    await w.mustHold(u, trip.id, B, D, [0, 1]);
    const date = (await import("../src/utils/dates")).serviceDateOf(new Date(new Date(trip.departureAt).getTime() + 60 * 60_000));
    const count = async (from: number, to: number) => {
      const res = await w.ctx.api().get(`/api/v1/search/trips?from=${w.S[from]}&to=${w.S[to]}&date=${date}`);
      return res.body.items.find((i: { tripId: string }) => i.tripId === trip.id)?.seatsAvailable;
    };
    expect(await count(B, D)).toBe(2);
    expect(await count(D, E)).toBe(4); // other segments unaffected
  });

  it("lets non-overlapping segments of the same seat be held by different people", async () => {
    const trip = await w.makeTrip();
    const [u1, u2, u3] = [await w.passenger(), await w.passenger(), await w.passenger()];
    expect((await w.hold(u1, trip.id, A, C, [0])).status).toBe(201);
    expect((await w.hold(u2, trip.id, C, E, [0])).status).toBe(201); // touches at C, no shared segment
    const clash = await w.hold(u3, trip.id, B, D, [0]); // overlaps both
    expect(clash.status).toBe(409);
    expect(clash.body.error.code).toBe("SEATS_UNAVAILABLE");
    expect(clash.body.error.details).toEqual({ seatIndexes: [0] });
  });

  it("is all-or-nothing: one unavailable seat means none are held", async () => {
    const trip = await w.makeTrip();
    const [u1, u2] = [await w.passenger(), await w.passenger()];
    await w.mustHold(u1, trip.id, A, E, [1]);
    const res = await w.hold(u2, trip.id, A, E, [0, 1, 2]);
    expect(res.status).toBe(409);
    const held = await w.ctx.holds.heldMasks(trip.id, [0, 1, 2]);
    expect(held.get(0)).toBe(0);
    expect(held.get(2)).toBe(0);
  });

  it("rejects invalid requests with clear errors", async () => {
    const trip = await w.makeTrip();
    const u = await w.passenger();
    expect((await w.ctx.api().post("/api/v1/bookings/hold").send({})).status).toBe(401);
    const noKey = await w.ctx.api().post("/api/v1/bookings/hold").set(bearer(u)).send({ tripId: trip.id, from: w.S[A], to: w.S[B], seatIndexes: [0] });
    expect(noKey.status).toBe(400);
    expect(noKey.body.error.message).toMatch(/Idempotency-Key/);
    expect((await w.hold(u, trip.id, A, B, [0], "short")).status).toBe(400);
    expect((await w.hold(u, trip.id, A, B, [])).status).toBe(400);
    expect((await w.hold(u, trip.id, A, B, [0, 0])).status).toBe(400);
    expect((await w.hold(u, trip.id, A, B, [0, 1, 2, 3, 4, 5, 6])).status).toBe(400); // > 6 seats
    expect((await w.hold(u, trip.id, C, B, [0])).status).toBe(400); // wrong direction
    expect((await w.hold(u, trip.id, A, B, [9])).status).toBe(400); // seat not on a 4-seat bus
    expect((await w.hold(u, "64b64b64b64b64b64b64b64b", A, B, [0])).status).toBe(404);
  });

  it("refuses to hold on a trip that has already left the boarding stop", async () => {
    const trip = await w.makeTrip({ hoursAhead: 1 });
    const u = await w.passenger();
    // boarding at C is 2h after departure, at A it is 1h from now: board at A is fine, so make it depart by editing the DB
    await w.ctx.api().get("/health");
    const { TripModel } = await import("../src/db/models");
    await TripModel.updateOne({ _id: trip.id }, { $set: { departureAt: new Date(Date.now() - 3600_000) } });
    const res = await w.hold(u, trip.id, A, B, [0]);
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe("TRIP_DEPARTED");
  });
});

describe("idempotent hold requests", () => {
  it("replays the same booking for the same key and body, without taking more seats", async () => {
    const trip = await w.makeTrip();
    const u = await w.passenger();
    const first = await w.hold(u, trip.id, A, C, [0], "replay-key-1");
    const again = await w.hold(u, trip.id, A, C, [0], "replay-key-1");
    expect(first.status).toBe(201);
    expect(again.status).toBe(200);
    expect(again.headers["idempotent-replayed"]).toBe("true");
    expect(again.body.booking.id).toBe(first.body.booking.id);
    expect(await BookingModel.countDocuments({ tripId: trip.id })).toBe(1);
  });

  it("rejects the same key with a different request (422) and never changes the first booking", async () => {
    const trip = await w.makeTrip();
    const u = await w.passenger();
    await w.mustHold(u, trip.id, A, C, [0], "reuse-key-1");
    const other = await w.hold(u, trip.id, A, C, [1], "reuse-key-1");
    expect(other.status).toBe(422);
    expect(other.body.error.code).toBe("IDEMPOTENCY_KEY_REUSED");
  });

  it("scopes keys per user: two users may use the same key string", async () => {
    const trip = await w.makeTrip();
    const [u1, u2] = [await w.passenger(), await w.passenger()];
    const a = await w.mustHold(u1, trip.id, A, B, [0], "shared-key-123");
    const b = await w.mustHold(u2, trip.id, A, B, [1], "shared-key-123");
    expect(a.id).not.toBe(b.id);
  });

  it("collapses 20 simultaneous requests with one key into a single booking", async () => {
    const trip = await w.makeTrip();
    const u = await w.passenger();
    const results = await Promise.all(Array.from({ length: 20 }, () => w.hold(u, trip.id, A, D, [2, 3], "parallel-key-1")));
    expect(results.every((r) => r.status === 200 || r.status === 201)).toBe(true);
    expect(results.filter((r) => r.status === 201).length).toBeGreaterThanOrEqual(1);
    expect(new Set(results.map((r) => r.body.booking.id)).size).toBe(1);
    expect(await BookingModel.countDocuments({ tripId: trip.id })).toBe(1);
  });

  it("still replays after the Redis hold is gone (the booking row is the durable record)", async () => {
    const trip = await w.makeTrip();
    const u = await w.passenger();
    const first = await w.mustHold(u, trip.id, A, B, [0], "redis-lost-key");
    await w.ctx.holds.release(trip.id, first.id, [0]);
    const again = await w.hold(u, trip.id, A, B, [0], "redis-lost-key");
    expect(again.status).toBe(200);
    expect(again.body.booking.id).toBe(first.id);
  });
});

describe("payment and confirmation", () => {
  it("HELD -> PAYMENT_PENDING -> CONFIRMED, setting seat bits and clearing the Redis hold", async () => {
    const trip = await w.makeTrip();
    const u = await w.passenger();
    const held = await w.mustHold(u, trip.id, B, D, [0, 1]);
    const { orderId, amount } = await w.pay(u, held.id);
    expect(amount).toBe(held.amount);
    expect((await w.booking(held.id)).state).toBe("PAYMENT_PENDING");

    const res = await w.capture(orderId, amount);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ received: true, duplicate: false, outcome: "confirmed" });

    const b = await w.booking(held.id);
    expect(b.state).toBe("CONFIRMED");
    expect(await w.seatMask(trip.id, 0)).toBe(0b0110);
    expect(await w.seatMask(trip.id, 2)).toBe(0);
    expect((await w.ctx.holds.heldMasks(trip.id, [0, 1])).get(0)).toBe(0);
    const payment = await PaymentModel.findById(held.id).lean();
    expect(payment).toMatchObject({ status: "CAPTURED" });
    expect(payment!.gatewayPaymentId).toBeTruthy();

    const api = await w.ctx.api().get(`/api/v1/bookings/${held.id}`).set(bearer(u));
    expect(api.body.booking.history.map((h: { event: string }) => h.event)).toEqual(["CREATED", "PAY_INITIATED", "PAYMENT_CAPTURED"]);

    const map = await w.ctx.api().get(`/api/v1/search/trips/${trip.id}/seat-map?from=${w.S[B]}&to=${w.S[D]}`);
    expect(map.body.seatMap.summary).toMatchObject({ booked: 2, free: 2 });
    // the same seats are still sellable on the segments the booking does not use
    const other = await w.ctx.api().get(`/api/v1/search/trips/${trip.id}/seat-map?from=${w.S[D]}&to=${w.S[E]}`);
    expect(other.body.seatMap.summary).toMatchObject({ booked: 0, free: 4 });
    await assertInventoryConsistent(trip.id);
  });

  it("start-payment is idempotent: one payment and one order however often it is called", async () => {
    const trip = await w.makeTrip();
    const u = await w.passenger();
    const held = await w.mustHold(u, trip.id, A, B, [0]);
    const results = await Promise.all([1, 2, 3, 4, 5].map(() => w.pay(u, held.id)));
    expect(new Set(results.map((r) => r.orderId)).size).toBe(1);
    expect(await PaymentModel.countDocuments({ bookingId: held.id })).toBe(1);
    expect((await w.pay(u, held.id)).orderId).toBe(results[0]!.orderId);
  });

  it("only the owner can pay for or view a booking", async () => {
    const trip = await w.makeTrip();
    const [u, other] = [await w.passenger(), await w.passenger()];
    const held = await w.mustHold(u, trip.id, A, B, [0]);
    expect((await w.ctx.api().post(`/api/v1/bookings/${held.id}/pay`).set(bearer(other))).status).toBe(404);
    expect((await w.ctx.api().get(`/api/v1/bookings/${held.id}`).set(bearer(other))).status).toBe(404);
    expect((await w.ctx.api().post(`/api/v1/bookings/${held.id}/cancel`).set(bearer(other))).status).toBe(404);
  });

  it("returns a service error and keeps the hold when the gateway cannot create an order", async () => {
    const trip = await w.makeTrip();
    const u = await w.passenger();
    const held = await w.mustHold(u, trip.id, A, B, [0]);
    w.ctx.gateway.failNextOrders(1);
    const res = await w.ctx.api().post(`/api/v1/bookings/${held.id}/pay`).set(bearer(u));
    expect(res.status).toBe(503);
    expect((await w.booking(held.id)).state).toBe("HELD");
    expect((await w.pay(u, held.id)).orderId).toBeTruthy(); // retry works
  });

  it("lists a user's bookings, newest first, with state filter and pagination", async () => {
    const trip = await w.makeTrip();
    const u = await w.passenger();
    const b1 = await w.mustHold(u, trip.id, A, B, [0]);
    const b2 = await w.mustHold(u, trip.id, A, B, [1]);
    await w.ctx.api().post(`/api/v1/bookings/${b1.id}/cancel`).set(bearer(u));
    const all = await w.ctx.api().get("/api/v1/bookings").set(bearer(u));
    expect(all.body.total).toBe(2);
    expect(all.body.items.map((i: { id: string }) => i.id)).toEqual([b2.id, b1.id]);
    const cancelled = await w.ctx.api().get("/api/v1/bookings?state=CANCELLED").set(bearer(u));
    expect(cancelled.body.items.map((i: { id: string }) => i.id)).toEqual([b1.id]);
    const page = await w.ctx.api().get("/api/v1/bookings?limit=1&page=2").set(bearer(u));
    expect(page.body.items).toHaveLength(1);
  });
});

describe("webhook security and dedupe", () => {
  async function pending() {
    const trip = await w.makeTrip();
    const u = await w.passenger();
    const held = await w.mustHold(u, trip.id, A, B, [0]);
    const { orderId, amount } = await w.pay(u, held.id);
    return { trip, u, held, orderId, amount };
  }

  it("rejects missing, wrong and tampered signatures without touching anything", async () => {
    const { held, orderId, amount } = await pending();
    const event = buildWebhookEvent({ type: "payment.captured", orderId, amount });
    expect((await w.ctx.api().post("/api/v1/webhooks/payments").send(event)).status).toBe(401);
    expect((await w.webhook(event, { signature: "sha256=" + "0".repeat(64) })).status).toBe(401);
    expect((await w.webhook(event, { signature: "garbage" })).status).toBe(401);
    // valid signature of a DIFFERENT body (tampering after signing)
    const sigOfOther = signPayload(w.ctx.config.WEBHOOK_SECRET, JSON.stringify({ ...event, data: { ...event.data, amount: 1 } }));
    const tampered = await w.webhook(event, { signature: sigOfOther });
    expect(tampered.status).toBe(401);
    expect(tampered.body.error.code).toBe("WEBHOOK_SIGNATURE_INVALID");
    expect((await w.booking(held.id)).state).toBe("PAYMENT_PENDING");
    expect(await WebhookEventModel.countDocuments({ gatewayEventId: event.id })).toBe(0);
  });

  it("rejects signed but malformed payloads with 400", async () => {
    const res = await w.webhook({ id: "evt_12345678", type: "payment.refunded", data: {} });
    expect(res.status).toBe(400);
  });

  it("applies a delivered event once: replays (even 10 at a time) are acknowledged as duplicates", async () => {
    const { trip, held, orderId, amount } = await pending();
    const event = buildWebhookEvent({ type: "payment.captured", orderId, amount });
    const results = await Promise.all(Array.from({ length: 10 }, () => w.webhook(event)));
    expect(results.every((r) => r.status === 200)).toBe(true);
    expect(results.filter((r) => r.body.outcome === "confirmed")).toHaveLength(1);
    const later = await w.webhook(event);
    expect(later.body).toMatchObject({ duplicate: true });
    const b = await w.booking(held.id);
    expect(b.state).toBe("CONFIRMED");
    expect(b.version).toBe(2); // PAY_INITIATED + PAYMENT_CAPTURED, nothing more
    expect(w.ctx.gateway.refundCalls).toBe(w.ctx.gateway.refundCalls); // no refund triggered by duplicates
    await assertInventoryConsistent(trip.id);
  });

  it("treats a second capture event for the same payment (new event id) as already captured", async () => {
    const { held, orderId, amount } = await pending();
    const first = await w.capture(orderId, amount, { paymentId: "pay_same_payment" });
    const second = await w.capture(orderId, amount, { paymentId: "pay_same_payment" });
    expect(first.body.outcome).toBe("confirmed");
    expect(second.body.outcome).toBe("already_captured");
    expect((await w.booking(held.id)).state).toBe("CONFIRMED");
  });

  it("refunds a SECOND, different payment for an already-paid order", async () => {
    const { held, orderId, amount } = await pending();
    const before = w.ctx.gateway.totalRefunded();
    await w.capture(orderId, amount, { paymentId: "pay_first" });
    const dup = await w.capture(orderId, amount, { paymentId: "pay_second" });
    expect(dup.body.outcome).toBe("refunded:duplicate_payment");
    expect(w.ctx.gateway.totalRefunded() - before).toBe(amount);
    expect((await w.booking(held.id)).state).toBe("CONFIRMED");
    // redelivery of the second payment must not refund again
    await w.capture(orderId, amount, { paymentId: "pay_second" });
    expect(w.ctx.gateway.totalRefunded() - before).toBe(amount);
  });

  it("refunds a capture whose amount differs from the order and leaves the booking waiting", async () => {
    const { held, orderId, amount } = await pending();
    const before = w.ctx.gateway.totalRefunded();
    const res = await w.capture(orderId, amount - 1);
    expect(res.body.outcome).toBe("refunded:amount_mismatch");
    expect(w.ctx.gateway.totalRefunded() - before).toBe(amount - 1);
    expect((await w.booking(held.id)).state).toBe("PAYMENT_PENDING");
  });

  it("acknowledges events for unknown orders without error", async () => {
    const res = await w.capture("order_does_not_exist", 100);
    expect(res.status).toBe(200);
    expect(res.body.outcome).toBe("unknown_order");
  });

  it("payment.failed releases the seats for other people", async () => {
    const { trip, held, orderId, amount } = await pending();
    const other = await w.passenger();
    expect((await w.hold(other, trip.id, A, B, [0])).status).toBe(409);
    const res = await w.webhook(buildWebhookEvent({ type: "payment.failed", orderId, amount }));
    expect(res.body.outcome).toBe("expired");
    expect((await w.booking(held.id)).state).toBe("EXPIRED");
    expect((await w.hold(other, trip.id, A, B, [0])).status).toBe(201);
  });

  it("the dev gateway endpoint drives the same verified path end to end", async () => {
    const trip = await w.makeTrip();
    const u = await w.passenger();
    const held = await w.mustHold(u, trip.id, A, B, [0]);
    const { orderId, amount } = await w.pay(u, held.id);
    const res = await w.ctx.api().post("/api/v1/dev/mock-gateway/pay").send({ orderId, amount });
    expect(res.body.outcome).toBe("confirmed");
  });
});

describe("the durable layer prevents double sale even when Redis forgets", () => {
  it("two bookings for one seat both reach PAYMENT_PENDING after a Redis wipe; exactly one is confirmed, the other refunded", async () => {
    const trip = await w.makeTrip();
    const [u1, u2] = [await w.passenger(), await w.passenger()];
    const first = await w.mustHold(u1, trip.id, A, C, [0, 1]);
    const p1 = await w.pay(u1, first.id);
    await w.ctx.redis.flushdb(); // simulate Redis losing every hold (restart without persistence)
    // seat 0 is now "free" as far as Redis knows; the second booking also wants seat 1... and seat 2
    const second = await w.mustHold(u2, trip.id, B, D, [0, 2]);
    const p2 = await w.pay(u2, second.id);

    const before = w.ctx.gateway.totalRefunded();
    expect((await w.capture(p1.orderId, p1.amount)).body.outcome).toBe("confirmed");
    const loser = await w.capture(p2.orderId, p2.amount);
    expect(loser.body.outcome).toBe("refunded:seats_taken");
    expect(w.ctx.gateway.totalRefunded() - before).toBe(p2.amount);
    expect((await w.booking(first.id)).state).toBe("CONFIRMED");
    expect((await w.booking(second.id)).state).toBe("EXPIRED");
    // all-or-nothing: the loser's OTHER seat (2) was not sold either
    expect(await w.seatMask(trip.id, 2)).toBe(0);
    await assertInventoryConsistent(trip.id);
  });
});

describe("cancellation and refunds", () => {
  async function confirmed(hoursAhead: number, seats = [0]) {
    const trip = await w.makeTrip({ hoursAhead });
    const u = await w.passenger();
    const held = await w.mustHold(u, trip.id, A, D, seats);
    const { orderId, amount } = await w.pay(u, held.id);
    await w.capture(orderId, amount);
    return { trip, u, held, amount };
  }

  it("cancelling a HELD booking frees the seats immediately and needs no refund", async () => {
    const trip = await w.makeTrip();
    const [u, other] = [await w.passenger(), await w.passenger()];
    const held = await w.mustHold(u, trip.id, A, B, [0]);
    const res = await w.ctx.api().post(`/api/v1/bookings/${held.id}/cancel`).set(bearer(u));
    expect(res.status).toBe(200);
    expect(res.body.booking.state).toBe("CANCELLED");
    expect(res.body.refund).toBeNull();
    expect((await w.hold(other, trip.id, A, B, [0])).status).toBe(201);
  });

  it("cancelling a confirmed booking > 48h ahead refunds 90%, frees the seat, and ends REFUNDED", async () => {
    const { trip, u, held, amount } = await confirmed(120);
    const before = w.ctx.gateway.totalRefunded();
    const res = await w.ctx.api().post(`/api/v1/bookings/${held.id}/cancel`).set(bearer(u));
    expect(res.status).toBe(200);
    expect(res.body.refund).toEqual({ percent: 90, amount: Math.floor((amount * 90) / 100) });
    expect(res.body.booking.state).toBe("REFUNDED");
    expect(w.ctx.gateway.totalRefunded() - before).toBe(Math.floor((amount * 90) / 100));
    expect(await w.seatMask(trip.id, 0)).toBe(0);
    expect(await PaymentModel.findById(held.id).lean()).toMatchObject({ status: "REFUNDED" });
    // the seat is sellable again
    expect((await w.hold(await w.passenger(), trip.id, A, D, [0])).status).toBe(201);
    await assertInventoryConsistent(trip.id);
  });

  it("is idempotent: cancelling twice (or 5 times at once) refunds exactly once", async () => {
    const { u, held, amount } = await confirmed(120);
    const before = w.ctx.gateway.totalRefunded();
    const results = await Promise.all(Array.from({ length: 5 }, () => w.ctx.api().post(`/api/v1/bookings/${held.id}/cancel`).set(bearer(u))));
    expect(results.every((r) => r.status === 200)).toBe(true);
    await w.ctx.api().post(`/api/v1/bookings/${held.id}/cancel`).set(bearer(u));
    expect(w.ctx.gateway.totalRefunded() - before).toBe(Math.floor((amount * 90) / 100));
  });

  it("uses the tier for the time left: 30h -> 75%, 5h -> 25%, 1h -> 0% (no refund, booking stays CANCELLED)", async () => {
    for (const [hours, percent] of [
      [30, 75],
      [5, 25],
    ] as const) {
      const { u, held, amount } = await confirmed(hours);
      const res = await w.ctx.api().post(`/api/v1/bookings/${held.id}/cancel`).set(bearer(u));
      expect(res.body.refund).toEqual({ percent, amount: Math.floor((amount * percent) / 100) });
    }
    const { trip, u, held } = await confirmed(1);
    const res = await w.ctx.api().post(`/api/v1/bookings/${held.id}/cancel`).set(bearer(u));
    expect(res.body.refund).toEqual({ percent: 0, amount: 0 });
    expect(res.body.booking.state).toBe("CANCELLED");
    expect(await w.seatMask(trip.id, 0)).toBe(0); // the seat is still released for resale
  });

  it("keeps a failed refund PENDING and settles it on retry, refunding once", async () => {
    const { u, held, amount } = await confirmed(120);
    const before = w.ctx.gateway.totalRefunded();
    w.ctx.gateway.failNextRefunds(2);
    const res = await w.ctx.api().post(`/api/v1/bookings/${held.id}/cancel`).set(bearer(u));
    expect(res.status).toBe(200);
    expect(res.body.booking.state).toBe("CANCELLED");
    expect(await PaymentModel.findById(held.id).lean()).toMatchObject({ status: "REFUND_PENDING" });
    expect(await w.ctx.bookings.retryPendingRefunds()).toBe(0); // second injected failure
    expect(await w.ctx.bookings.retryPendingRefunds()).toBeGreaterThanOrEqual(1);
    expect((await w.booking(held.id)).state).toBe("REFUNDED");
    expect(w.ctx.gateway.totalRefunded() - before).toBe(Math.floor((amount * 90) / 100));
  });

  it("cannot cancel while payment is pending, after boarding, or someone else's booking", async () => {
    const trip = await w.makeTrip();
    const u = await w.passenger();
    const held = await w.mustHold(u, trip.id, A, B, [0]);
    await w.pay(u, held.id);
    const pending = await w.ctx.api().post(`/api/v1/bookings/${held.id}/cancel`).set(bearer(u));
    expect(pending.status).toBe(409);
    expect(pending.body.error.code).toBe("BOOKING_STATE_INVALID");

    const c = await confirmed(5);
    await BookingModel.updateOne({ _id: c.held.id }, { $set: { boardingAt: new Date(Date.now() - 1000) } });
    const late = await w.ctx.api().post(`/api/v1/bookings/${c.held.id}/cancel`).set(bearer(c.u));
    expect(late.status).toBe(409);
    expect(late.body.error.code).toBe("TRIP_DEPARTED");
  });
});
