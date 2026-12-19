import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomBytes } from "node:crypto";
import { Redis } from "ioredis";
import { segMask } from "@busflow/inventory";
import { HoldStore } from "../src/modules/bookings/hold.store";

/**
 * The Lua scripts are the atomic core of seat holding, so they are tested directly against a
 * real Redis, below the HTTP layer. Route used throughout: 4 segments (stops A..E = 0..4).
 */
let redis: Redis;
let store: HoldStore;

beforeAll(() => {
  redis = new Redis(process.env.TEST_REDIS_URL ?? "redis://127.0.0.1:6379");
  store = new HoldStore(redis);
});
afterAll(async () => {
  await redis.quit();
});

const newTrip = () => randomBytes(12).toString("hex");
const id = () => randomBytes(12).toString("hex");
const AC = segMask(0, 2, 4);
const CE = segMask(2, 4, 4);
const BD = segMask(1, 3, 4);
const AB = segMask(0, 1, 4);

const acquire = (tripId: string, over: Partial<Parameters<HoldStore["acquire"]>[0]> & { seats: number[]; mask: number }) =>
  store.acquire({
    tripId,
    bookingId: over.bookingId ?? id(),
    seatIndexes: over.seats,
    segMask: over.mask,
    ttlMs: over.ttlMs ?? 60_000,
    committed: over.committed ?? over.seats.map(() => 0),
  });

describe("acquire", () => {
  it("grants free seats and reports an expiry from Redis's clock", async () => {
    const t = newTrip();
    const before = Date.now();
    const r = await acquire(t, { seats: [0, 1], mask: AC, ttlMs: 5000 });
    expect(r.ok).toBe(true);
    if (r.ok) expect(Math.abs(r.expiresAtMs - (before + 5000))).toBeLessThan(2000); // sandbox clocks agree closely
  });

  it("lets disjoint segments of the SAME seat be held together (A->C and C->E)", async () => {
    const t = newTrip();
    expect((await acquire(t, { seats: [0], mask: AC })).ok).toBe(true);
    expect((await acquire(t, { seats: [0], mask: CE })).ok).toBe(true);
    expect((await acquire(t, { seats: [0], mask: BD })).ok).toBe(false); // overlaps both
  });

  it("rejects overlapping segments and names the conflicting seats", async () => {
    const t = newTrip();
    await acquire(t, { seats: [2], mask: AC });
    const r = await acquire(t, { seats: [1, 2, 3], mask: BD });
    expect(r).toEqual({ ok: false, conflictSeats: [2] });
  });

  it("is all-or-nothing: a conflict on one seat leaves the other seats untouched", async () => {
    const t = newTrip();
    await acquire(t, { seats: [1], mask: AC });
    const loser = await acquire(t, { seats: [0, 1], mask: AC });
    expect(loser.ok).toBe(false);
    // seat 0 must still be free for someone else: the failed attempt wrote nothing
    expect((await store.heldMasks(t, [0, 1])).get(0)).toBe(0);
    expect((await acquire(t, { seats: [0], mask: AC })).ok).toBe(true);
  });

  it("treats segments already SOLD (committed mask) as a conflict, even with no hold", async () => {
    const t = newTrip();
    const r = await acquire(t, { seats: [0, 1], mask: AC, committed: [0, AB] });
    expect(r).toEqual({ ok: false, conflictSeats: [1] });
    expect((await store.heldMasks(t, [0, 1])).get(0)).toBe(0); // nothing written
  });

  it("is idempotent for the same booking (a retry just refreshes its own hold)", async () => {
    const t = newTrip();
    const bookingId = id();
    expect((await acquire(t, { bookingId, seats: [0, 1], mask: AC })).ok).toBe(true);
    expect((await acquire(t, { bookingId, seats: [0, 1], mask: AC })).ok).toBe(true);
    expect((await store.heldMasks(t, [0, 1])).get(0)).toBe(AC);
  });

  it("ignores expired holds (lazy expiry) and lets the seat be taken", async () => {
    const t = newTrip();
    await acquire(t, { seats: [0], mask: AC, ttlMs: 150 });
    expect((await acquire(t, { seats: [0], mask: AC })).ok).toBe(false);
    await new Promise((r) => setTimeout(r, 250));
    expect((await store.heldMasks(t, [0])).get(0)).toBe(0);
    expect((await acquire(t, { seats: [0], mask: AC })).ok).toBe(true);
  });
});

describe("release", () => {
  it("removes only that booking's hold and leaves other bookings on the seat alone", async () => {
    const t = newTrip();
    const a = id();
    const c = id();
    await acquire(t, { bookingId: a, seats: [0], mask: AC });
    await acquire(t, { bookingId: c, seats: [0], mask: CE });
    await store.release(t, a, [0]);
    expect((await store.heldMasks(t, [0])).get(0)).toBe(CE);
    expect((await acquire(t, { seats: [0], mask: AC })).ok).toBe(true); // A->C is free again
  });

  it("is safe to call for holds that do not exist", async () => {
    await expect(store.release(newTrip(), id(), [0, 1])).resolves.toBeUndefined();
  });
});

describe("extend", () => {
  it("pushes the expiry out but never shortens it", async () => {
    const t = newTrip();
    const bookingId = id();
    const first = await acquire(t, { bookingId, seats: [0, 1], mask: AC, ttlMs: 60_000 });
    const longer = await store.extend(t, bookingId, [0, 1], 120_000);
    const shorter = await store.extend(t, bookingId, [0, 1], 1_000);
    expect(first.ok && longer.ok && shorter.ok).toBe(true);
    if (first.ok && longer.ok && shorter.ok) {
      expect(longer.expiresAtMs).toBeGreaterThan(first.expiresAtMs + 50_000);
      expect(shorter.expiresAtMs).toBe(longer.expiresAtMs); // kept the later one
    }
  });

  it("fails without changing anything if any seat's hold is missing or expired", async () => {
    const t = newTrip();
    const bookingId = id();
    await acquire(t, { bookingId, seats: [0], mask: AC });
    const r = await store.extend(t, bookingId, [0, 1], 60_000); // seat 1 was never held
    expect(r).toEqual({ ok: false, missingSeats: [1] });
    // seat 0 was not extended as a side effect: it still expires at roughly the original time
    const held = await redis.hget(`hold:{${t}}:0`, bookingId);
    expect(Number(held!.split(":")[1]) - Date.now()).toBeLessThan(61_000);
  });

  it("does not extend a hold that already expired", async () => {
    const t = newTrip();
    const bookingId = id();
    await acquire(t, { bookingId, seats: [0], mask: AC, ttlMs: 100 });
    await new Promise((r) => setTimeout(r, 200));
    expect(await store.extend(t, bookingId, [0], 60_000)).toEqual({ ok: false, missingSeats: [0] });
  });
});

describe("heldMasks", () => {
  it("ORs the masks of all unexpired holds on a seat", async () => {
    const t = newTrip();
    await acquire(t, { seats: [0], mask: AB });
    await acquire(t, { seats: [0], mask: CE });
    const m = await store.heldMasks(t, [0, 1]);
    expect(m.get(0)).toBe(AB | CE);
    expect(m.get(1)).toBe(0);
  });
  it("returns an empty map for no seats", async () => {
    expect((await store.heldMasks(newTrip(), [])).size).toBe(0);
  });
});

describe("atomicity under concurrency (the property that matters)", () => {
  it("500 simultaneous bookings for the same seat and overlapping segments produce exactly one winner", async () => {
    const t = newTrip();
    const overlapping = [AC, BD, segMask(0, 4, 4), segMask(1, 2, 4), segMask(0, 3, 4)]; // all contain segment B-C
    const results = await Promise.all(
      Array.from({ length: 500 }, (_, i) => acquire(t, { seats: [0], mask: overlapping[i % overlapping.length]! })),
    );
    expect(results.filter((r) => r.ok)).toHaveLength(1);
  });

  it("500 simultaneous multi-seat bookings never hold the same seat on overlapping segments", async () => {
    const t = newTrip();
    const seatsPool = [0, 1, 2, 3];
    const masks = [AB, AC, BD, CE, segMask(0, 4, 4), segMask(3, 4, 4), segMask(1, 2, 4)];
    const attempts = Array.from({ length: 500 }, (_, i) => ({
      bookingId: id(),
      seats: [seatsPool[i % 4]!, seatsPool[(i + 1 + (i % 3)) % 4]!].filter((s, idx, arr) => arr.indexOf(s) === idx).sort(),
      mask: masks[(i * 7) % masks.length]!,
    }));
    const results = await Promise.all(attempts.map((a) => acquire(t, { bookingId: a.bookingId, seats: a.seats, mask: a.mask })));

    const granted = attempts.filter((_, i) => results[i]!.ok);
    expect(granted.length).toBeGreaterThan(0);
    // Invariant: per seat, the granted bookings' masks are pairwise disjoint.
    for (const seat of seatsPool) {
      const onSeat = granted.filter((g) => g.seats.includes(seat));
      for (let i = 0; i < onSeat.length; i++) for (let j = i + 1; j < onSeat.length; j++) {
        expect(onSeat[i]!.mask & onSeat[j]!.mask, `seat ${seat}`).toBe(0);
      }
    }
    // ...and what Redis reports equals the OR of exactly the granted bookings (no phantom or lost holds).
    const held = await store.heldMasks(t, seatsPool);
    for (const seat of seatsPool) {
      const expected = granted.filter((g) => g.seats.includes(seat)).reduce((m, g) => m | g.mask, 0);
      expect(held.get(seat), `seat ${seat}`).toBe(expected);
    }
  });

  it("non-overlapping segments of one seat can all be granted at once", async () => {
    const t = newTrip();
    const masks = [segMask(0, 1, 4), segMask(1, 2, 4), segMask(2, 3, 4), segMask(3, 4, 4)];
    const results = await Promise.all(masks.map((mask) => acquire(t, { seats: [0], mask })));
    expect(results.every((r) => r.ok)).toBe(true);
    expect((await store.heldMasks(t, [0])).get(0)).toBe(0b1111);
  });
});
