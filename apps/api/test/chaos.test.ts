import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Types } from "mongoose";
import { BookingModel, NotificationModel, WaitlistEntryModel } from "../src/db/models";
import { bearer, type Account } from "./helpers";
import { assertInventoryConsistent, buildWorld, type BookingJson, type World } from "./booking-world";
import { makeWorkers } from "./worker-world";
import { waitFor } from "./util";

let w: World;
beforeAll(async () => {
  w = await buildWorld(); // default hold TTL: the holders' holds must not lapse mid-test
});
afterAll(async () => {
  await w.close();
});

const A = 0, E = 4;

/** Small deterministic PRNG so a failing chaos run can be replayed. */
function mulberry32(seed: number) {
  return () => {
    seed |= 0;
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe("chaos: handlers that crash before or after doing their work", () => {
  it("still ends in the correct state: at-least-once delivery plus idempotent handlers", async () => {
    const rand = mulberry32(42);
    let injected = 0;
    const workers = makeWorkers(w.ctx, {
      concurrency: 6,
      // 30% of runs fail BEFORE the work (nothing happened) and 30% fail AFTER it (work done, ack lost).
      wrap: (inner) => async (job) => {
        if (rand() < 0.3) {
          injected++;
          throw new Error("chaos: before");
        }
        await inner(job);
        if (rand() < 0.3) {
          injected++;
          throw new Error("chaos: after");
        }
      },
    });
    workers.start();
    try {
      const trip = await w.makeTrip();
      const holders: Account[] = [];
      const held: BookingJson[] = [];
      for (let seat = 0; seat < 4; seat++) {
        const h = await w.passenger(`h${seat}`);
        holders.push(h);
        held.push(await w.mustHold(h, trip.id, A, E, [seat]));
      }
      const waiters: Account[] = [];
      const entries: string[] = [];
      for (let i = 0; i < 6; i++) {
        const p = await w.passenger(`w${i}`);
        waiters.push(p);
        entries.push((await w.ctx.api().post("/api/v1/waitlist").set(bearer(p)).send({ tripId: trip.id, from: w.S[A], to: w.S[E], seatCount: 1 })).body.entry.id);
      }
      await Promise.all(held.map((b, i) => w.ctx.api().post(`/api/v1/bookings/${b.id}/cancel`).set(bearer(holders[i]!))));
      await waitFor(
        async () => (await WaitlistEntryModel.countDocuments({ _id: { $in: entries }, state: "OFFERED" })) === 4,
        30_000,
        "four offers despite chaos",
      );
      await workers.settle(30_000);

      expect(injected).toBeGreaterThan(5); // the chaos really happened
      expect((await w.ctx.services.queue.stats()).dead).toBe(0); // every job eventually succeeded
      const rows = await WaitlistEntryModel.find({ _id: { $in: entries } }).sort({ seq: 1 }).lean();
      expect(rows.map((r) => r.state)).toEqual(["OFFERED", "OFFERED", "OFFERED", "OFFERED", "WAITING", "WAITING"]);
      const offers = await BookingModel.find({ tripId: new Types.ObjectId(trip.id), idempotencyKey: /^waitlist:/ }).lean();
      expect(offers.filter((b) => b.state === "HELD").flatMap((b) => b.seatIndexes).sort()).toEqual([0, 1, 2, 3]);
      // Each notification exactly once, however many times its job ran.
      for (const p of waiters.slice(0, 4)) expect(await NotificationModel.countDocuments({ userId: new Types.ObjectId(p.id), type: "waitlist.offered" })).toBe(1);
      for (const h of holders) expect(await NotificationModel.countDocuments({ userId: new Types.ObjectId(h.id), type: "booking.cancelled" })).toBe(1);
      await assertInventoryConsistent(trip.id);
    } finally {
      await workers.stop();
    }
  });
});
