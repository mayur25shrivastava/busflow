import mongoose, { Types } from "mongoose";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { BookingModel, PaymentModel, SeatInventoryModel } from "../src/db/models";
import { checkInvariants, loadSnapshot, type GatewayLedger } from "../../../packages/loadtest/src/invariants";
import { bearer } from "./helpers";
import { buildWorld, type World } from "./booking-world";

/**
 * The invariant checker against the REAL system: real bookings made through the HTTP API, read back
 * by the checker's own snapshot loader (raw collections + Redis, no shared code with the API), first
 * proving it accepts the genuine result, then proving it notices each way the real data can be damaged.
 * This is what makes "all invariants hold" after a chaos run mean something.
 */
let w: World;
let tripId: string;
let ledger: GatewayLedger;
let confirmedIds: string[] = [];

beforeAll(async () => {
  w = await buildWorld();
  const trip = await w.makeTrip();
  tripId = trip.id;
  ledger = { captured: [], refunds: [] };
  const pay = async (user: Awaited<ReturnType<World["passenger"]>>, from: number, to: number, seats: number[]) => {
    const b = await w.mustHold(user, tripId, from, to, seats);
    const p = await w.pay(user, b.id);
    const paymentId = `pay_${b.id}`;
    ledger.captured.push({ paymentId, orderId: p.orderId, amount: p.amount });
    expect((await w.capture(p.orderId, p.amount, { paymentId })).status).toBe(200);
    return { b, p, paymentId };
  };
  const u1 = await w.passenger("a");
  const u2 = await w.passenger("b");
  const u3 = await w.passenger("c");
  confirmedIds = [(await pay(u1, 1, 3, [0])).b.id, (await pay(u2, 3, 4, [0])).b.id];
  // u3 books and then cancels: a refund goes through the (in-process) gateway
  const third = await pay(u3, 0, 4, [1]);
  const cancel = await w.ctx.api().post(`/api/v1/bookings/${third.b.id}/cancel`).set(bearer(u3)).send({});
  expect(cancel.status).toBe(200);
  for (const [key, r] of (w.ctx.gateway as unknown as { refunds: Map<string, { paymentId?: string; amount: number }> }).refunds ?? []) {
    ledger.refunds.push({ key, paymentId: r.paymentId ?? third.paymentId, amount: r.amount });
  }
});
afterAll(async () => {
  await w.close();
});

const snapshot = () =>
  loadSnapshot({ db: mongoose.connection.db as never, redis: w.ctx.redis, tripIds: [tripId], fetchLedger: async () => ({ ...ledger, undelivered: 0 }) });
// No relay runs in this test world, so outbox rows stay PENDING: judge the safety invariants, not "drained".
const check = async () => checkInvariants(await snapshot(), { quiescent: false });
const codes = async () => (await check()).results.flatMap((r) => r.violations.map((x) => x.code)).sort();

describe("invariant checker against the real database", () => {
  it("accepts what the system actually produced, and examined real facts", async () => {
    const report = await check();
    expect(report.results.flatMap((r) => r.violations)).toEqual([]);
    expect(report.ok).toBe(true);
    expect(report.totals.bookingsByState).toMatchObject({ CONFIRMED: 2 });
    expect(report.results.find((r) => r.id === "I1_INVENTORY")!.checked).toBeGreaterThan(4);
    expect(report.totals.refundedPaise).toBeGreaterThan(0);
  });

  it("notices a seat marked sold with no booking behind it", async () => {
    await SeatInventoryModel.updateOne({ tripId: new Types.ObjectId(tripId), seatIndex: 3 }, { $set: { mask: 1 } });
    expect(await codes()).toEqual(["LEAKED_SEAT_BITS"]);
    await SeatInventoryModel.updateOne({ tripId: new Types.ObjectId(tripId), seatIndex: 3 }, { $set: { mask: 0 } });
    expect(await codes()).toEqual([]);
  });

  it("notices a confirmed booking whose seat bits were lost (it could be sold again)", async () => {
    const before = await w.seatMask(tripId, 0);
    await SeatInventoryModel.updateOne({ tripId: new Types.ObjectId(tripId), seatIndex: 0 }, { $set: { mask: 0 } });
    expect(await codes()).toEqual(["MISSING_SEAT_BITS"]);
    await SeatInventoryModel.updateOne({ tripId: new Types.ObjectId(tripId), seatIndex: 0 }, { $set: { mask: before } });
  });

  it("notices a second CONFIRMED booking forced onto an already-sold seat", async () => {
    const dup = await BookingModel.findById(confirmedIds[0]).lean();
    const clone = { ...dup!, _id: new Types.ObjectId(), idempotencyKey: "forged-duplicate-key" };
    await BookingModel.collection.insertOne(clone as never);
    expect(await codes()).toContain("DOUBLE_BOOKED");
    await BookingModel.collection.deleteOne({ _id: clone._id });
  });

  it("notices money that left the books: a captured payment record rolled back", async () => {
    const p = await PaymentModel.findOne({ bookingId: new Types.ObjectId(confirmedIds[1]) });
    await PaymentModel.updateOne({ _id: p!._id }, { $set: { status: "CREATED" } });
    expect(await codes()).toEqual(expect.arrayContaining(["CONFIRMED_WITHOUT_PAYMENT", "UNRECORDED_CAPTURE"]));
    await PaymentModel.updateOne({ _id: p!._id }, { $set: { status: "CAPTURED" } });
  });

  it("notices a ticket sold on a payment the gateway never captured (a forged webhook slipping through)", async () => {
    const saved = ledger.captured;
    ledger.captured = saved.filter((c) => c.paymentId !== `pay_${confirmedIds[0]}`);
    expect(await codes()).toContain("PAYMENT_NOT_AT_GATEWAY");
    ledger.captured = saved;
  });

  it("notices a tampered audit trail", async () => {
    await BookingModel.collection.updateOne({ _id: new Types.ObjectId(confirmedIds[1]) }, { $set: { "history.1.event": "PAYMENT_CAPTURED" } });
    expect(await codes()).toContain("ILLEGAL_TRANSITION");
    await BookingModel.collection.updateOne({ _id: new Types.ObjectId(confirmedIds[1]) }, { $set: { "history.1.event": "PAY_INITIATED" } });
    expect(await codes()).toEqual([]);
  });

  it("notices a leaked Redis hold for a booking that is already confirmed", async () => {
    await w.ctx.redis.hset(`hold:{${tripId}}:2`, confirmedIds[0]!, `${0b0110}:${Date.now() + 60_000}`);
    expect(await codes()).toEqual(expect.arrayContaining(["LEAKED_HOLD"]));
    await w.ctx.redis.del(`hold:{${tripId}}:2`);
    expect(await codes()).toEqual([]);
  });
});
