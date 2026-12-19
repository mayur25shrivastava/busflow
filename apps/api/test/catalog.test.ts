import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { bearer, hoursFromNow, makeBus, makeRoute, makeStops, setup, type Account, type TestContext } from "./helpers";
import { generateSeats } from "../src/modules/buses/buses.routes";

let ctx: TestContext;
let admin: Account, op: Account;

beforeAll(async () => {
  ctx = await setup();
  admin = await ctx.loginAs("admin");
  op = await ctx.loginAs("operator");
});
afterAll(async () => {
  await ctx.close();
});

describe("stops", () => {
  it("creates, reads, searches and paginates", async () => {
    await makeStops(ctx, admin, ["ISBT", "Habibganj", "Hoshangabad Road"], "Bhopal");
    await makeStops(ctx, admin, ["Vijay Nagar"], "Indore");

    const byCity = await ctx.api().get("/api/v1/stops?city=bhopal");
    expect(byCity.body.total).toBe(3);
    const search = await ctx.api().get("/api/v1/stops?q=hab");
    expect(search.body.items.map((s: { name: string }) => s.name)).toEqual(["Habibganj"]);
    const page = await ctx.api().get("/api/v1/stops?limit=2&page=2");
    expect(page.body).toMatchObject({ page: 2, limit: 2, total: 4 });
    expect(page.body.items).toHaveLength(2);
  });

  it("treats the same city+name differing only by case/whitespace as a duplicate", async () => {
    await ctx.api().post("/api/v1/stops").set(bearer(admin)).send({ name: "Central", city: "Pune" }).expect(201);
    const dup = await ctx.api().post("/api/v1/stops").set(bearer(op)).send({ name: " central ", city: "PUNE" });
    expect(dup.status).toBe(409);
  });

  it("does not let search input act as a regex", async () => {
    const res = await ctx.api().get("/api/v1/stops").query({ q: ".*" });
    expect(res.status).toBe(200);
    expect(res.body.total).toBe(0);
  });

  it("refuses to delete a stop that a route uses", async () => {
    const [a, b] = await makeStops(ctx, admin, ["UsedA", "UsedB"], "Delhi");
    await makeRoute(ctx, op, [a!, b!]);
    const res = await ctx.api().delete(`/api/v1/stops/${a}`).set(bearer(admin));
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe("STOP_IN_USE");
  });
});

describe("routes", () => {
  let s: string[];
  beforeAll(async () => {
    s = await makeStops(ctx, admin, ["R1", "R2", "R3", "R4"], "Routeville");
  });

  const post = (body: unknown) => ctx.api().post("/api/v1/routes").set(bearer(op)).send(body as object);
  const stop = (stopId: string, distanceKm: number, minutesFromStart: number) => ({ stopId, distanceKm, minutesFromStart });

  it("creates a route, stores stop positions and expands stop names", async () => {
    const res = await post({ name: "R1-R4", stops: [stop(s[0]!, 0, 0), stop(s[1]!, 40, 60), stop(s[3]!, 90, 130)] });
    expect(res.status).toBe(201);
    expect(res.body.route.stops.map((x: { index: number; name: string }) => [x.index, x.name])).toEqual([
      [0, "R1"],
      [1, "R2"],
      [2, "R4"],
    ]);
  });

  it.each([
    ["fewer than two stops", [{ i: 0, d: 0, m: 0 }]],
    ["first stop not at 0 km / 0 min", [{ i: 0, d: 5, m: 0 }, { i: 1, d: 10, m: 20 }]],
    ["non-increasing distance", [{ i: 0, d: 0, m: 0 }, { i: 1, d: 10, m: 20 }, { i: 2, d: 10, m: 40 }]],
    ["non-increasing time", [{ i: 0, d: 0, m: 0 }, { i: 1, d: 10, m: 20 }, { i: 2, d: 20, m: 20 }]],
    ["the same stop twice", [{ i: 0, d: 0, m: 0 }, { i: 1, d: 10, m: 20 }, { i: 0, d: 20, m: 40 }]],
  ])("rejects %s", async (_name, spec) => {
    const res = await post({ name: "bad", stops: spec.map((x) => stop(s[x.i]!, x.d, x.m)) });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe("VALIDATION_ERROR");
  });

  it("rejects stops that do not exist", async () => {
    const res = await post({ name: "ghost", stops: [stop(s[0]!, 0, 0), stop("a".repeat(24), 10, 10)] });
    expect(res.status).toBe(400);
  });

  it("rejects routes with more than 31 stops (30 segments)", async () => {
    const stops = Array.from({ length: 32 }, (_, i) => stop(s[0]!, i, i));
    const res = await post({ name: "huge", stops });
    expect(res.status).toBe(400);
  });

  it("allows stop edits until a trip exists, then freezes them", async () => {
    const route = await makeRoute(ctx, op, [s[0]!, s[1]!, s[2]!]);
    const edit = await ctx
      .api()
      .patch(`/api/v1/routes/${route.id}`)
      .set(bearer(op))
      .send({ name: "renamed", stops: [stop(s[0]!, 0, 0), stop(s[2]!, 10, 10)] });
    expect(edit.status).toBe(200);
    expect(edit.body.route.stops).toHaveLength(2);

    const bus = await makeBus(ctx, op, "RT01AA0001");
    await ctx
      .api()
      .post("/api/v1/trips")
      .set(bearer(op))
      .send({ routeId: route.id, busId: bus.id, departureAt: hoursFromNow(24), segmentPrices: [100] })
      .expect(201);

    const frozen = await ctx.api().patch(`/api/v1/routes/${route.id}`).set(bearer(op)).send({ stops: [stop(s[0]!, 0, 0), stop(s[1]!, 10, 10)] });
    expect(frozen.status).toBe(409);
    expect(frozen.body.error.code).toBe("ROUTE_IN_USE");
    // renaming is still fine
    await ctx.api().patch(`/api/v1/routes/${route.id}`).set(bearer(op)).send({ name: "still renamable" }).expect(200);
    // and the route can no longer be deleted
    const del = await ctx.api().delete(`/api/v1/routes/${route.id}`).set(bearer(op));
    expect(del.status).toBe(409);
  });

  it("filters routes by stop (multikey index path) and deletes unused ones", async () => {
    const [x, y] = await makeStops(ctx, admin, ["FX", "FY"], "Filterville");
    const route = await makeRoute(ctx, op, [x!, y!]);
    const found = await ctx.api().get(`/api/v1/routes?stopId=${y}`).set(bearer(op));
    expect(found.body.items.map((r: { id: string }) => r.id)).toEqual([route.id]);
    await ctx.api().delete(`/api/v1/routes/${route.id}`).set(bearer(op)).expect(204);
    await ctx.api().get(`/api/v1/routes/${route.id}`).set(bearer(op)).expect(404);
  });
});

describe("buses", () => {
  it("generates a row-major seat layout with stable indexes and labels", () => {
    const seats = generateSeats(2, 3);
    expect(seats.map((x) => x.seatIndex)).toEqual([0, 1, 2, 3, 4, 5]);
    expect(seats.map((x) => x.label)).toEqual(["1A", "1B", "1C", "2A", "2B", "2C"]);
  });

  it("creates a bus, normalizes the registration number, and rejects duplicates", async () => {
    const bus = await ctx.api().post("/api/v1/buses").set(bearer(op)).send({ regNo: "mp 04 ab 1234", rows: 3, cols: 4, name: "Volvo" });
    expect(bus.status).toBe(201);
    expect(bus.body.bus).toMatchObject({ regNo: "MP 04 AB 1234", seatCount: 12, rows: 3, cols: 4 });
    expect(new Set(bus.body.bus.seats.map((x: { seatIndex: number }) => x.seatIndex)).size).toBe(12);

    const dup = await ctx.api().post("/api/v1/buses").set(bearer(op)).send({ regNo: "MP 04 AB 1234", rows: 1, cols: 1 });
    expect(dup.status).toBe(409);
  });

  it("rejects layouts above 60 seats and nonsense dimensions", async () => {
    for (const body of [
      { regNo: "BIG0001", rows: 20, cols: 4 },
      { regNo: "BAD0001", rows: 0, cols: 2 },
      { regNo: "BAD0002", rows: 2, cols: 7 },
      { regNo: "x", rows: 2, cols: 2 },
    ]) {
      const res = await ctx.api().post("/api/v1/buses").set(bearer(op)).send(body);
      expect(res.status, JSON.stringify(body)).toBe(400);
    }
  });

  it("only allows renaming; the layout is immutable", async () => {
    const bus = await makeBus(ctx, op, "BUS-EDIT-1", 2, 2);
    const res = await ctx.api().patch(`/api/v1/buses/${bus.id}`).set(bearer(op)).send({ name: "New name", rows: 10 });
    expect(res.status).toBe(200);
    expect(res.body.bus).toMatchObject({ name: "New name", rows: 2, seatCount: 4 });
  });

  it("refuses to delete a bus that has trips", async () => {
    const [a, b] = await makeStops(ctx, admin, ["BA", "BB"], "Busville");
    const route = await makeRoute(ctx, op, [a!, b!]);
    const bus = await makeBus(ctx, op, "BUS-DEL-1");
    await ctx.api().post("/api/v1/trips").set(bearer(op)).send({ routeId: route.id, busId: bus.id, departureAt: hoursFromNow(24), segmentPrices: [50] }).expect(201);
    const res = await ctx.api().delete(`/api/v1/buses/${bus.id}`).set(bearer(op));
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe("BUS_IN_USE");
    const free = await makeBus(ctx, op, "BUS-DEL-2");
    await ctx.api().delete(`/api/v1/buses/${free.id}`).set(bearer(op)).expect(204);
  });
});
