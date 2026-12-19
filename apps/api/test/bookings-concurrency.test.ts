import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Types } from "mongoose";
import { segMask } from "@busflow/inventory";
import { BookingModel, PaymentModel } from "../src/db/models";
import { assertInventoryConsistent, buildWorld, tokenFor, SEGMENTS, type World } from "./booking-world";

/**
 * THE concurrency proof for Phase 3. Real HTTP server, real Redis, real MongoDB replica set,
 * hundreds of simultaneous requests. Each test ends by reading the database and checking the
 * invariants (no double booking, inventory masks equal the confirmed bookings).
 */
let w: World;
let server: Server;
let base: string;

beforeAll(async () => {
  w = await buildWorld();
  server = w.ctx.app.listen(0);
  await new Promise((r) => server.once("listening", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1`;
});
afterAll(async () => {
  await new Promise((r) => server.close(r));
  await w.close();
});

const N = 500;

/** A request from a distinct (synthetic) user: tokens are stateless, so no DB user rows are needed. */
function holdAs(userId: string, tripId: string, from: number, to: number, seats: number[]) {
  return fetch(`${base}/bookings/hold`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${tokenFor(w.ctx.config.JWT_ACCESS_SECRET, userId)}`,
      "idempotency-key": `load-${userId}`,
    },
    body: JSON.stringify({ tripId, from: w.S[from], to: w.S[to], seatIndexes: seats }),
  }).then(async (r) => ({ status: r.status, body: (await r.json()) as { booking?: { id: string }; error?: { code: string } } }));
}

describe("500 parallel holds", () => {
  it("the same seat and segments: exactly ONE winner, 499 clean SEATS_UNAVAILABLE", async () => {
    const trip = await w.makeTrip();
    const results = await Promise.all(Array.from({ length: N }, () => holdAs(new Types.ObjectId().toHexString(), trip.id, 0, 4, [0])));
    const wins = results.filter((r) => r.status === 201);
    const losses = results.filter((r) => r.status === 409);
    expect(wins).toHaveLength(1);
    expect(losses).toHaveLength(N - 1);
    expect(losses.every((r) => r.body.error?.code === "SEATS_UNAVAILABLE")).toBe(true);
    expect(await BookingModel.countDocuments({ tripId: trip.id })).toBe(1);
    expect((await w.ctx.holds.heldMasks(trip.id, [0])).get(0)).toBe(0b1111);
  }, 60_000);

  it("overlapping segment ranges on one seat: every granted booking is disjoint from every other", async () => {
    const trip = await w.makeTrip();
    // every possible (from,to) range over 5 stops, many users each
    const ranges: [number, number][] = [];
    for (let f = 0; f < SEGMENTS; f++) for (let t = f + 1; t <= SEGMENTS; t++) ranges.push([f, t]);
    const results = await Promise.all(
      Array.from({ length: N }, (_, i) => {
        const [f, t] = ranges[i % ranges.length]!;
        return holdAs(new Types.ObjectId().toHexString(), trip.id, f, t, [0]).then((r) => ({ ...r, f, t }));
      }),
    );
    expect(results.every((r) => r.status === 201 || r.status === 409)).toBe(true);
    const granted = results.filter((r) => r.status === 201);
    expect(granted.length).toBeGreaterThanOrEqual(1);
    let union = 0;
    for (const g of granted) {
      const m = segMask(g.f, g.t, SEGMENTS);
      expect(union & m, `granted ranges overlap: ${g.f}->${g.t}`).toBe(0);
      union |= m;
    }
    expect((await w.ctx.holds.heldMasks(trip.id, [0])).get(0)).toBe(union);
    expect(await BookingModel.countDocuments({ tripId: trip.id })).toBe(granted.length);
  }, 60_000);

  it("multi-seat requests across a 4-seat bus: no seat is ever granted twice for the same segment", async () => {
    const trip = await w.makeTrip();
    const seatSets = [[0, 1], [1, 2], [2, 3], [0, 3], [0, 1, 2, 3], [2]];
    const results = await Promise.all(
      Array.from({ length: N }, (_, i) => {
        const seats = seatSets[i % seatSets.length]!;
        return holdAs(new Types.ObjectId().toHexString(), trip.id, 1, 3, seats).then((r) => ({ ...r, seats }));
      }),
    );
    const granted = results.filter((r) => r.status === 201);
    const perSeat = new Map<number, number>();
    for (const g of granted) for (const s of g.seats) perSeat.set(s, (perSeat.get(s) ?? 0) + 1);
    for (const [seat, count] of perSeat) expect(count, `seat ${seat} granted ${count} times`).toBe(1);
    const held = await w.ctx.holds.heldMasks(trip.id, [0, 1, 2, 3]);
    for (let s = 0; s < 4; s++) expect(held.get(s)).toBe(perSeat.has(s) ? 0b0110 : 0);
  }, 60_000);
});

describe("racing to pay", () => {
  it("100 users race for one seat and pay: exactly one booking ends CONFIRMED", async () => {
    const trip = await w.makeTrip();
    const users = await Promise.all(Array.from({ length: 100 }, () => w.passenger("racer")));
    const attempts = await Promise.all(users.map((u) => w.hold(u, trip.id, 0, 4, [0]).then((r) => ({ u, r }))));
    const winners = attempts.filter((a) => a.r.status === 201);
    expect(winners).toHaveLength(1);
    const { u, r } = winners[0]!;
    const { orderId, amount } = await w.pay(u, r.body.booking.id);
    await w.capture(orderId, amount);
    expect(await BookingModel.countDocuments({ tripId: trip.id, state: "CONFIRMED" })).toBe(1);
    await assertInventoryConsistent(trip.id);
  }, 60_000);

  it("with Redis wiped between holds, 20 bookings for one seat all reach payment; 20 simultaneous captures confirm exactly one and refund 19", async () => {
    const trip = await w.makeTrip();
    const paid: { bookingId: string; orderId: string; amount: number }[] = [];
    for (let i = 0; i < 20; i++) {
      const u = await w.passenger("wiped");
      const held = await w.mustHold(u, trip.id, 0, 4, [0]);
      const { orderId, amount } = await w.pay(u, held.id);
      paid.push({ bookingId: held.id, orderId, amount });
      await w.ctx.redis.flushdb(); // Redis forgets, so the next user can hold the same seat
    }
    const refundedBefore = w.ctx.gateway.totalRefunded();
    const results = await Promise.all(paid.map((p) => w.capture(p.orderId, p.amount)));
    expect(results.every((r) => r.status === 200)).toBe(true);
    const outcomes = results.map((r) => r.body.outcome as string);
    expect(outcomes.filter((o) => o === "confirmed")).toHaveLength(1);
    expect(outcomes.filter((o) => o === "refunded:seats_taken")).toHaveLength(19);
    expect(await BookingModel.countDocuments({ tripId: trip.id, state: "CONFIRMED" })).toBe(1);
    expect(await BookingModel.countDocuments({ tripId: trip.id, state: "EXPIRED" })).toBe(19);
    expect(w.ctx.gateway.totalRefunded() - refundedBefore).toBe(19 * paid[0]!.amount);
    // every refunded payment was marked REFUNDED, none is left pending
    expect(await PaymentModel.countDocuments({ bookingId: { $in: paid.map((p) => p.bookingId) }, status: "REFUNDED" })).toBe(19);
    await assertInventoryConsistent(trip.id);
  }, 60_000);
});
