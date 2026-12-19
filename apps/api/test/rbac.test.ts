import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { bearer, hoursFromNow, makeBus, makeRoute, makeStops, setup, type Account, type TestContext } from "./helpers";

let ctx: TestContext;
let admin: Account, opA: Account, opB: Account, passenger: Account;
let stopIds: string[];

beforeAll(async () => {
  ctx = await setup();
  [admin, opA, opB, passenger] = await Promise.all([
    ctx.loginAs("admin"),
    ctx.loginAs("operator", "opA"),
    ctx.loginAs("operator", "opB"),
    ctx.loginAs("passenger"),
  ]);
  stopIds = await makeStops(ctx, admin, ["A", "B", "C"]);
});
afterAll(async () => {
  await ctx.close();
});

describe("role matrix on write endpoints", () => {
  const stopBody = { name: "Z", city: "Zed" };
  const routeBody = () => ({ name: "r", stops: stopIds.map((stopId, i) => ({ stopId, distanceKm: i * 5, minutesFromStart: i * 10 })) });

  it("rejects unauthenticated callers with 401", async () => {
    await ctx.api().post("/api/v1/stops").send(stopBody).expect(401);
    await ctx.api().post("/api/v1/routes").send(routeBody()).expect(401);
    await ctx.api().post("/api/v1/buses").send({ regNo: "KA01AB1234", rows: 1, cols: 2 }).expect(401);
    await ctx.api().get("/api/v1/trips").expect(401);
  });

  it("rejects passengers with 403 on every operator resource", async () => {
    await ctx.api().post("/api/v1/stops").set(bearer(passenger)).send(stopBody).expect(403);
    await ctx.api().post("/api/v1/routes").set(bearer(passenger)).send(routeBody()).expect(403);
    await ctx.api().get("/api/v1/routes").set(bearer(passenger)).expect(403);
    await ctx.api().post("/api/v1/buses").set(bearer(passenger)).send({ regNo: "KA01AB1234", rows: 1, cols: 2 }).expect(403);
    await ctx.api().get("/api/v1/trips").set(bearer(passenger)).expect(403);
  });

  it("lets operators add stops but only admins edit or delete them", async () => {
    const created = await ctx.api().post("/api/v1/stops").set(bearer(opA)).send(stopBody);
    expect(created.status).toBe(201);
    const id = created.body.stop.id;
    await ctx.api().patch(`/api/v1/stops/${id}`).set(bearer(opA)).send({ name: "Zed2" }).expect(403);
    await ctx.api().delete(`/api/v1/stops/${id}`).set(bearer(opA)).expect(403);
    await ctx.api().patch(`/api/v1/stops/${id}`).set(bearer(admin)).send({ name: "Zed2" }).expect(200);
    await ctx.api().delete(`/api/v1/stops/${id}`).set(bearer(admin)).expect(204);
  });

  it("serves stop reads publicly", async () => {
    const res = await ctx.api().get("/api/v1/stops");
    expect(res.status).toBe(200);
    expect(res.body.total).toBeGreaterThanOrEqual(3);
  });
});

describe("operational endpoints are not public (Phase 7)", () => {
  it("/stream/stats needs an admin: 401 anonymous, 403 passenger, 200 admin", async () => {
    await ctx.api().get("/api/v1/stream/stats").expect(401);
    await ctx.api().get("/api/v1/stream/stats").set(bearer(await ctx.loginAs("passenger", "ss-p"))).expect(403);
    const ok = await ctx.api().get("/api/v1/stream/stats").set(bearer(await ctx.loginAs("admin")));
    expect(ok.status).toBe(200);
    expect(ok.body).toHaveProperty("connections");
  });
});

describe("operator data isolation", () => {
  it("hides one operator's routes, buses and trips from another (404, not 403)", async () => {
    const route = await makeRoute(ctx, opA, stopIds);
    const bus = await makeBus(ctx, opA, "KA01AA0001");
    const tripRes = await ctx
      .api()
      .post("/api/v1/trips")
      .set(bearer(opA))
      .send({ routeId: route.id, busId: bus.id, departureAt: hoursFromNow(48), segmentPrices: [100, 200] });
    expect(tripRes.status).toBe(201);
    const tripId = tripRes.body.trip.id;

    for (const path of [`/api/v1/routes/${route.id}`, `/api/v1/buses/${bus.id}`, `/api/v1/trips/${tripId}`]) {
      await ctx.api().get(path).set(bearer(opB)).expect(404);
      await ctx.api().get(path).set(bearer(opA)).expect(200);
      await ctx.api().get(path).set(bearer(admin)).expect(200);
    }
    await ctx.api().patch(`/api/v1/routes/${route.id}`).set(bearer(opB)).send({ name: "hijack" }).expect(404);
    await ctx.api().patch(`/api/v1/buses/${bus.id}`).set(bearer(opB)).send({ name: "hijack" }).expect(404);
    await ctx.api().patch(`/api/v1/trips/${tripId}`).set(bearer(opB)).send({ segmentPrices: [1, 1] }).expect(404);
    await ctx.api().post(`/api/v1/trips/${tripId}/cancel`).set(bearer(opB)).expect(404);
    await ctx.api().delete(`/api/v1/routes/${route.id}`).set(bearer(opB)).expect(404);
    await ctx.api().delete(`/api/v1/buses/${bus.id}`).set(bearer(opB)).expect(404);
  });

  it("lists only the caller's own resources; admin sees everyone's", async () => {
    await makeBus(ctx, opB, "KA01BB0001");
    const a = await ctx.api().get("/api/v1/buses").set(bearer(opA));
    const b = await ctx.api().get("/api/v1/buses").set(bearer(opB));
    const all = await ctx.api().get("/api/v1/buses").set(bearer(admin));
    const regs = (r: { body: { items: { regNo: string }[] } }) => r.body.items.map((x) => x.regNo);
    expect(regs(a)).toContain("KA01AA0001");
    expect(regs(a)).not.toContain("KA01BB0001");
    expect(regs(b)).toEqual(["KA01BB0001"]);
    expect(regs(all)).toEqual(expect.arrayContaining(["KA01AA0001", "KA01BB0001"]));
  });

  it("ignores an operator trying to pass someone else's operatorId when creating", async () => {
    const res = await ctx.api().post("/api/v1/buses").set(bearer(opA)).send({ regNo: "KA01AA0002", rows: 1, cols: 2, operatorId: opB.id });
    expect(res.status).toBe(404);
  });

  it("makes admins name the operator when creating on their behalf", async () => {
    const missing = await ctx.api().post("/api/v1/buses").set(bearer(admin)).send({ regNo: "KA01CC0001", rows: 1, cols: 2 });
    expect(missing.status).toBe(400);
    const ok = await ctx.api().post("/api/v1/buses").set(bearer(admin)).send({ regNo: "KA01CC0001", rows: 1, cols: 2, operatorId: opB.id });
    expect(ok.status).toBe(201);
    expect(ok.body.bus.operatorId).toBe(opB.id);
    // naming a non-operator (a passenger) as the owner is refused
    const bad = await ctx.api().post("/api/v1/buses").set(bearer(admin)).send({ regNo: "KA01CC0002", rows: 1, cols: 2, operatorId: passenger.id });
    expect(bad.status).toBe(404);
  });

  it("refuses to build a trip from another operator's route or bus", async () => {
    const routeB = await makeRoute(ctx, opB, stopIds);
    const busA = await makeBus(ctx, opA, "KA01AA0003");
    const res = await ctx
      .api()
      .post("/api/v1/trips")
      .set(bearer(opA))
      .send({ routeId: routeB.id, busId: busA.id, departureAt: hoursFromNow(72), segmentPrices: [100, 200] });
    expect(res.status).toBe(404);
  });
});
