import { afterAll, beforeAll, describe, expect, it } from "vitest";
import request from "supertest";
import type { Redis } from "ioredis";
import { Types } from "mongoose";
import { createLogger } from "@busflow/observability";
import { segMask } from "@busflow/inventory";
import { createApp } from "../src/app";
import { SeatInventoryModel, TripModel } from "../src/db/models";
import { serviceDateOf } from "../src/utils/dates";
import { bearer, makeBus, makeRoute, makeStops, setup, type Account, type TestContext } from "./helpers";

/**
 * Fixture: 5 stops A..E (indexes 0..4), 60 minutes apart, so 4 segments and 240 minutes end to
 * end. Prices per segment: A-B 100, B-C 250, C-D 150, D-E 1200 (paise). Buses have 4 seats.
 * Bookings do not exist until Phase 3, so tests mark seats sold by writing masks directly,
 * exactly the shape a confirmed booking will produce.
 */
let ctx: TestContext;
let admin: Account, op: Account;
let S: string[]; // stop ids A..E
let routeId: string;
let busCounter = 0;
let slot = 0;

const PRICES = [100, 250, 150, 1200];

/** A trip leaving stop A `daysAhead` days from now at a distinct hour, so buses never clash. */
async function makeTrip(opts: { departureAt?: string; daysAhead?: number } = {}) {
  const bus = await makeBus(ctx, op, `SRCH-BUS-${++busCounter}`, 2, 2);
  const departureAt = opts.departureAt ?? new Date(Date.now() + (opts.daysAhead ?? 5) * 86_400_000 + ++slot * 3600_000).toISOString();
  const res = await ctx
    .api()
    .post("/api/v1/trips")
    .set(bearer(op))
    .send({ routeId, busId: bus.id, departureAt, segmentPrices: PRICES });
  if (res.status !== 201) throw new Error(`makeTrip failed: ${JSON.stringify(res.body)}`);
  return { id: res.body.trip.id as string, departureAt: res.body.trip.departureAt as string, serviceDate: res.body.trip.serviceDate as string };
}

/** Mark seats sold: `sold[seatIndex]` is the list of [fromIdx, toIdx) bookings on that seat. */
async function sell(tripId: string, sold: Record<number, [number, number][]>) {
  for (const [seat, bookings] of Object.entries(sold)) {
    const mask = bookings.reduce((m, [f, t]) => m | segMask(f, t, 4), 0);
    await SeatInventoryModel.updateOne({ tripId: new Types.ObjectId(tripId), seatIndex: Number(seat) }, { $set: { mask }, $inc: { version: 1 } });
  }
}

/** Boarding date (IST) of a trip at stop index `idx`. */
const boardingDate = (departureAt: string, idx: number) => serviceDateOf(new Date(new Date(departureAt).getTime() + idx * 60 * 60_000));

const search = (from: number, to: number, date: string, extra = "") =>
  ctx.api().get(`/api/v1/search/trips?from=${S[from]}&to=${S[to]}&date=${date}${extra}`);

beforeAll(async () => {
  ctx = await setup();
  admin = await ctx.loginAs("admin");
  op = await ctx.loginAs("operator");
  S = await makeStops(ctx, admin, ["A", "B", "C", "D", "E"], "Searchville");
  // 60 minutes and 10 km between consecutive stops (the shared helper defaults to 30 minutes).
  routeId = (
    await makeRoute(ctx, op, S, { stops: S.map((stopId, i) => ({ stopId, distanceKm: i * 10, minutesFromStart: i * 60 })) })
  ).id;
});
afterAll(async () => {
  await ctx.close();
});

describe("which trips match", () => {
  it("finds a trip for stops in route order, with fare, times and seat counts", async () => {
    const trip = await makeTrip();
    const res = await search(1, 3, boardingDate(trip.departureAt, 1)); // B -> D
    expect(res.status).toBe(200);
    const hit = res.body.items.find((i: { tripId: string }) => i.tripId === trip.id);
    expect(hit).toMatchObject({
      routeId,
      price: 250 + 150, // segments B-C and C-D
      seatsAvailable: 4,
      totalSeats: 4,
      durationMinutes: 120,
      operator: { companyName: "Test Travels" },
      from: { name: "B", index: 1 },
      to: { name: "D", index: 3 },
    });
    // times are relative to the boarding stop, not to where the bus started
    expect(new Date(hit.boardingAt).getTime() - new Date(trip.departureAt).getTime()).toBe(60 * 60_000);
    expect(new Date(hit.arrivalAt).getTime() - new Date(trip.departureAt).getTime()).toBe(180 * 60_000);
  });

  it("is direction-sensitive: D -> B finds nothing on a route that runs B -> D", async () => {
    const trip = await makeTrip();
    const res = await search(3, 1, boardingDate(trip.departureAt, 3));
    expect(res.status).toBe(200);
    expect(res.body.items).toEqual([]);
  });

  it("finds nothing for a stop that is not on any route", async () => {
    const [orphan] = await makeStops(ctx, admin, ["Nowhere"], "Searchville");
    const trip = await makeTrip();
    const res = await ctx.api().get(`/api/v1/search/trips?from=${S[0]}&to=${orphan}&date=${trip.serviceDate}`);
    expect(res.body.items).toEqual([]);
  });

  it("only returns trips for the requested boarding date", async () => {
    const trip = await makeTrip({ daysAhead: 9 });
    const day = boardingDate(trip.departureAt, 0);
    const other = serviceDateOf(new Date(new Date(trip.departureAt).getTime() + 2 * 86_400_000));
    const same = await search(0, 4, day);
    const different = await search(0, 4, other);
    expect(same.body.items.map((i: { tripId: string }) => i.tripId)).toContain(trip.id);
    expect(different.body.items.map((i: { tripId: string }) => i.tripId)).not.toContain(trip.id);
  });

  it("uses the BOARDING date: a trip leaving at 22:00 IST is boarded at stop D on the next day", async () => {
    // Stop D (index 3) is 180 minutes after A: 22:00 IST + 3 h = 01:00 IST the next day.
    const trip = await makeTrip({ departureAt: "2031-03-10T22:00:00+05:30" });
    expect(trip.serviceDate).toBe("2031-03-10");

    const fromA = (date: string) => search(0, 4, date);
    const fromD = (date: string) => search(3, 4, date);
    const ids = (r: { body: { items: { tripId: string }[] } }) => r.body.items.map((i) => i.tripId);

    expect(ids(await fromA("2031-03-10"))).toContain(trip.id);
    expect(ids(await fromA("2031-03-11"))).not.toContain(trip.id);
    expect(ids(await fromD("2031-03-11"))).toContain(trip.id); // boarded after midnight
    expect(ids(await fromD("2031-03-10"))).not.toContain(trip.id);
  });

  it("lists matching trips in boarding-time order", async () => {
    const early = await makeTrip({ departureAt: "2031-04-01T06:00:00+05:30" });
    const late = await makeTrip({ departureAt: "2031-04-01T21:00:00+05:30" });
    const middle = await makeTrip({ departureAt: "2031-04-01T13:00:00+05:30" });
    const res = await search(0, 2, "2031-04-01");
    expect(res.body.items.map((i: { tripId: string }) => i.tripId)).toEqual([early.id, middle.id, late.id]);
    expect(res.body.total).toBe(3);
  });

  it("excludes DRAFT, CANCELLED and already-departed trips", async () => {
    const draft = await makeTrip({ departureAt: "2031-05-01T08:00:00+05:30" });
    const cancelled = await makeTrip({ departureAt: "2031-05-01T09:00:00+05:30" });
    const departed = await makeTrip({ departureAt: "2031-05-01T10:00:00+05:30" });
    const live = await makeTrip({ departureAt: "2031-05-01T11:00:00+05:30" });
    await TripModel.updateOne({ _id: draft.id }, { $set: { status: "DRAFT" } });
    await ctx.api().post(`/api/v1/trips/${cancelled.id}/cancel`).set(bearer(op)).expect(200);
    // The bus left stop A yesterday: boarding at A is in the past.
    const yesterday = new Date(Date.now() - 86_400_000);
    await TripModel.updateOne({ _id: departed.id }, { $set: { departureAt: yesterday, arrivalAt: new Date(yesterday.getTime() + 240 * 60_000), serviceDate: serviceDateOf(yesterday) } });

    const res = await search(0, 2, "2031-05-01");
    expect(res.body.items.map((i: { tripId: string }) => i.tripId)).toEqual([live.id]);
    const yday = await search(0, 2, serviceDateOf(yesterday));
    expect(yday.body.items.map((i: { tripId: string }) => i.tripId)).not.toContain(departed.id);
  });

  it("is public: no token is needed", async () => {
    const trip = await makeTrip();
    await ctx.api().get(`/api/v1/search/trips?from=${S[0]}&to=${S[1]}&date=${trip.serviceDate}`).expect(200);
  });
});

describe("segment-aware availability (the point of the project)", () => {
  // Seat 0: A->C and C->E sold (mask 1111). Seat 1: A->C (0011). Seat 2: B->D (0110). Seat 3: empty.
  // Expected free seats per segment range, worked out by hand from the masks:
  //   A->B  0001: seat0 X, seat1 X, seat2 free, seat3 free  -> 2
  //   A->C  0011: seat0 X, seat1 X, seat2 X (seg B-C),  seat3 free -> 1
  //   B->D  0110: seat0 X, seat1 X (seg B-C), seat2 X, seat3 free -> 1
  //   C->D  0100: seat0 X, seat1 free, seat2 X, seat3 free -> 2
  //   C->E  1100: seat0 X, seat1 free, seat2 X (seg C-D), seat3 free -> 2
  //   D->E  1000: seat0 X, seat1 free, seat2 free, seat3 free -> 3
  //   A->E  1111: seat0 X, seat1 X, seat2 X, seat3 free -> 1
  it.each([
    ["A->B", 0, 1, 2],
    ["A->C", 0, 2, 1],
    ["B->D", 1, 3, 1],
    ["C->D", 2, 3, 2],
    ["C->E", 2, 4, 2],
    ["D->E", 3, 4, 3],
    ["A->E", 0, 4, 1],
  ])("%s", async (_name, f, t, expected) => {
    const trip = await makeTrip({ departureAt: `2031-06-${String(10 + f * 4 + t).padStart(2, "0")}T08:00:00+05:30` });
    await sell(trip.id, { 0: [[0, 2], [2, 4]], 1: [[0, 2]], 2: [[1, 3]] });
    const res = await search(f, t, boardingDate(trip.departureAt, f), "&includeSoldOut=true");
    const hit = res.body.items.find((i: { tripId: string }) => i.tripId === trip.id);
    expect(hit.seatsAvailable).toBe(expected);
  });

  it("hides a trip that is sold out for the requested segment but still offers the other segments", async () => {
    const trip = await makeTrip({ departureAt: "2031-07-01T08:00:00+05:30" });
    await sell(trip.id, { 0: [[0, 2]], 1: [[0, 2]], 2: [[0, 2]], 3: [[0, 2]] }); // every seat sold A->C
    const ids = (r: { body: { items: { tripId: string }[] } }) => r.body.items.map((i) => i.tripId);

    expect(ids(await search(0, 2, "2031-07-01"))).not.toContain(trip.id); // A->C: full
    expect(ids(await search(1, 3, "2031-07-01"))).not.toContain(trip.id); // B->D overlaps segment B-C: full
    expect(ids(await search(0, 1, "2031-07-01"))).not.toContain(trip.id); // A->B: full
    const ce = await search(2, 4, boardingDate(trip.departureAt, 2));
    expect(ce.body.items.find((i: { tripId: string }) => i.tripId === trip.id).seatsAvailable).toBe(4); // C->E untouched

    // The waitlist (Phase 4) needs to see the sold-out trip: includeSoldOut lists it with 0 seats.
    const withSoldOut = await search(0, 2, "2031-07-01", "&includeSoldOut=true");
    expect(withSoldOut.body.items.find((i: { tripId: string }) => i.tripId === trip.id)).toMatchObject({ seatsAvailable: 0, totalSeats: 4 });
  });
});

describe("seat map", () => {
  const seatMap = (tripId: string, f: number, t: number) =>
    ctx.api().get(`/api/v1/search/trips/${tripId}/seat-map?from=${S[f]}&to=${S[t]}`);
  const states = (res: { body: { seatMap: { seats: { seatIndex: number; state: string }[] } } }) =>
    Object.fromEntries(res.body.seatMap.seats.map((s) => [s.seatIndex, s.state]));

  it("shows the same physical seat as booked for one segment and free for another", async () => {
    const trip = await makeTrip({ departureAt: "2031-08-01T08:00:00+05:30" });
    await sell(trip.id, { 0: [[0, 2]], 1: [[2, 4]], 2: [[1, 3]] });

    const ac = await seatMap(trip.id, 0, 2);
    expect(ac.status).toBe(200);
    expect(states(ac)).toEqual({ 0: "booked", 1: "free", 2: "booked", 3: "free" });
    const ce = await seatMap(trip.id, 2, 4);
    expect(states(ce)).toEqual({ 0: "free", 1: "booked", 2: "booked", 3: "free" });
    const be = await seatMap(trip.id, 1, 4);
    expect(states(be)).toEqual({ 0: "booked", 1: "booked", 2: "booked", 3: "free" });

    expect(ac.body.seatMap).toMatchObject({
      price: 350,
      layout: { rows: 2, cols: 2 },
      summary: { total: 4, free: 2, held: 0, booked: 2 },
      from: { index: 0 },
      to: { index: 2 },
    });
    expect(ac.body.seatMap.seats.map((s: { label: string }) => s.label)).toEqual(["1A", "1B", "2A", "2B"]);
  });

  it("agrees with search: the seat map's free count equals the search result's seatsAvailable", async () => {
    const trip = await makeTrip({ departureAt: "2031-08-02T08:00:00+05:30" });
    await sell(trip.id, { 0: [[0, 1]], 3: [[1, 4]] });
    for (const [f, t] of [[0, 1], [0, 2], [1, 3], [1, 4], [2, 4], [0, 4]] as const) {
      const map = await seatMap(trip.id, f, t);
      const found = await search(f, t, boardingDate(trip.departureAt, f), "&includeSoldOut=true");
      const hit = found.body.items.find((i: { tripId: string }) => i.tripId === trip.id);
      expect(map.body.seatMap.summary.free, `${f}->${t}`).toBe(hit.seatsAvailable);
    }
  });

  it("rejects reversed, identical or off-route stops with 400", async () => {
    const trip = await makeTrip({ departureAt: "2031-08-03T08:00:00+05:30" });
    expect((await seatMap(trip.id, 3, 1)).status).toBe(400); // reversed
    expect((await seatMap(trip.id, 2, 2)).status).toBe(400); // same stop
    const [orphan] = await makeStops(ctx, admin, ["Offroute"], "Searchville");
    const off = await ctx.api().get(`/api/v1/search/trips/${trip.id}/seat-map?from=${S[0]}&to=${orphan}`);
    expect(off.status).toBe(400);
  });

  it("returns 404 for unknown, draft and cancelled trips and 400 for a malformed id", async () => {
    const draft = await makeTrip({ departureAt: "2031-08-04T08:00:00+05:30" });
    const cancelled = await makeTrip({ departureAt: "2031-08-04T10:00:00+05:30" });
    await TripModel.updateOne({ _id: draft.id }, { $set: { status: "DRAFT" } });
    await ctx.api().post(`/api/v1/trips/${cancelled.id}/cancel`).set(bearer(op)).expect(200);
    expect((await seatMap("a".repeat(24), 0, 1)).status).toBe(404);
    expect((await seatMap(draft.id, 0, 1)).status).toBe(404);
    expect((await seatMap(cancelled.id, 0, 1)).status).toBe(404);
    expect((await seatMap("nope", 0, 1)).status).toBe(400);
  });

  it("returns 409 TRIP_DEPARTED once the bus has left the boarding stop, per stop", async () => {
    const trip = await makeTrip({ departureAt: "2031-08-05T08:00:00+05:30" });
    // The bus left stop A 90 minutes ago. Stops are 60 min apart, so it passed B 30 minutes ago
    // and reaches C in 30 minutes.
    const past = new Date(Date.now() - 90 * 60_000);
    await TripModel.updateOne({ _id: trip.id }, { $set: { departureAt: past, arrivalAt: new Date(past.getTime() + 240 * 60_000) } });

    for (const [f, t] of [[0, 2], [1, 3]] as const) {
      const gone = await seatMap(trip.id, f, t);
      expect(gone.status, `${f}->${t}`).toBe(409);
      expect(gone.body.error.code).toBe("TRIP_DEPARTED");
    }
    expect((await seatMap(trip.id, 2, 4)).status).toBe(200); // still boardable at C
  });
});

describe("input validation", () => {
  it.each([
    ["missing everything", ""],
    ["malformed stop id", "?from=abc&to=def&date=2031-01-01"],
    ["same stop twice", "SAME"],
    ["wrong date format", "DATEFMT"],
    ["impossible date", "FEB30"],
  ])("rejects %s with 400", async (_label, qs) => {
    const q =
      qs === "SAME" ? `?from=${S[0]}&to=${S[0]}&date=2031-01-01`
      : qs === "DATEFMT" ? `?from=${S[0]}&to=${S[1]}&date=01-01-2031`
      : qs === "FEB30" ? `?from=${S[0]}&to=${S[1]}&date=2031-02-30`
      : qs;
    const res = await ctx.api().get(`/api/v1/search/trips${q}`);
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe("VALIDATION_ERROR");
  });
});

describe("search cache", () => {
  it("serves a repeat query from cache (MISS then HIT) with identical content", async () => {
    const trip = await makeTrip({ departureAt: "2031-09-01T08:00:00+05:30" });
    const first = await search(0, 2, "2031-09-01");
    const second = await search(0, 2, "2031-09-01");
    expect(first.headers["x-cache"]).toBe("MISS");
    expect(second.headers["x-cache"]).toBe("HIT");
    expect(second.body).toEqual(first.body);
    expect(first.body.items.map((i: { tripId: string }) => i.tripId)).toContain(trip.id);
  });

  it("keeps different queries apart (soldOut flag and stop pair are part of the key)", async () => {
    await makeTrip({ departureAt: "2031-09-02T08:00:00+05:30" });
    await search(0, 2, "2031-09-02");
    const otherFlag = await search(0, 2, "2031-09-02", "&includeSoldOut=true");
    const otherPair = await search(0, 3, "2031-09-02");
    expect(otherFlag.headers["x-cache"]).toBe("MISS");
    expect(otherPair.headers["x-cache"]).toBe("MISS");
  });

  it("is invalidated when a trip is created, edited or cancelled", async () => {
    const date = "2031-09-03";
    await search(0, 2, date); // warm: no trips yet, an empty list is cached too
    expect((await search(0, 2, date)).headers["x-cache"]).toBe("HIT");

    const trip = await makeTrip({ departureAt: `${date}T08:00:00+05:30` });
    const afterCreate = await search(0, 2, date);
    expect(afterCreate.headers["x-cache"]).toBe("MISS"); // creation invalidated the cached empty list
    expect(afterCreate.body.items.map((i: { tripId: string }) => i.tripId)).toEqual([trip.id]);
    expect(afterCreate.body.items[0].price).toBe(350);

    expect((await search(0, 2, date)).headers["x-cache"]).toBe("HIT");
    await ctx.api().patch(`/api/v1/trips/${trip.id}`).set(bearer(op)).send({ segmentPrices: [1, 2, 3, 4] }).expect(200);
    const afterEdit = await search(0, 2, date);
    expect(afterEdit.headers["x-cache"]).toBe("MISS");
    expect(afterEdit.body.items[0].price).toBe(3); // fresh price, not the cached 350

    expect((await search(0, 2, date)).headers["x-cache"]).toBe("HIT");
    await ctx.api().post(`/api/v1/trips/${trip.id}/cancel`).set(bearer(op)).expect(200);
    const afterCancel = await search(0, 2, date);
    expect(afterCancel.headers["x-cache"]).toBe("MISS");
    expect(afterCancel.body.items).toEqual([]);
  });

  it("invalidates both the old and the new date when a departure moves across midnight", async () => {
    const trip = await makeTrip({ departureAt: "2031-09-10T08:00:00+05:30" });
    await search(0, 2, "2031-09-10");
    await search(0, 2, "2031-09-11");
    await ctx.api().patch(`/api/v1/trips/${trip.id}`).set(bearer(op)).send({ departureAt: "2031-09-11T08:00:00+05:30" }).expect(200);
    const oldDay = await search(0, 2, "2031-09-10");
    const newDay = await search(0, 2, "2031-09-11");
    expect(oldDay.body.items.map((i: { tripId: string }) => i.tripId)).not.toContain(trip.id);
    expect(newDay.body.items.map((i: { tripId: string }) => i.tripId)).toContain(trip.id);
  });

  it("documents its staleness: a change nobody reported is served from cache until invalidated or expired", async () => {
    const date = "2031-09-20";
    const trip = await makeTrip({ departureAt: `${date}T08:00:00+05:30` });
    const before = await search(0, 2, date);
    expect(before.body.items[0].seatsAvailable).toBe(4);

    // A sale lands in the database but nothing calls the cache (Phase 3 will call it on every booking).
    await sell(trip.id, { 0: [[0, 2]], 1: [[0, 2]] });
    const stale = await search(0, 2, date);
    expect(stale.headers["x-cache"]).toBe("HIT");
    expect(stale.body.items[0].seatsAvailable).toBe(4); // stale, by design, for at most the TTL

    await ctx.searchCache.bumpForServiceDate(trip.serviceDate);
    const fresh = await search(0, 2, date);
    expect(fresh.headers["x-cache"]).toBe("MISS");
    expect(fresh.body.items[0].seatsAvailable).toBe(2);
  });

  it("never fails a request when Redis is down: answers from the database (BYPASS)", async () => {
    const date = "2031-09-25";
    const trip = await makeTrip({ departureAt: `${date}T08:00:00+05:30` });
    const dead = {
      get: () => Promise.reject(new Error("ECONNREFUSED")),
      set: () => Promise.reject(new Error("ECONNREFUSED")),
      pipeline: () => ({ incr: () => undefined, exec: () => Promise.reject(new Error("ECONNREFUSED")) }),
      ping: () => Promise.reject(new Error("ECONNREFUSED")),
    } as unknown as Redis;
    const { app } = createApp({ config: ctx.config, log: createLogger({ service: "t", level: "silent" }), redis: dead });

    const res = await request(app).get(`/api/v1/search/trips?from=${S[0]}&to=${S[2]}&date=${date}`);
    expect(res.status).toBe(200);
    expect(res.headers["x-cache"]).toBe("BYPASS");
    expect(res.body.items.map((i: { tripId: string }) => i.tripId)).toEqual([trip.id]);
  });
});
