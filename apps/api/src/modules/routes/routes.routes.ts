import { Router } from "express";
import { createRouteSchema, ERROR_CODES, listRoutesQuerySchema, updateRouteSchema } from "@busflow/shared";
import { currentUser, requireAuth, requireRole } from "../../middleware/auth";
import { RouteModel, StopModel, TripModel } from "../../db/models";
import { badRequest, conflict, notFound } from "../../errors";
import { pageOf, toObjectId } from "../../utils/http";
import { assertOwner, ownerFilter, resolveOperatorId } from "../ownership";

type RouteStopInput = { stopId: string; distanceKm: number; minutesFromStart: number };

interface RouteLean {
  _id: unknown;
  operatorId: unknown;
  name: string;
  stops: { stopId: unknown; index: number; distanceKm: number; minutesFromStart: number }[];
}

/** Attach stop names/cities so clients can render a route without N extra requests. */
async function serializeRoutes(routes: RouteLean[]) {
  const ids = [...new Set(routes.flatMap((r) => r.stops.map((s) => String(s.stopId))))];
  const stops = await StopModel.find({ _id: { $in: ids } }).lean();
  const byId = new Map(stops.map((s) => [String(s._id), s]));
  return routes.map((r) => ({
    id: String(r._id),
    operatorId: String(r.operatorId),
    name: r.name,
    stops: r.stops.map((s) => ({
      stopId: String(s.stopId),
      index: s.index,
      name: byId.get(String(s.stopId))?.name ?? null,
      city: byId.get(String(s.stopId))?.city ?? null,
      distanceKm: s.distanceKm,
      minutesFromStart: s.minutesFromStart,
    })),
  }));
}

async function assertStopsExist(stops: RouteStopInput[]) {
  const ids = stops.map((s) => toObjectId(s.stopId, "stopId"));
  const found = await StopModel.countDocuments({ _id: { $in: ids } });
  if (found !== ids.length) throw badRequest("One or more stops do not exist");
  return ids;
}

export function routesRoutes(jwtSecret: string): Router {
  const r = Router();
  r.use("/routes", requireAuth(jwtSecret), requireRole("operator", "admin"));

  r.post("/routes", async (req, res) => {
    const user = currentUser(req);
    const input = createRouteSchema.parse(req.body);
    const operatorId = await resolveOperatorId(user, input.operatorId);
    const ids = await assertStopsExist(input.stops);
    const route = await RouteModel.create({
      operatorId,
      name: input.name,
      stops: input.stops.map((s, i) => ({ stopId: ids[i], index: i, distanceKm: s.distanceKm, minutesFromStart: s.minutesFromStart })),
    });
    const [dto] = await serializeRoutes([route.toObject()]);
    res.status(201).json({ route: dto });
  });

  r.get("/routes", async (req, res) => {
    const user = currentUser(req);
    const { page, limit, operatorId, stopId } = listRoutesQuerySchema.parse(req.query);
    const filter: Record<string, unknown> = { ...ownerFilter(user, operatorId) };
    if (stopId) filter["stops.stopId"] = toObjectId(stopId, "stopId");
    const [items, total] = await Promise.all([
      RouteModel.find(filter).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
      RouteModel.countDocuments(filter),
    ]);
    res.json(pageOf(await serializeRoutes(items), total, page, limit));
  });

  r.get("/routes/:id", async (req, res) => {
    const route = await RouteModel.findById(toObjectId(req.params.id)).lean();
    if (!route) throw notFound("Route");
    assertOwner(currentUser(req), route.operatorId, "Route");
    const [dto] = await serializeRoutes([route]);
    res.json({ route: dto });
  });

  r.patch("/routes/:id", async (req, res) => {
    const id = toObjectId(req.params.id);
    const patch = updateRouteSchema.parse(req.body);
    const route = await RouteModel.findById(id);
    if (!route) throw notFound("Route");
    assertOwner(currentUser(req), route.operatorId, "Route");

    if (patch.name) route.name = patch.name;
    if (patch.stops) {
      // Trips derive their segment count, prices and seat inventory from the route's stops, so
      // changing the stops under an existing trip would corrupt it. Create a new route instead.
      if (await TripModel.exists({ routeId: id })) {
        throw conflict(ERROR_CODES.ROUTE_IN_USE, "Stops cannot be changed once trips use this route; create a new route");
      }
      const ids = await assertStopsExist(patch.stops);
      route.set(
        "stops",
        patch.stops.map((s, i) => ({ stopId: ids[i], index: i, distanceKm: s.distanceKm, minutesFromStart: s.minutesFromStart })),
      );
    }
    await route.save();
    const [dto] = await serializeRoutes([route.toObject()]);
    res.json({ route: dto });
  });

  r.delete("/routes/:id", async (req, res) => {
    const id = toObjectId(req.params.id);
    const route = await RouteModel.findById(id).lean();
    if (!route) throw notFound("Route");
    assertOwner(currentUser(req), route.operatorId, "Route");
    if (await TripModel.exists({ routeId: id })) throw conflict(ERROR_CODES.ROUTE_IN_USE, "This route has trips and cannot be deleted");
    await RouteModel.deleteOne({ _id: id });
    res.status(204).end();
  });

  return r;
}
