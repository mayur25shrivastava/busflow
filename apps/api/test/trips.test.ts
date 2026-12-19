import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Types } from "mongoose";
import { bearer, hoursFromNow, makeBus, makeRoute, makeStops, setup, type Account, type TestContext } from "./helpers";
import { SeatInventoryModel, TripModel } from "../src/db/models";
import { serviceDateOf } from "../src/utils/dates";

let ctx: TestContext;
let admin: Account, op: Account;
let routeId: string; // 4 stops, 3 segments, 90 minutes end to end
let busCounter = 0;

const newBus = (rows = 2, cols = 2) => makeBus(ctx, op, `TRIP-BUS-${++busCounter}`, rows, cols);
const createTrip = (body: Record<string, unknown>, who: Account = op) => ctx.api().post("/api/v1/trips").set(bearer(who)).send(body);

beforeAll(async () => {
  ctx = await setup();
  admin = await ctx.loginAs("admin");
  op = await ctx.loginAs("operator");
  const stops = await makeStops(ctx, admin, ["T1", "T2", "T3", "T4"], "Tripville");
  routeId = (await makeRoute(ctx, op, stops)).id;
});
afterAll(async () => {
  await ctx.close();
});

describe("creating a trip", () => {
  it("creates a SCHEDULED trip with one all-free inventory row per seat", async () => {
    const bus = await newBus(3, 4);
    const departureAt = hoursFromNow(30);
    const res = await createTrip({ routeId, busId: bus.id, departureAt, segmentPrices: [100, 150, 200] });
    expect(res.status).toBe(201);
    const trip = res.body.trip;
    expect(trip).toMatchObject({ status: "SCHEDULED", seatCount: 12, segmentCount: 3, segmentPrices: [100, 150, 200] });
    // route is 90 minutes end to end
    expect(new Date(trip.arrivalAt).getTime() - new Date(trip.departureAt).getTime()).toBe(90 * 60_000);

    const inventory = await SeatInventoryModel.find({ tripId: new Types.ObjectId(trip.id) }).sort({ seatIndex: 1 }).lean();
    expect(inventory.map((i) => i.seatIndex)).toEqual(Array.from({ length: 12 }, (_, i) => i));
    expect(inventory.every((i) => i.mask === 0 && i.version === 0)).toBe(true);
  });

  it("derives the service date in the application timezone (IST), not UTC", async () => {
    // 20:00 UTC on 31 Dec is 01:30 IST on 1 Jan.
    expect(serviceDateOf(new Date("2030-12-31T20:00:00Z"))).toBe("2031-01-01");
    expect(serviceDateOf(new Date("2030-12-31T10:00:00Z"))).toBe("2030-12-31");
    const bus = await newBus();
    const res = await createTrip({ routeId, busId: bus.id, departureAt: "2030-12-31T20:00:00Z", segmentPrices: [1, 1, 1] });
    expect(res.body.trip.serviceDate).toBe("2031-01-01");
  });

  it("requires exactly one price per segment", async () => {
    const bus = await newBus();
    for (const segmentPrices of [[100], [1, 2, 3, 4]]) {
      const res = await createTrip({ routeId, busId: bus.id, departureAt: hoursFromNow(40), segmentPrices });
      expect(res.status).toBe(400);
      expect(res.body.error.message).toMatch(/exactly 3 entries/);
    }
  });

  it("rejects non-positive, fractional and past values", async () => {
    const bus = await newBus();
    const base = { routeId, busId: bus.id, departureAt: hoursFromNow(40), segmentPrices: [1, 1, 1] };
    expect((await createTrip({ ...base, segmentPrices: [0, 1, 1] })).status).toBe(400);
    expect((await createTrip({ ...base, segmentPrices: [10.5, 1, 1] })).status).toBe(400);
    expect((await createTrip({ ...base, departureAt: hoursFromNow(-1) })).status).toBe(400);
    expect((await createTrip({ ...base, departureAt: "not a date" })).status).toBe(400);
  });

  it("refuses overlapping trips on the same bus but allows back-to-back ones", async () => {
    const bus = await newBus();
    const t0 = Date.now() + 100 * 3600_000;
    const at = (minutes: number) => new Date(t0 + minutes * 60_000).toISOString();
    const body = (departureAt: string) => ({ routeId, busId: bus.id, departureAt, segmentPrices: [1, 1, 1] });

    await createTrip(body(at(0))).then((r) => expect(r.status).toBe(201)); // occupies 0..90
    const overlap = await createTrip(body(at(60))); // 60..150 overlaps
    expect(overlap.status).toBe(409);
    expect(overlap.body.error.code).toBe("BUS_SCHEDULE_CONFLICT");
    const before = await createTrip(body(at(-60))); // -60..30 overlaps
    expect(before.status).toBe(409);
    await createTrip(body(at(90))).then((r) => expect(r.status).toBe(201)); // starts exactly when the first ends
  });

  it("lets a cancelled trip's time slot be reused", async () => {
    const bus = await newBus();
    const departureAt = hoursFromNow(200);
    const first = await createTrip({ routeId, busId: bus.id, departureAt, segmentPrices: [1, 1, 1] });
    expect(first.status).toBe(201);
    // Same instant is blocked by the unique index backstop even if cancelled, so use a shifted slot.
    await ctx.api().post(`/api/v1/trips/${first.body.trip.id}/cancel`).set(bearer(op)).expect(200);
    const shifted = new Date(new Date(departureAt).getTime() + 30 * 60_000).toISOString();
    const second = await createTrip({ routeId, busId: bus.id, departureAt: shifted, segmentPrices: [1, 1, 1] });
    expect(second.status).toBe(201);
  });

  it("allows only one of many simultaneous requests for the same bus and instant", async () => {
    const bus = await newBus();
    const body = { routeId, busId: bus.id, departureAt: hoursFromNow(300), segmentPrices: [1, 1, 1] };
    const results = await Promise.all(Array.from({ length: 8 }, () => createTrip(body)));
    expect(results.filter((r) => r.status === 201)).toHaveLength(1);
    expect(results.filter((r) => r.status === 409)).toHaveLength(7);
    // and the winner is the only trip, with a full inventory
    const trips = await TripModel.find({ busId: new Types.ObjectId(bus.id) }).lean();
    expect(trips).toHaveLength(1);
    expect(await SeatInventoryModel.countDocuments({ tripId: trips[0]!._id })).toBe(4);
  });
});

describe("editing and cancelling", () => {
  it("updates prices and bumps the version", async () => {
    const bus = await newBus();
    const created = await createTrip({ routeId, busId: bus.id, departureAt: hoursFromNow(60), segmentPrices: [1, 1, 1] });
    const { id, version } = created.body.trip;
    const res = await ctx.api().patch(`/api/v1/trips/${id}`).set(bearer(op)).send({ segmentPrices: [10, 20, 30] });
    expect(res.status).toBe(200);
    expect(res.body.trip.segmentPrices).toEqual([10, 20, 30]);
    expect(res.body.trip.version).toBe(version + 1);
    expect((await ctx.api().patch(`/api/v1/trips/${id}`).set(bearer(op)).send({ segmentPrices: [10] })).status).toBe(400);
    expect((await ctx.api().patch(`/api/v1/trips/${id}`).set(bearer(op)).send({})).status).toBe(400);
  });

  it("moves departure, keeping duration, and re-checks bus availability excluding itself", async () => {
    const bus = await newBus();
    const t0 = Date.now() + 400 * 3600_000;
    const at = (m: number) => new Date(t0 + m * 60_000).toISOString();
    const a = await createTrip({ routeId, busId: bus.id, departureAt: at(0), segmentPrices: [1, 1, 1] });
    const b = await createTrip({ routeId, busId: bus.id, departureAt: at(300), segmentPrices: [1, 1, 1] });
    // shifting A by 30 minutes overlaps only itself: allowed
    const ok = await ctx.api().patch(`/api/v1/trips/${a.body.trip.id}`).set(bearer(op)).send({ departureAt: at(30) });
    expect(ok.status).toBe(200);
    expect(new Date(ok.body.trip.arrivalAt).getTime() - new Date(ok.body.trip.departureAt).getTime()).toBe(90 * 60_000);
    // moving A onto B is refused
    const clash = await ctx.api().patch(`/api/v1/trips/${a.body.trip.id}`).set(bearer(op)).send({ departureAt: at(310) });
    expect(clash.status).toBe(409);
    expect(clash.body.error.code).toBe("BUS_SCHEDULE_CONFLICT");
    expect(b.status).toBe(201);
  });

  it("cancels idempotently and then refuses edits", async () => {
    const bus = await newBus();
    const created = await createTrip({ routeId, busId: bus.id, departureAt: hoursFromNow(80), segmentPrices: [1, 1, 1] });
    const id = created.body.trip.id;
    const first = await ctx.api().post(`/api/v1/trips/${id}/cancel`).set(bearer(op));
    const second = await ctx.api().post(`/api/v1/trips/${id}/cancel`).set(bearer(op));
    expect(first.body.trip.status).toBe("CANCELLED");
    expect(second.status).toBe(200);
    expect(second.body.trip).toMatchObject({ status: "CANCELLED", version: first.body.trip.version });
    const edit = await ctx.api().patch(`/api/v1/trips/${id}`).set(bearer(op)).send({ segmentPrices: [5, 5, 5] });
    expect(edit.status).toBe(409);
    expect(edit.body.error.code).toBe("TRIP_NOT_EDITABLE");
  });

  it("lists with filters and pagination", async () => {
    const all = await ctx.api().get("/api/v1/trips?limit=2").set(bearer(op));
    expect(all.body.items.length).toBeLessThanOrEqual(2);
    expect(all.body.total).toBeGreaterThan(2);
    const cancelled = await ctx.api().get("/api/v1/trips?status=CANCELLED").set(bearer(op));
    expect(cancelled.body.items.every((t: { status: string }) => t.status === "CANCELLED")).toBe(true);
    const byDate = await ctx.api().get("/api/v1/trips?date=2031-01-01").set(bearer(op));
    expect(byDate.body.items.every((t: { serviceDate: string }) => t.serviceDate === "2031-01-01")).toBe(true);
    expect(byDate.body.total).toBe(1);
    expect((await ctx.api().get("/api/v1/trips?date=01-01-2031").set(bearer(op))).status).toBe(400);
  });
});

describe("crash recovery of half-created trips", () => {
  it("finishes a DRAFT trip without resetting seats that already have a mask", async () => {
    const bus = await newBus(2, 3); // 6 seats
    const departureAt = new Date(Date.now() + 500 * 3600_000);
    // Simulate a crash after step 1 and a partial step 2: trip is DRAFT, only 2 of 6 rows exist,
    // and one of them is already "sold" (mask 5) to prove recovery never zeroes existing masks.
    const trip = await TripModel.create({
      operatorId: new Types.ObjectId(op.id),
      routeId: new Types.ObjectId(routeId),
      busId: new Types.ObjectId(bus.id),
      departureAt,
      arrivalAt: new Date(departureAt.getTime() + 90 * 60_000),
      serviceDate: serviceDateOf(departureAt),
      segmentPrices: [1, 1, 1],
      seatCount: 6,
      segmentCount: 3,
      status: "DRAFT",
    });
    await SeatInventoryModel.create([
      { tripId: trip._id, seatIndex: 0, mask: 5, version: 3 },
      { tripId: trip._id, seatIndex: 1, mask: 0, version: 0 },
    ]);

    // Fresh DRAFTs are left alone (they may be in-flight on another instance)...
    expect(await ctx.trips.recoverDraftTrips(60_000)).toBe(0);
    // ...stale ones are completed.
    expect(await ctx.trips.recoverDraftTrips(0)).toBeGreaterThanOrEqual(1);

    const inventory = await SeatInventoryModel.find({ tripId: trip._id }).sort({ seatIndex: 1 }).lean();
    expect(inventory.map((i) => i.seatIndex)).toEqual([0, 1, 2, 3, 4, 5]);
    expect(inventory[0]).toMatchObject({ mask: 5, version: 3 });
    expect((await TripModel.findById(trip._id).lean())?.status).toBe("SCHEDULED");

    // running it again changes nothing (idempotent)
    await ctx.trips.recoverDraftTrips(0);
    expect(await SeatInventoryModel.countDocuments({ tripId: trip._id })).toBe(6);
  });
});
