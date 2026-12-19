import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Types } from "mongoose";
import { holdKey } from "../src/modules/bookings/hold.store";
import { buildWorld, type World } from "./booking-world";
import { bearer } from "./helpers";

let w: World;
beforeAll(async () => {
  w = await buildWorld();
});
afterAll(async () => {
  await w.close();
});
const A = 0, B = 1, E = 4;

describe("Redis / MongoDB reconciliation", () => {
  it("re-creates holds that Redis lost, for the remaining time, and the seat stays protected", async () => {
    const trip = await w.makeTrip();
    const [u, other] = [await w.passenger(), await w.passenger()];
    const held = await w.mustHold(u, trip.id, A, B, [0, 1]);
    await w.ctx.redis.flushdb(); // Redis restarts empty
    expect((await w.ctx.holds.heldMasks(trip.id, [0, 1])).get(0)).toBe(0);

    const stats = await w.ctx.bookings.reconcileHolds();
    expect(stats.reacquired).toBeGreaterThanOrEqual(1);
    expect((await w.ctx.holds.heldMasks(trip.id, [0, 1])).get(1)).toBe(0b0001);
    expect((await w.hold(other, trip.id, A, B, [1])).status).toBe(409);
    expect((await w.booking(held.id)).state).toBe("HELD");
    // idempotent: a second run has nothing to do for this booking
    expect((await w.ctx.bookings.reconcileHolds()).reacquired).toBe(0);
  });

  it("when Redis lost a hold and someone else took the seat meanwhile, MongoDB's older booking is expired, not double-held", async () => {
    const trip = await w.makeTrip();
    const [u1, u2] = [await w.passenger(), await w.passenger()];
    const first = await w.mustHold(u1, trip.id, A, E, [0]);
    await w.ctx.redis.flushdb();
    const second = await w.mustHold(u2, trip.id, A, E, [0]); // Redis thinks the seat is free
    const stats = await w.ctx.bookings.reconcileHolds();
    expect(stats.expired).toBe(1);
    // exactly one of the two keeps the seat held
    const states = [(await w.booking(first.id)).state, (await w.booking(second.id)).state].sort();
    expect(states).toEqual(["EXPIRED", "HELD"]);
    expect((await w.ctx.holds.heldMasks(trip.id, [0])).get(0)).toBe(0b1111);
  });

  it("removes Redis holds whose booking is cancelled, confirmed, or never existed, but not fresh in-flight ones", async () => {
    const trip = await w.makeTrip();
    const u = await w.passenger();
    const cancelled = await w.mustHold(u, trip.id, A, B, [0]);
    // put the hold back after cancelling, as a failed release would leave it
    await w.ctx.api().post(`/api/v1/bookings/${cancelled.id}/cancel`).set(bearer(u));
    const ttl = w.ctx.config.HOLD_TTL_SECONDS * 1000;
    const ghost = new Types.ObjectId().toHexString();
    const stale = Date.now() + ttl - 60_000; // expiry of a hold created ~60 s ago (older than the 30 s grace)
    const fresh = Date.now() + ttl; // created just now (a hold request between Redis and Mongo)
    await w.ctx.redis.hset(holdKey(trip.id, 0), cancelled.id, `1:${stale}`);
    await w.ctx.redis.hset(holdKey(trip.id, 1), ghost, `1:${stale}`);
    const inflight = new Types.ObjectId().toHexString();
    await w.ctx.redis.hset(holdKey(trip.id, 2), inflight, `1:${fresh}`);

    const stats = await w.ctx.bookings.reconcileHolds();
    expect(stats.orphansRemoved).toBeGreaterThanOrEqual(2);
    const entries = await w.ctx.holds.listAll();
    const mine = entries.filter((e) => e.tripId === trip.id).map((e) => e.bookingId);
    expect(mine).not.toContain(cancelled.id);
    expect(mine).not.toContain(ghost);
    expect(mine).toContain(inflight);
  });
});
