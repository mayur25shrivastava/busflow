import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { WaitingRoom} from "../src/modules/waitingroom/waitingroom.service";
import { type RoomConfig } from "../src/modules/waitingroom/waitingroom.service";
import { bearer } from "./helpers";
import { buildWorld, type World } from "./booking-world";
import { makeWorkers } from "./worker-world";
import { sleep, waitFor } from "./util";

let w: World;
let room: WaitingRoom;
let workers: ReturnType<typeof makeWorkers>;
beforeAll(async () => {
  w = await buildWorld({ WAITING_ROOM_ADMISSION_SECONDS: "2", WAITING_ROOM_STALE_SECONDS: "1" });
  room = w.ctx.services.waitingRoom;
  workers = makeWorkers(w.ctx);
  workers.start();
});
afterAll(async () => {
  await workers.stop();
  await w.close();
});

const tid = () => randomBytes(12).toString("hex");
const cfg = (maxActive: number): RoomConfig => ({ enabled: true, maxActive });
const users = (n: number) => Array.from({ length: n }, () => randomBytes(12).toString("hex"));
const position = (s: Awaited<ReturnType<WaitingRoom["join"]>>) => (s.state === "WAITING" ? s.position : -1);

describe("waiting room: ordering and capacity", () => {
  it("admits the first `maxActive` immediately and queues the rest in arrival order", async () => {
    const t = tid();
    const us = users(8);
    const out = [];
    for (const u of us) out.push(await room.join(t, u, cfg(3)));
    expect(out.slice(0, 3).every((s) => s.state === "ADMITTED")).toBe(true);
    expect(out.slice(3).map(position)).toEqual([1, 2, 3, 4, 5]);
    expect(out[3]).toMatchObject({ queueLength: 1 });
    // joining again changes nothing (idempotent) and does not lose your place
    expect(position(await room.join(t, us[5]!, cfg(3)))).toBe(3);
  });

  it("when a slot frees, the person at the HEAD of the line is admitted, regardless of who polls first", async () => {
    const t = tid();
    const us = users(6);
    for (const u of us) await room.join(t, u, cfg(2));
    await room.leave(t, us[0]!, cfg(2)); // one slot frees: us[2] is first in line
    // The person at the back polls first; that must not let them jump the queue.
    expect((await room.status(t, us[5]!, cfg(2))).state).toBe("WAITING");
    expect((await room.status(t, us[2]!, cfg(2))).state).toBe("ADMITTED");
    expect((await room.status(t, us[3]!, cfg(2)))).toMatchObject({ state: "WAITING", position: 1 });
    expect((await room.status(t, us[5]!, cfg(2)))).toMatchObject({ state: "WAITING", position: 3 });
  });

  it("admission order equals arrival order over a long run of leave/admit cycles", async () => {
    const t = tid();
    const us = users(30);
    for (const u of us) await room.join(t, u, cfg(5));
    const admittedOrder: string[] = us.slice(0, 5);
    let admitted = new Set(admittedOrder);
    // Repeatedly free the oldest admitted person and see who gets in.
    for (let round = 0; round < 25; round++) {
      await room.leave(t, admittedOrder[round]!, cfg(5));
      for (const u of us) {
        if (admitted.has(u)) continue;
        if ((await room.status(t, u, cfg(5))).state === "ADMITTED") {
          admittedOrder.push(u);
          admitted = new Set(admittedOrder);
        }
      }
    }
    expect(admittedOrder).toEqual(us); // strict FIFO
  });

  it("is atomic under a stampede: 200 simultaneous joins admit exactly maxActive and assign unique queue positions", async () => {
    const t = tid();
    const us = users(200);
    const out = await Promise.all(us.map((u) => room.join(t, u, cfg(20))));
    expect(out.filter((s) => s.state === "ADMITTED")).toHaveLength(20);
    const positions = out.map(position).filter((p) => p > 0).sort((a, b) => a - b);
    expect(positions).toEqual(Array.from({ length: 180 }, (_, i) => i + 1));
    // The Redis view agrees: 20 active, 180 queued.
    expect(await w.ctx.redis.zcard(`wr:{${t}}:active`)).toBe(20);
    expect(await w.ctx.redis.zcard(`wr:{${t}}:queue`)).toBe(180);
  });

  it("never lets more than maxActive people be admitted at once, however many poll concurrently", async () => {
    const t = tid();
    const us = users(60);
    for (const u of us) await room.join(t, u, cfg(10));
    await Promise.all([...us, ...us].map((u) => room.status(t, u, cfg(10))));
    expect(await w.ctx.redis.zcard(`wr:{${t}}:active`)).toBeLessThanOrEqual(10);
  });
});

describe("waiting room: abandonment and expiry", () => {
  it("drops queued people who stop polling so they do not block the line", async () => {
    const t = tid();
    const [a, b, c, d] = users(4) as [string, string, string, string];
    await room.join(t, a, cfg(1)); // admitted
    await room.join(t, b, cfg(1)); // position 1
    await room.join(t, c, cfg(1)); // position 2
    await room.join(t, d, cfg(1)); // position 3
    // b closes the tab (stops polling); c and d keep polling; STALE=1s
    for (let i = 0; i < 6; i++) {
      await sleep(250);
      await room.status(t, c, cfg(1));
      await room.status(t, d, cfg(1));
      await room.status(t, a, cfg(1));
    }
    expect(await room.status(t, c, cfg(1))).toMatchObject({ state: "WAITING", position: 1 }); // b was dropped
    expect((await room.status(t, b, cfg(1))).state).toBe("NOT_IN_ROOM");
  });

  it("admissions expire, freeing the slot for the next person", async () => {
    const t = tid();
    const [a, b] = users(2) as [string, string];
    expect((await room.join(t, a, cfg(1))).state).toBe("ADMITTED");
    expect((await room.join(t, b, cfg(1))).state).toBe("WAITING");
    for (let i = 0; i < 9; i++) { // ADMISSION=2s; b keeps polling so the 1 s staleness rule does not drop them
      await sleep(250);
      if ((await room.status(t, b, cfg(1))).state === "ADMITTED") break;
    }
    expect((await room.status(t, b, cfg(1))).state).toBe("ADMITTED");
    expect((await room.status(t, a, cfg(1))).state).toBe("NOT_IN_ROOM");
  });

  it("a trip without a waiting room answers NOT_REQUIRED and touches nothing", async () => {
    const t = tid();
    expect(await room.join(t, "u", { enabled: false, maxActive: 5 })).toEqual({ state: "NOT_REQUIRED" });
    expect(await w.ctx.redis.exists(`wr:{${t}}:queue`)).toBe(0);
  });
});

describe("waiting room over HTTP: it really gates holds", () => {
  const on = (tripId: string, maxActive = 1) => w.ctx.api().put(`/api/v1/trips/${tripId}/waiting-room`).set(bearer(w.op)).send({ enabled: true, maxActive });

  it("only the owning operator can switch it on", async () => {
    const trip = await w.makeTrip();
    const pax = await w.passenger();
    expect((await w.ctx.api().put(`/api/v1/trips/${trip.id}/waiting-room`).set(bearer(pax)).send({ enabled: true })).status).toBe(403);
    const other = await w.ctx.loginAs("operator", "other-op");
    expect((await w.ctx.api().put(`/api/v1/trips/${trip.id}/waiting-room`).set(bearer(other)).send({ enabled: true })).status).toBe(404);
    const res = await on(trip.id, 25);
    expect(res.status).toBe(200);
    expect(res.body.trip.waitingRoom).toEqual({ enabled: true, maxActive: 25 });
    expect((await w.ctx.api().put(`/api/v1/trips/${trip.id}/waiting-room`).set(bearer(w.op)).send({ enabled: "yes" })).status).toBe(400);
  });

  it("blocks holds until admitted; the waiting get 403 WAITING_ROOM_REQUIRED, the admitted can hold, and the seat map says so", async () => {
    const trip = await w.makeTrip();
    await on(trip.id, 1);
    const [first, second] = [await w.passenger("first"), await w.passenger("second")];
    const noRoom = await w.hold(first, trip.id, 0, 4, [0]);
    expect(noRoom.status).toBe(403);
    expect(noRoom.body.error.code).toBe("WAITING_ROOM_REQUIRED");

    const map = await w.ctx.api().get(`/api/v1/search/trips/${trip.id}/seat-map?from=${w.S[0]}&to=${w.S[4]}`);
    expect(map.body.seatMap.waitingRoom).toBe(true);

    const j1 = await w.ctx.api().post(`/api/v1/waiting-room/${trip.id}`).set(bearer(first));
    const j2 = await w.ctx.api().post(`/api/v1/waiting-room/${trip.id}`).set(bearer(second));
    expect(j1.body.state).toBe("ADMITTED");
    expect(j2.body).toMatchObject({ state: "WAITING", position: 1, queueLength: 1 });

    expect((await w.hold(second, trip.id, 0, 4, [1])).body.error.code).toBe("WAITING_ROOM_REQUIRED"); // still queued
    const ok = await w.hold(first, trip.id, 0, 4, [0], "key-first");
    expect(ok.status).toBe(201);

    // The first user leaves; the second is admitted on their next poll and can now hold.
    expect((await w.ctx.api().delete(`/api/v1/waiting-room/${trip.id}`).set(bearer(first))).status).toBe(204);
    const poll = await w.ctx.api().get(`/api/v1/waiting-room/${trip.id}`).set(bearer(second));
    expect(poll.body.state).toBe("ADMITTED");
    expect((await w.hold(second, trip.id, 0, 4, [1])).status).toBe(201);

    // Replaying an existing hold never needs a new admission (the first user already left the room).
    const replay = await w.hold(first, trip.id, 0, 4, [0], "key-first");
    expect(replay.status).toBe(200);
    expect(replay.headers["idempotent-replayed"]).toBe("true");
  });

  it("a confirmed payment frees the slot for the next person without waiting for the admission to expire", async () => {
    const trip = await w.makeTrip();
    await on(trip.id, 1);
    const [a, b] = [await w.passenger("a"), await w.passenger("b")];
    await w.ctx.api().post(`/api/v1/waiting-room/${trip.id}`).set(bearer(a));
    await w.ctx.api().post(`/api/v1/waiting-room/${trip.id}`).set(bearer(b));
    const booking = await w.mustHold(a, trip.id, 0, 4, [0]);
    const { orderId, amount } = await w.pay(a, booking.id);
    await w.capture(orderId, amount);
    await waitFor(async () => (await w.ctx.api().get(`/api/v1/waiting-room/${trip.id}`).set(bearer(b))).body.state === "ADMITTED", 1500, "next admitted after payment");
  });

  it("does not gate trips that have no waiting room, and waitlist offers bypass it", async () => {
    const trip = await w.makeTrip();
    const u = await w.passenger();
    expect((await w.hold(u, trip.id, 0, 4, [0])).status).toBe(201);
    expect((await w.ctx.api().post(`/api/v1/waiting-room/${trip.id}`).set(bearer(u))).body).toEqual({ state: "NOT_REQUIRED" });

    // Fill the trip, switch the room on, and let a waitlisted person be offered seats: no admission is needed.
    const rest = await w.passenger();
    await w.mustHold(rest, trip.id, 0, 4, [1, 2, 3]);
    await on(trip.id, 1);
    const waiter = await w.passenger("waiter");
    const joined = await w.ctx.api().post("/api/v1/waitlist").set(bearer(waiter)).send({ tripId: trip.id, from: w.S[0], to: w.S[4], seatCount: 1 });
    expect(joined.status).toBe(201);
    const held = await w.ctx.api().get("/api/v1/bookings").set(bearer(u));
    await w.ctx.api().post(`/api/v1/bookings/${held.body.items[0].id}/cancel`).set(bearer(u));
    await waitFor(async () => (await w.ctx.api().get("/api/v1/waitlist").set(bearer(waiter))).body.items[0].state === "OFFERED", 8000, "offer despite waiting room");
  });
});
