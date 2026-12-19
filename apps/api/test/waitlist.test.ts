import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { Types } from "mongoose";
import { BookingModel, NotificationModel, WaitlistEntryModel } from "../src/db/models";
import { bearer } from "./helpers";
import { assertInventoryConsistent, buildWorld, type World } from "./booking-world";
import { makeWorkers } from "./worker-world";
import { waitFor } from "./util";

let w: World;
let workers: ReturnType<typeof makeWorkers>;
beforeAll(async () => {
  w = await buildWorld({ OFFER_TTL_SECONDS: "2", HOLD_TTL_SECONDS: "300" });
  workers = makeWorkers(w.ctx);
  workers.start();
});
afterAll(async () => {
  await workers.stop();
  await w.close();
});

const A = 0, C = 2, E = 4;

const join = (user: Awaited<ReturnType<World["passenger"]>>, tripId: string, seatCount = 1, from = A, to = E) =>
  w.ctx.api().post("/api/v1/waitlist").set(bearer(user)).send({ tripId, from: w.S[from], to: w.S[to], seatCount });
const cancel = (user: Awaited<ReturnType<World["passenger"]>>, bookingId: string) =>
  w.ctx.api().post(`/api/v1/bookings/${bookingId}/cancel`).set(bearer(user));
const entry = (id: string) => WaitlistEntryModel.findById(id).lean();
const notes = (userId: string, type: string) => NotificationModel.countDocuments({ userId: new Types.ObjectId(userId), type });

describe("waitlist: join rules", () => {
  it("refuses to wait when seats are free, validates input, and enforces one entry per journey", async () => {
    const trip = await w.makeTrip();
    const u = await w.passenger();
    const free = await join(u, trip.id);
    expect(free.status).toBe(409);
    expect(free.body.error.code).toBe("WAITLIST_NOT_NEEDED");

    const holder = await w.passenger();
    await w.mustHold(holder, trip.id, A, E, [0, 1, 2, 3]);
    expect((await join(u, trip.id, 7)).status).toBe(400);
    const ok = await join(u, trip.id);
    expect(ok.status).toBe(201);
    expect(ok.body.entry.state).toBe("WAITING");
    const dup = await join(u, trip.id);
    expect(dup.status).toBe(409);
    expect(dup.body.error.code).toBe("ALREADY_ON_WAITLIST");
    const list = await w.ctx.api().get("/api/v1/waitlist").set(bearer(u));
    expect(list.body.items[0]).toMatchObject({ state: "WAITING", position: 1 });
  });

  it("limits how many journeys one passenger can wait for", async () => {
    const u = await w.passenger();
    const holder = await w.passenger();
    for (let i = 0; i < 5; i++) {
      const t = await w.makeTrip();
      await w.mustHold(holder, t.id, A, E, [0, 1, 2, 3]);
      expect((await join(u, t.id)).status).toBe(201);
    }
    const t = await w.makeTrip();
    await w.mustHold(holder, t.id, A, E, [0, 1, 2, 3]);
    const res = await join(u, t.id);
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe("WAITLIST_LIMIT");
  });
});

describe("waitlist: promotion", () => {
  it("a cancellation offers the seats to the head of the line; paying converts the entry and confirms the booking", async () => {
    const trip = await w.makeTrip();
    const holder = await w.passenger();
    const hb = await w.mustHold(holder, trip.id, A, E, [0, 1, 2, 3]);
    const first = await w.passenger("first");
    const second = await w.passenger("second");
    const e1 = (await join(first, trip.id, 2)).body.entry;
    const e2 = (await join(second, trip.id, 2)).body.entry;

    expect((await cancel(holder, hb.id)).status).toBe(200);
    await workers.settle();

    const o1 = await entry(e1.id);
    expect(o1!.state).toBe("OFFERED");
    expect((await entry(e2.id))!.state).toBe("OFFERED"); // 4 seats freed, 2 each: both fit
    const offered = await BookingModel.findById(o1!.offeredBookingId).lean();
    expect(offered).toMatchObject({ state: "HELD", seatIndexes: expect.any(Array) });
    expect(offered!.seatIndexes).toHaveLength(2);
    expect(await notes(first.id, "waitlist.offered")).toBe(1);

    const { orderId, amount } = await w.pay(first, String(offered!._id));
    expect((await w.capture(orderId, amount)).status).toBe(200);
    await workers.settle();
    expect((await entry(e1.id))!.state).toBe("CONVERTED");
    expect((await w.booking(String(offered!._id))).state).toBe("CONFIRMED");
    expect(await notes(first.id, "booking.confirmed")).toBe(1);
    await assertInventoryConsistent(trip.id);
  });

  it("serves the line in order and keeps the rest waiting when seats run out", async () => {
    const trip = await w.makeTrip();
    const holder = await w.passenger();
    const hb = await w.mustHold(holder, trip.id, A, E, [0, 1, 2, 3]);
    const people = [];
    const entries = [];
    for (let i = 0; i < 6; i++) {
      const p = await w.passenger(`q${i}`);
      people.push(p);
      entries.push((await join(p, trip.id, 1)).body.entry.id as string);
    }
    await cancel(holder, hb.id);
    await workers.settle();
    const states = await Promise.all(entries.map(async (id) => (await entry(id))!.state));
    expect(states).toEqual(["OFFERED", "OFFERED", "OFFERED", "OFFERED", "WAITING", "WAITING"]);
  });

  it("a party that does not fit does not block smaller parties behind it", async () => {
    const trip = await w.makeTrip();
    const holder = await w.passenger();
    const hb = await w.mustHold(holder, trip.id, A, E, [0, 1]);
    const other = await w.passenger();
    await w.mustHold(other, trip.id, A, E, [2, 3]);
    const big = await w.passenger("big");
    const small = await w.passenger("small");
    const eBig = (await join(big, trip.id, 3)).body.entry.id;
    const eSmall = (await join(small, trip.id, 1)).body.entry.id;
    await cancel(holder, hb.id); // frees 2 seats: the party of 3 cannot be served, the single can
    await workers.settle();
    expect((await entry(eBig))!.state).toBe("WAITING");
    expect((await entry(eSmall))!.state).toBe("OFFERED");
  });

  it("many cancellations at once never double-promote: each seat is offered to exactly one person", async () => {
    const trip = await w.makeTrip();
    const holders: Awaited<ReturnType<World["passenger"]>>[] = [];
    const heldBookings: Awaited<ReturnType<World["mustHold"]>>[] = [];
    for (let seat = 0; seat < 4; seat++) {
      const h = await w.passenger(`h${seat}`);
      holders.push(h);
      heldBookings.push(await w.mustHold(h, trip.id, A, E, [seat]));
    }
    const entries: string[] = [];
    for (let i = 0; i < 7; i++) entries.push((await join(await w.passenger(`c${i}`), trip.id, 1)).body.entry.id);

    const results = await Promise.all(heldBookings.map((b, i) => cancel(holders[i]!, b.id)));
    expect(results.every((r) => r.status === 200)).toBe(true);
    // Hammer the promoter from many sides on top of the event-driven path.
    await Promise.all(Array.from({ length: 12 }, () => w.ctx.services.waitlist.promote(new Types.ObjectId(trip.id))));
    await workers.settle();

    const rows = await WaitlistEntryModel.find({ _id: { $in: entries } }).sort({ seq: 1 }).lean();
    expect(rows.filter((r) => r.state === "OFFERED")).toHaveLength(4);
    expect(rows.filter((r) => r.state === "WAITING")).toHaveLength(3);
    expect(rows.slice(0, 4).every((r) => r.state === "OFFERED")).toBe(true); // strictly the first four in line

    const offerBookings = await BookingModel.find({ tripId: new Types.ObjectId(trip.id), idempotencyKey: /^waitlist:/, state: "HELD" }).lean();
    expect(offerBookings).toHaveLength(4);
    const seats = offerBookings.flatMap((b) => b.seatIndexes).sort();
    expect(seats).toEqual([0, 1, 2, 3]); // no seat offered twice
    const held = await w.ctx.holds.heldMasks(trip.id, [0, 1, 2, 3]);
    expect([...held.values()].every((m) => m === 0b1111)).toBe(true); // Redis agrees: one hold per seat
    await assertInventoryConsistent(trip.id);
  });

  it("an unpaid offer expires, the entry is marked EXPIRED, and the next person is offered the seats", async () => {
    const trip = await w.makeTrip();
    const holder = await w.passenger();
    const hb = await w.mustHold(holder, trip.id, A, E, [0, 1, 2, 3]);
    const p1 = await w.passenger("slow");
    const p2 = await w.passenger("next");
    const e1 = (await join(p1, trip.id, 4)).body.entry.id;
    const e2 = (await join(p2, trip.id, 4)).body.entry.id;
    await cancel(holder, hb.id);
    await waitFor(async () => (await entry(e1))!.state === "OFFERED", 10_000, "first offer");
    expect((await entry(e2))!.state).toBe("WAITING");
    // OFFER_TTL_SECONDS=2: the delayed hold.expire job fires on its own, with no sweeper running.
    await waitFor(async () => (await entry(e1))!.state === "EXPIRED", 15_000, "offer expiry");
    await waitFor(async () => (await entry(e2))!.state === "OFFERED", 10_000, "second offer");
    expect(await notes(p1.id, "waitlist.offer_expired")).toBe(1);
    expect(await notes(p2.id, "waitlist.offered")).toBe(1);
    await assertInventoryConsistent(trip.id);
  });

  it("leaving while an offer is open releases the seats to the next person", async () => {
    const trip = await w.makeTrip();
    const holder = await w.passenger();
    const hb = await w.mustHold(holder, trip.id, A, E, [0, 1, 2, 3]);
    const p1 = await w.passenger();
    const p2 = await w.passenger();
    const e1 = (await join(p1, trip.id, 4)).body.entry.id;
    const e2 = (await join(p2, trip.id, 4)).body.entry.id;
    await cancel(holder, hb.id);
    await waitFor(async () => (await entry(e1))!.state === "OFFERED", 10_000, "first offer");
    const res = await w.ctx.api().delete(`/api/v1/waitlist/${e1}`).set(bearer(p1));
    expect(res.status).toBe(200);
    expect(res.body.entry.state).toBe("CANCELLED");
    await waitFor(async () => (await entry(e2))!.state === "OFFERED", 10_000, "second offer");
    // Leaving is idempotent; other people cannot touch the entry.
    expect((await w.ctx.api().delete(`/api/v1/waitlist/${e1}`).set(bearer(p1))).status).toBe(200);
    expect((await w.ctx.api().delete(`/api/v1/waitlist/${e2}`).set(bearer(p1))).status).toBe(404);
  });
});

describe("trip cancellation fan-out", () => {
  it("cancels every booking, refunds paid ones in full, and closes the waitlist", async () => {
    const trip = await w.makeTrip({ hoursAhead: 1 }); // 1h out: a passenger cancel would refund 0%; the operator's cancel must refund 100%
    const payer = await w.passenger("payer");
    const hb = await w.mustHold(payer, trip.id, A, C, [0, 1]);
    const { orderId, amount } = await w.pay(payer, hb.id);
    await w.capture(orderId, amount);
    const holder = await w.passenger("holder");
    const held = await w.mustHold(holder, trip.id, A, E, [2, 3]);
    const waiter = await w.passenger("waiter");
    const ew = (await join(waiter, trip.id, 4, A, E)).body.entry.id;

    const res = await w.ctx.api().post(`/api/v1/trips/${trip.id}/cancel`).set(bearer(w.op));
    expect(res.status).toBe(200);
    await workers.settle();
    await waitFor(async () => (await w.booking(hb.id)).state === "REFUNDED", 10_000, "refund");

    expect((await w.booking(held.id)).state).toBe("CANCELLED");
    expect((await entry(ew))!.state).toBe("CANCELLED");
    expect(w.ctx.gateway.totalRefunded()).toBeGreaterThanOrEqual(amount);
    const b = await w.booking(hb.id);
    expect(b.refundAmount).toBe(amount);
    expect(await notes(payer.id, "booking.cancelled")).toBe(1);
    expect(await notes(payer.id, "booking.refunded")).toBe(1);
    expect(await notes(waiter.id, "waitlist.trip_cancelled")).toBe(1);
    expect(await w.ctx.holds.heldMasks(trip.id, [0, 1, 2, 3]).then((m) => [...m.values()].every((x) => x === 0))).toBe(true);
    await assertInventoryConsistent(trip.id);
  });
});

describe("notifications", () => {
  it("are idempotent per key, listed newest-first, and markable as read", async () => {
    const u = await w.passenger();
    const svc = w.ctx.services.notifications;
    const uid = new Types.ObjectId(u.id);
    const n = { key: `t:${u.id}`, type: "test", title: "Hello", body: "world" };
    await Promise.all(Array.from({ length: 10 }, () => svc.notify(uid, n)));
    expect(await NotificationModel.countDocuments({ userId: uid })).toBe(1);
    const row = await NotificationModel.findOne({ userId: uid }).lean();
    expect(row!.emailedAt).toBeTruthy(); // stub "sent" exactly once

    const list = await w.ctx.api().get("/api/v1/notifications").set(bearer(u));
    expect(list.status).toBe(200);
    expect(list.body.items).toHaveLength(1);
    const read = await w.ctx.api().post(`/api/v1/notifications/${list.body.items[0].id}/read`).set(bearer(u));
    expect(read.status).toBe(204);
    const other = await w.passenger();
    expect((await w.ctx.api().post(`/api/v1/notifications/${list.body.items[0].id}/read`).set(bearer(other))).status).toBe(404);
  });

  it("replaying an event job (at-least-once delivery) does not duplicate notifications or state changes", async () => {
    const trip = await w.makeTrip();
    const u = await w.passenger();
    const hb = await w.mustHold(u, trip.id, A, C, [0]);
    const { orderId, amount } = await w.pay(u, hb.id);
    await w.capture(orderId, amount);
    await workers.settle();
    const before = await notes(u.id, "booking.confirmed");
    expect(before).toBe(1);
    const job = { id: "x", attempt: 1, type: "booking.confirmed", payload: { bookingId: hb.id, userId: u.id, amount } };
    for (let i = 0; i < 3; i++) await workers.handlers.handle(job);
    expect(await notes(u.id, "booking.confirmed")).toBe(1);
    expect((await w.booking(hb.id)).state).toBe("CONFIRMED");
  });
});

afterEach(async () => {
  await workers.settle().catch(() => undefined);
});
