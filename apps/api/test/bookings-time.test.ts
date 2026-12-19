import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { BookingModel, PaymentModel } from "../src/db/models";
import { assertInventoryConsistent, buildWorld, type World } from "./booking-world";
import { bearer } from "./helpers";

/** Hold and payment windows of ONE second, so expiry can be observed for real (no fake timers). */
let w: World;
beforeAll(async () => {
  w = await buildWorld({ HOLD_TTL_SECONDS: "1", PAYMENT_WINDOW_SECONDS: "1" });
});
afterAll(async () => {
  await w.close();
});
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const A = 0, B = 1;

describe("hold expiry", () => {
  it("frees the seat for someone else the moment the hold lapses, before any sweep runs", async () => {
    const trip = await w.makeTrip();
    const [u1, u2] = [await w.passenger(), await w.passenger()];
    await w.mustHold(u1, trip.id, A, B, [0]);
    expect((await w.hold(u2, trip.id, A, B, [0])).status).toBe(409);
    await sleep(1300);
    expect((await w.hold(u2, trip.id, A, B, [0])).status).toBe(201);
  });

  it("the sweeper marks lapsed bookings EXPIRED (HELD and PAYMENT_PENDING) and leaves live ones alone", async () => {
    const trip = await w.makeTrip();
    const [u1, u2, u3] = [await w.passenger(), await w.passenger(), await w.passenger()];
    const held = await w.mustHold(u1, trip.id, A, B, [0]);
    const paying = await w.mustHold(u2, trip.id, A, B, [1]);
    await w.pay(u2, paying.id);
    await sleep(1300);
    const live = await w.mustHold(u3, trip.id, A, B, [2]);
    expect(await w.ctx.bookings.sweepExpired()).toBeGreaterThanOrEqual(2);
    expect((await w.booking(held.id)).state).toBe("EXPIRED");
    expect((await w.booking(paying.id)).state).toBe("EXPIRED");
    expect((await w.booking(live.id)).state).toBe("HELD");
    expect(await w.ctx.bookings.sweepExpired()).toBe(0); // idempotent
  });

  it("paying after the hold lapsed fails with HOLD_LOST (and expires the booking)", async () => {
    const trip = await w.makeTrip();
    const u = await w.passenger();
    const held = await w.mustHold(u, trip.id, A, B, [0]);
    await sleep(1300);
    const res = await w.ctx.api().post(`/api/v1/bookings/${held.id}/pay`).set(bearer(u));
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe("HOLD_LOST");
    expect((await w.booking(held.id)).state).toBe("EXPIRED");
  });
});

describe("late payments (money wins over expiry)", () => {
  it("a capture arriving after expiry still confirms the booking when the seats are free", async () => {
    const trip = await w.makeTrip();
    const u = await w.passenger();
    const held = await w.mustHold(u, trip.id, A, B, [0]);
    const { orderId, amount } = await w.pay(u, held.id);
    await sleep(1300);
    await w.ctx.bookings.sweepExpired();
    expect((await w.booking(held.id)).state).toBe("EXPIRED");

    const res = await w.capture(orderId, amount);
    expect(res.body.outcome).toBe("confirmed_late");
    expect((await w.booking(held.id)).state).toBe("CONFIRMED");
    expect(await w.seatMask(trip.id, 0)).toBe(0b0001);
    await assertInventoryConsistent(trip.id);
  });

  it("a capture arriving after expiry is refunded when someone else holds the seat", async () => {
    const trip = await w.makeTrip();
    const [u, other] = [await w.passenger(), await w.passenger()];
    const held = await w.mustHold(u, trip.id, A, B, [0]);
    const { orderId, amount } = await w.pay(u, held.id);
    await sleep(1300);
    await w.ctx.bookings.sweepExpired();
    const taker = await w.mustHold(other, trip.id, A, B, [0]); // seat is legitimately free now

    const before = w.ctx.gateway.totalRefunded();
    const res = await w.capture(orderId, amount);
    expect(res.body.outcome).toBe("refunded:late_payment_seats_taken");
    expect(w.ctx.gateway.totalRefunded() - before).toBe(amount);
    expect((await w.booking(held.id)).state).toBe("EXPIRED");
    expect((await w.booking(taker.id)).state).toBe("HELD"); // the newcomer's hold is untouched
    expect(await PaymentModel.findById(held.id).lean()).toMatchObject({ status: "REFUNDED" });
  });

  it("a capture arriving after expiry is refunded when someone else already BOUGHT the seat", async () => {
    const trip = await w.makeTrip();
    const [u, buyer] = [await w.passenger(), await w.passenger()];
    const held = await w.mustHold(u, trip.id, A, B, [0]);
    const first = await w.pay(u, held.id);
    await sleep(1300);
    await w.ctx.bookings.sweepExpired();
    const mine = await w.mustHold(buyer, trip.id, A, B, [0]);
    const second = await w.pay(buyer, mine.id);
    expect((await w.capture(second.orderId, second.amount)).body.outcome).toBe("confirmed");

    const res = await w.capture(first.orderId, first.amount);
    expect(res.body.outcome).toBe("refunded:late_payment_seats_taken");
    expect((await w.booking(held.id)).state).toBe("EXPIRED");
    expect((await w.booking(mine.id)).state).toBe("CONFIRMED");
    await assertInventoryConsistent(trip.id);
  });

  it("payment.failed followed by a successful retry on the same order is honoured as a late capture", async () => {
    const trip = await w.makeTrip();
    const u = await w.passenger();
    const held = await w.mustHold(u, trip.id, A, B, [0]);
    const { orderId, amount } = await w.pay(u, held.id);
    const { buildWebhookEvent } = await import("../src/modules/payments/mock-gateway");
    await w.webhook(buildWebhookEvent({ type: "payment.failed", orderId, amount }));
    expect((await w.booking(held.id)).state).toBe("EXPIRED");
    expect((await w.capture(orderId, amount)).body.outcome).toBe("confirmed_late");
    expect(await BookingModel.findById(held.id).lean()).toMatchObject({ state: "CONFIRMED" });
  });
});
