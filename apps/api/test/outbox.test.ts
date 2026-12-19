import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { OutboxModel } from "../src/db/models";
import { OutboxRelay } from "../src/worker/outbox-relay";
import { bearer } from "./helpers";
import { buildWorld, type World } from "./booking-world";
import { makeWorkers } from "./worker-world";
import { waitFor } from "./util";

let w: World;
beforeAll(async () => {
  w = await buildWorld({ HOLD_TTL_SECONDS: "1" });
});
afterAll(async () => {
  await w.close();
});

const A = 0, E = 4;

/** N bookings held then cancelled -> 2N outbox rows (booking.cancelled + inventory.freed). */
async function produceEvents(n: number): Promise<void> {
  for (let i = 0; i < n; i++) {
    const trip = await w.makeTrip();
    const u = await w.passenger();
    const b = await w.mustHold(u, trip.id, A, E, [0]);
    await w.ctx.api().post(`/api/v1/bookings/${b.id}/cancel`).set(bearer(u));
  }
}

describe("transactional outbox", () => {
  it("writes the event in the same transaction as the state change (and none when the change loses a race)", async () => {
    await OutboxModel.deleteMany({});
    const trip = await w.makeTrip();
    const u = await w.passenger();
    const b = await w.mustHold(u, trip.id, A, E, [0]);
    expect(await OutboxModel.countDocuments()).toBe(0); // creating a hold emits nothing
    await Promise.all([1, 2, 3].map(() => w.ctx.api().post(`/api/v1/bookings/${b.id}/cancel`).set(bearer(u))));
    const rows = await OutboxModel.find({ aggregateId: { $in: [b.id, trip.id] } }).lean();
    expect(rows.map((r) => r.type).sort()).toEqual(["booking.cancelled", "inventory.freed"]); // three racing cancels, one event pair
  });
});

describe("outbox relay: crash and restart", () => {
  it("a crash after enqueue but before marking PUBLISHED re-publishes without duplicating jobs", async () => {
    await OutboxModel.deleteMany({});
    await w.ctx.services.queue.obliterate();
    await produceEvents(3);
    const rows = await OutboxModel.find({ status: "PENDING" }).sort({ createdAt: 1 }).lean();
    expect(rows).toHaveLength(6);

    // The first relay "dies" right after enqueueing three rows, before it could mark them.
    for (const r of rows.slice(0, 3)) {
      await w.ctx.services.queue.enqueue(r.type, { outboxId: String(r._id), aggregateId: r.aggregateId }, { dedupe: { key: `outbox:${r._id}`, ttlMs: 60_000 } });
    }
    expect(await OutboxModel.countDocuments({ status: "PENDING" })).toBe(6);

    const restarted = new OutboxRelay(w.ctx.log, w.ctx.services.queue, 20);
    expect(await restarted.runOnce()).toBe(6);
    expect(await OutboxModel.countDocuments({ status: "PENDING" })).toBe(0);
    expect((await w.ctx.services.queue.stats()).waiting).toBe(6); // 6 events, 6 jobs: the 3 re-publishes were deduped
    expect(await restarted.runOnce()).toBe(0);
  });

  it("keeps rows PENDING while the queue is unavailable, records the error, and delivers everything once it is back", async () => {
    await OutboxModel.deleteMany({});
    await w.ctx.services.queue.obliterate();
    await produceEvents(2);
    let down = true;
    const flaky = {
      enqueue: (...args: Parameters<typeof w.ctx.services.queue.enqueue>) => {
        if (down) return Promise.reject(new Error("redis unavailable"));
        return w.ctx.services.queue.enqueue(...args);
      },
    } as unknown as typeof w.ctx.services.queue;
    const relay = new OutboxRelay(w.ctx.log, flaky, 20);
    expect(await relay.runOnce()).toBe(0);
    const stuck = await OutboxModel.find({ status: "PENDING" }).lean();
    expect(stuck).toHaveLength(4);
    expect(stuck.every((r) => r.attempts === 1 && /unavailable/.test(r.lastError ?? ""))).toBe(true);
    down = false;
    expect(await relay.runOnce()).toBe(4);
    expect((await w.ctx.services.queue.stats()).waiting).toBe(4);
  });

  it("several relays running at once publish each event exactly once", async () => {
    await OutboxModel.deleteMany({});
    await w.ctx.services.queue.obliterate();
    await produceEvents(5);
    const relays = Array.from({ length: 6 }, () => new OutboxRelay(w.ctx.log, w.ctx.services.queue, 20));
    await Promise.all(relays.map((r) => r.runOnce()));
    await Promise.all(relays.map((r) => r.runOnce()));
    expect((await w.ctx.services.queue.stats()).waiting).toBe(10);
    expect(await OutboxModel.countDocuments({ status: "PENDING" })).toBe(0);
  });
});

describe("expiry jobs", () => {
  it("a hold that is never paid expires through its own delayed job, with no sweeper running", async () => {
    await w.ctx.services.queue.obliterate();
    const workers = makeWorkers(w.ctx);
    workers.start();
    try {
      const trip = await w.makeTrip();
      const u = await w.passenger();
      const b = await w.mustHold(u, trip.id, A, E, [0, 1]); // HOLD_TTL_SECONDS=1
      expect((await w.booking(b.id)).state).toBe("HELD");
      await waitFor(async () => (await w.booking(b.id)).state === "EXPIRED", 10_000, "hold.expire job");
      await workers.settle();
      expect(await w.ctx.holds.heldMasks(trip.id, [0, 1]).then((m) => [...m.values()].every((x) => x === 0))).toBe(true);
    } finally {
      await workers.stop();
    }
  });
});
