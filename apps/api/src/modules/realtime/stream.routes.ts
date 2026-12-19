import { Router } from "express";
import { requireAuth, requireRole } from "../../middleware/auth";
import { toObjectId } from "../../utils/http";
import type { TripStreamHub } from "./hub";

/**
 * GET /stream/trips/:id: Server-Sent Events, public like the seat map itself. Events carry no seat data, only
 * "changed": the client refetches the seat map (see events.ts for why).
 */
export function streamRoutes(hub: TripStreamHub, jwtSecret: string): Router {
  const r = Router();
  r.get("/stream/trips/:id", (req, res) => {
    const tripId = String(toObjectId(String(req.params.id), "trip id"));
    hub.attach(tripId, req, res);
  });
  // Admin only: connection counts reveal load and capacity (was public before Phase 7).
  r.get("/stream/stats", requireAuth(jwtSecret), requireRole("admin"), (_req, res) => {
    res.json(hub.stats());
  });
  return r;
}
