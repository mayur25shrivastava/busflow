import { Router } from "express";
import { currentUser, requireAuth } from "../../middleware/auth";
import { TripModel } from "../../db/models";
import { notFound } from "../../errors";
import { toObjectId } from "../../utils/http";
import type { RoomConfig, WaitingRoom } from "./waitingroom.service";

/**
 * Passenger-facing waiting room.
 *   POST   /waiting-room/:tripId   join the line (or learn you are already admitted); idempotent
 *   GET    /waiting-room/:tripId   poll: your place, or ADMITTED; polling every few seconds keeps your place
 *   DELETE /waiting-room/:tripId   leave the line / give up your admission
 * For a trip without a waiting room every call answers { state: "NOT_REQUIRED" }.
 */
export function waitingRoomRoutes(room: WaitingRoom, jwtSecret: string): Router {
  const r = Router();
  r.use("/waiting-room", requireAuth(jwtSecret));
  const load = async (raw: string): Promise<{ id: string; cfg: RoomConfig }> => {
    const trip = await TripModel.findById(toObjectId(raw, "tripId"), "waitingRoom status").lean();
    if (!trip || trip.status !== "SCHEDULED") throw notFound("Trip");
    return { id: String(trip._id), cfg: trip.waitingRoom ?? { enabled: false, maxActive: 1 } };
  };
  r.post("/waiting-room/:tripId", async (req, res) => {
    const { id, cfg } = await load(String(req.params.tripId));
    res.json(await room.join(id, currentUser(req).id, cfg));
  });
  r.get("/waiting-room/:tripId", async (req, res) => {
    const { id, cfg } = await load(String(req.params.tripId));
    res.json(await room.status(id, currentUser(req).id, cfg));
  });
  r.delete("/waiting-room/:tripId", async (req, res) => {
    const { id, cfg } = await load(String(req.params.tripId));
    await room.leave(id, currentUser(req).id, cfg);
    res.status(204).end();
  });
  return r;
}
