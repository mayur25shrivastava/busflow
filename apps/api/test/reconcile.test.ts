import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PaymentModel } from "../src/db/models";
import { assertInventoryConsistent, buildWorld, type World } from "./booking-world";

/**
 * PAYMENT RECONCILIATION: the customer paid, the provider's webhooks never reached us. The sweeper
 * asks the provider and repairs the booking. (Found by the Phase 6 chaos run: see ADR 0018.)
 */
let w: World;
const A = 0, B = 1, C = 2, D = 3, E = 4;
beforeAll(async () => {
  w = await buildWorld({ PAYMENT_RECONCILE_AFTER_SECONDS: "1" });
});
afterAll(async () => {
  await w.ctx.close?.();
});

/** Make a payment "due" now, as if PAYMENT_RECONCILE_AFTER_SECONDS had elapsed. */
const makeDue = (bookingId: string, attempts = 0) => PaymentModel.updateOne({ _id: bookingId }, { $set: { reconcileAt: new Date(Date.now() - 1000), reconcileAttempts: attempts } });
const gw = () => w.ctx.gateway as unknown as { orderPayments: Map<string, { paymentId: string; status: "captured" | "failed"; amount: number; currency: string }[]>; failNextFetches(n: number): void };
const providerCaptured = (orderId: string, amount: number, paymentId: string) =>
  gw().orderPayments.set(orderId, [{ paymentId, status: "captured", amount, currency: "INR" }]);

describe("reconcilePayments", () => {
  it("confirms a booking whose capture webhook was lost", async () => {
    const trip = await w.makeTrip();
    const u = await w.passenger();
    const b = await w.mustHold(u, trip.id, A, C, [0]);
    const { orderId, amount } = await w.pay(u, b.id);
    providerCaptured(orderId, amount, "pay_lost_1");
    expect((await w.booking(b.id)).state).toBe("PAYMENT_PENDING");

    await makeDue(b.id);
    const r = await w.ctx.services.bookings.reconcilePayments();
    expect(r.recovered).toBeGreaterThanOrEqual(1);
    expect((await w.booking(b.id)).state).toBe("CONFIRMED");
    expect(await PaymentModel.findById(b.id).lean()).toMatchObject({ status: "CAPTURED", gatewayPaymentId: "pay_lost_1" });
    await assertInventoryConsistent(trip.id, 4);
  });

  it("is idempotent, and a late webhook for the same payment changes nothing", async () => {
    const trip = await w.makeTrip();
    const u = await w.passenger();
    const b = await w.mustHold(u, trip.id, A, B, [0]);
    const { orderId, amount } = await w.pay(u, b.id);
    providerCaptured(orderId, amount, "pay_twice");
    await makeDue(b.id);
    await w.ctx.services.bookings.reconcilePayments();
    const version = (await w.booking(b.id)).version;
    await makeDue(b.id); // looked at again (settled payments are re-checked), but nothing new is found
    expect((await w.capture(orderId, amount, { paymentId: "pay_twice" })).body.outcome).toBe("already_captured");
    expect((await w.ctx.services.bookings.reconcilePayments()).recovered).toBe(0);
    expect((await w.booking(b.id)).version).toBe(version);
  });

  it("a SECOND capture on an already-captured order (customer paid twice, webhook lost) is found and refunded", async () => {
    const trip = await w.makeTrip();
    const u = await w.passenger();
    const b = await w.mustHold(u, trip.id, A, B, [2]);
    const { orderId, amount } = await w.pay(u, b.id);
    expect((await w.capture(orderId, amount, { paymentId: "pay_first_ok" })).body.outcome).toBeDefined();
    expect((await w.booking(b.id)).state).toBe("CONFIRMED");
    // the provider also took a second payment; its webhook was abandoned and never arrives
    gw().orderPayments.set(orderId, [
      { paymentId: "pay_first_ok", status: "captured", amount, currency: "INR" },
      { paymentId: "pay_second_dup", status: "captured", amount, currency: "INR" },
    ]);
    const refunded = (w.ctx.gateway as unknown as { totalRefunded(): number });
    const before = refunded.totalRefunded();
    await makeDue(b.id);
    await w.ctx.services.bookings.reconcilePayments();
    expect(refunded.totalRefunded() - before).toBe(amount);
    expect(await PaymentModel.findOne({ gatewayPaymentId: "pay_second_dup" }).lean()).toMatchObject({ status: "REFUNDED", refundReason: "duplicate_payment" });
    expect((await w.booking(b.id)).state).toBe("CONFIRMED"); // the genuine sale is untouched
    // looking again refunds nothing more
    await makeDue(b.id);
    await w.ctx.services.bookings.reconcilePayments();
    expect(refunded.totalRefunded() - before).toBe(amount);
  });

  it("an expired booking whose seats are still free is confirmed (late payment honoured)", async () => {
    const trip = await w.makeTrip();
    const u = await w.passenger();
    const b = await w.mustHold(u, trip.id, A, B, [0]);
    const { orderId, amount } = await w.pay(u, b.id);
    const { BookingModel } = await import("../src/db/models");
    await BookingModel.updateOne({ _id: b.id }, { $set: { holdExpiresAt: new Date(Date.now() - 5000) } });
    await w.ctx.services.bookings.sweepExpired();
    expect((await w.booking(b.id)).state).toBe("EXPIRED");
    providerCaptured(orderId, amount, "pay_late_free");
    await makeDue(b.id);
    await w.ctx.services.bookings.reconcilePayments();
    expect((await w.booking(b.id)).state).toBe("CONFIRMED");
    await assertInventoryConsistent(trip.id, 4);
  });

  it("an expired booking whose seats were sold to someone else is refunded in full", async () => {
    const trip = await w.makeTrip();
    const slow = await w.passenger("slow");
    const b = await w.mustHold(slow, trip.id, B, D, [1]);
    const { orderId, amount } = await w.pay(slow, b.id);
    const { BookingModel } = await import("../src/db/models");
    await BookingModel.updateOne({ _id: b.id }, { $set: { holdExpiresAt: new Date(Date.now() - 5000) } });
    await w.ctx.services.bookings.sweepExpired();
    expect((await w.booking(b.id)).state).toBe("EXPIRED");
    // somebody else takes and pays for the same seat meanwhile
    const other = await w.passenger("other");
    const ob = await w.mustHold(other, trip.id, B, D, [1]);
    const op = await w.pay(other, ob.id);
    expect((await w.capture(op.orderId, op.amount)).status).toBe(200);
    expect((await w.booking(ob.id)).state).toBe("CONFIRMED");

    providerCaptured(orderId, amount, "pay_late_taken");
    await makeDue(b.id);
    await w.ctx.services.bookings.reconcilePayments();
    const pay = await PaymentModel.findById(b.id).lean();
    expect(pay).toMatchObject({ status: expect.stringMatching(/REFUND/), refundAmount: amount });
    expect((await w.booking(b.id)).state).toBe("EXPIRED");
    await assertInventoryConsistent(trip.id, 4);
  });

  it("leaves unpaid orders alone, backs off, and eventually stops asking", async () => {
    const trip = await w.makeTrip();
    const u = await w.passenger();
    const b = await w.mustHold(u, trip.id, C, D, [2]);
    await w.pay(u, b.id);
    // not due yet: not even looked at
    const before = await PaymentModel.findById(b.id).lean();
    expect((await w.ctx.services.bookings.reconcilePayments()).checked).toBe(0);
    expect(before!.reconcileAttempts).toBe(0);
    // due, but the provider has nothing: the next look is pushed out further each time
    await makeDue(b.id, 0);
    await w.ctx.services.bookings.reconcilePayments();
    const once = await PaymentModel.findById(b.id).lean();
    expect(once!.reconcileAttempts).toBe(1);
    expect(once!.reconcileAt!.getTime()).toBeGreaterThan(Date.now() + 1500); // after * 2^1 = 2s
    // after the maximum number of looks it stops for good
    await makeDue(b.id, 7);
    await w.ctx.services.bookings.reconcilePayments();
    expect((await PaymentModel.findById(b.id).lean())!.reconcileAt).toBeNull();
    expect((await w.booking(b.id)).state).toBe("PAYMENT_PENDING");
  });

  it("a provider outage leaves the payment due so the next sweep retries", async () => {
    const trip = await w.makeTrip();
    const u = await w.passenger();
    const b = await w.mustHold(u, trip.id, D, E, [3]);
    const { orderId, amount } = await w.pay(u, b.id);
    providerCaptured(orderId, amount, "pay_after_outage");
    await makeDue(b.id);
    gw().failNextFetches(1);
    expect((await w.ctx.services.bookings.reconcilePayments()).recovered).toBe(0);
    expect((await w.booking(b.id)).state).toBe("PAYMENT_PENDING");
    expect((await w.ctx.services.bookings.reconcilePayments()).recovered).toBe(1);
    expect((await w.booking(b.id)).state).toBe("CONFIRMED");
  });

  it("the sweep job runs it (the worker's safety net)", async () => {
    const trip = await w.makeTrip();
    const u = await w.passenger();
    const b = await w.mustHold(u, trip.id, A, B, [1]);
    const { orderId, amount } = await w.pay(u, b.id);
    providerCaptured(orderId, amount, "pay_via_sweep");
    await makeDue(b.id);
    const { JobHandlers } = await import("../src/worker/handlers");
    const s = w.ctx.services;
    const handlers = new JobHandlers(w.ctx.log, s.bookings, s.waitlist, s.notifications, s.scheduler);
    await handlers.handle({ type: "sweep", payload: {} } as never);
    expect((await w.booking(b.id)).state).toBe("CONFIRMED");
  });
});

/**
 * REGRESSION (found by the Phase 6 chaos run, ADR 0020): a customer pays twice for one order and both
 * captures are processed at the same moment. Both read the payment as unpaid; one wins and confirms; the
 * other fails to find seats and goes down the "refund my own payment" path, whose conditional write no
 * longer matched, so the second payment was never recorded or refunded: the customer was charged twice.
 */
describe("double capture of one order, processed concurrently", () => {
  it("deterministic: a refund of a stale payment view becomes a stray refund instead of vanishing", async () => {
    const trip = await w.makeTrip();
    const u = await w.passenger();
    const b = await w.mustHold(u, trip.id, A, B, [0]);
    const { orderId, amount } = await w.pay(u, b.id);
    const stale = await PaymentModel.findById(b.id).lean(); // read while still CREATED
    expect((await w.capture(orderId, amount, { paymentId: "pay_first" })).status).toBe(200); // the first capture wins
    const svc = w.ctx.services.bookings as unknown as { refundOwn(p: unknown, d: unknown, reason: string): Promise<string> };
    expect(await svc.refundOwn(stale, { paymentId: "pay_second", amount, currency: "INR" }, "seats_taken")).toBe("refunded:duplicate_payment");
    const stray = await PaymentModel.findOne({ gatewayPaymentId: "pay_second" }).lean();
    expect(stray).toMatchObject({ status: "REFUNDED", refundAmount: amount, refundReason: "duplicate_payment" });
    expect(await PaymentModel.findById(b.id).lean()).toMatchObject({ status: "CAPTURED", gatewayPaymentId: "pay_first" });
  });

  it("stress: 15 orders, two captures each fired together; the extra payment always ends up refunded", async () => {
    for (let i = 0; i < 15; i++) {
      const trip = await w.makeTrip();
      const u = await w.passenger();
      const b = await w.mustHold(u, trip.id, A, B, [0]);
      const { orderId, amount } = await w.pay(u, b.id);
      const both = await Promise.all([
        w.capture(orderId, amount, { paymentId: `pay_stress_a_${i}_xxxxxxxx`, id: `evt_stress_a_${i}_xxxxxxxx` }),
        w.capture(orderId, amount, { paymentId: `pay_stress_b_${i}_xxxxxxxx`, id: `evt_stress_b_${i}_xxxxxxxx` }),
      ]);
      expect(both.map((r) => r.status)).toEqual([200, 200]);
      const rows = await PaymentModel.find({ bookingId: b.id }).lean();
      expect(rows.map((r) => r.status).sort(), `iteration ${i}`).toEqual(["CAPTURED", "REFUNDED"]);
      expect((await w.booking(b.id)).state).toBe("CONFIRMED");
      await assertInventoryConsistent(trip.id, 4);
    }
  });
});
