import { Router } from "express";
import { createTripSchema, waitingRoomConfigSchema, listTripsQuerySchema, updateTripSchema } from "@busflow/shared";
import { currentUser, requireAuth, requireRole } from "../../middleware/auth";
import { TripModel } from "../../db/models";
import { pageOf, toObjectId } from "../../utils/http";
import { ownerFilter } from "../ownership";
import { serializeTrip, type TripsService } from "./trips.service";

export function tripsRoutes(trips: TripsService, jwtSecret: string): Router {
  const r = Router();
  // Passenger-facing trip search/details arrive in Phase 2; for now trips are an operator/admin resource.
  r.use("/trips", requireAuth(jwtSecret), requireRole("operator", "admin"));

  r.post("/trips", async (req, res) => {
    const input = createTripSchema.parse(req.body);
    res.status(201).json({ trip: await trips.createTrip(currentUser(req), input) });
  });

  r.get("/trips", async (req, res) => {
    const user = currentUser(req);
    const { page, limit, operatorId, routeId, busId, date, status } = listTripsQuerySchema.parse(req.query);
    const filter: Record<string, unknown> = { ...ownerFilter(user, operatorId) };
    if (routeId) filter.routeId = toObjectId(routeId, "routeId");
    if (busId) filter.busId = toObjectId(busId, "busId");
    if (date) filter.serviceDate = date;
    if (status) filter.status = status;
    const [items, total] = await Promise.all([
      TripModel.find(filter).sort({ departureAt: 1 }).skip((page - 1) * limit).limit(limit).lean(),
      TripModel.countDocuments(filter),
    ]);
    res.json(pageOf(items.map(serializeTrip), total, page, limit));
  });

  r.get("/trips/:id", async (req, res) => {
    res.json({ trip: serializeTrip(await trips.getTripForUser(currentUser(req), String(req.params.id))) });
  });

  r.patch("/trips/:id", async (req, res) => {
    const patch = updateTripSchema.parse(req.body);
    res.json({ trip: await trips.updateTrip(currentUser(req), String(req.params.id), patch) });
  });

  r.put("/trips/:id/waiting-room", async (req, res) => {
    const cfg = waitingRoomConfigSchema.parse(req.body);
    res.json({ trip: await trips.setWaitingRoom(currentUser(req), String(req.params.id), cfg) });
  });

  r.post("/trips/:id/cancel", async (req, res) => {
    res.json({ trip: await trips.cancelTrip(currentUser(req), String(req.params.id)) });
  });

  return r;
}
