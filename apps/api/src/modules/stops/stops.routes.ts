import { Router } from "express";
import { createStopSchema, ERROR_CODES, listStopsQuerySchema, updateStopSchema } from "@busflow/shared";
import { requireAuth, requireRole } from "../../middleware/auth";
import { RouteModel, StopModel, stopKey } from "../../db/models";
import { conflict, notFound } from "../../errors";
import { escapeRegex, pageOf, toObjectId } from "../../utils/http";

interface StopLean {
  _id: unknown;
  name: string;
  city: string;
  location?: { lat?: number | null; lng?: number | null } | null;
}

export const serializeStop = (s: StopLean) => ({
  id: String(s._id),
  name: s.name,
  city: s.city,
  ...(s.location?.lat != null && s.location?.lng != null ? { location: { lat: s.location.lat, lng: s.location.lng } } : {}),
});

export function stopsRoutes(jwtSecret: string): Router {
  const r = Router();
  const authenticated = requireAuth(jwtSecret);

  // Stops are reference data that passengers need for search, so reads are public.
  r.get("/stops", async (req, res) => {
    const { page, limit, city, q } = listStopsQuerySchema.parse(req.query);
    const filter: Record<string, unknown> = {};
    if (city) filter.city = new RegExp(`^${escapeRegex(city)}$`, "i");
    if (q) {
      const rx = new RegExp(escapeRegex(q), "i");
      filter.$or = [{ name: rx }, { city: rx }];
    }
    const [items, total] = await Promise.all([
      StopModel.find(filter).sort({ city: 1, name: 1 }).skip((page - 1) * limit).limit(limit).lean(),
      StopModel.countDocuments(filter),
    ]);
    res.json(pageOf(items.map(serializeStop), total, page, limit));
  });

  r.get("/stops/:id", async (req, res) => {
    const stop = await StopModel.findById(toObjectId(req.params.id)).lean();
    if (!stop) throw notFound("Stop");
    res.json({ stop: serializeStop(stop) });
  });

  // Stops are shared by all operators, so any operator may add one, but only an admin may
  // change or delete one (an edit would silently rename it on every operator's routes).
  r.post("/stops", authenticated, requireRole("operator", "admin"), async (req, res) => {
    const input = createStopSchema.parse(req.body);
    const key = stopKey(input.city, input.name);
    if (await StopModel.exists({ key })) throw conflict(ERROR_CODES.CONFLICT, "A stop with this name already exists in this city");
    const stop = await StopModel.create({ ...input, key });
    res.status(201).json({ stop: serializeStop(stop.toObject()) });
  });

  r.patch("/stops/:id", authenticated, requireRole("admin"), async (req, res) => {
    const id = toObjectId(req.params.id);
    const patch = updateStopSchema.parse(req.body);
    const existing = await StopModel.findById(id);
    if (!existing) throw notFound("Stop");
    const city = patch.city ?? existing.city;
    const name = patch.name ?? existing.name;
    const key = stopKey(city, name);
    if (key !== existing.key && (await StopModel.exists({ key }))) {
      throw conflict(ERROR_CODES.CONFLICT, "A stop with this name already exists in this city");
    }
    existing.set({ ...patch, key });
    await existing.save();
    res.json({ stop: serializeStop(existing.toObject()) });
  });

  r.delete("/stops/:id", authenticated, requireRole("admin"), async (req, res) => {
    const id = toObjectId(req.params.id);
    if (await RouteModel.exists({ "stops.stopId": id })) {
      throw conflict(ERROR_CODES.STOP_IN_USE, "This stop is used by one or more routes");
    }
    const result = await StopModel.deleteOne({ _id: id });
    if (result.deletedCount === 0) throw notFound("Stop");
    res.status(204).end();
  });

  return r;
}
