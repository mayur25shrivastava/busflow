import { Router } from "express";
import { searchTripsQuerySchema, seatMapQuerySchema } from "@busflow/shared";
import type { SearchService } from "./search.service";

/**
 * Passenger-facing and public: browsing needs no account. (Rate limiting for these endpoints
 * arrives in Phase 5; until then they are unthrottled.)
 */
export function searchRoutes(search: SearchService): Router {
  const r = Router();

  r.get("/search/trips", async (req, res) => {
    const query = searchTripsQuerySchema.parse(req.query);
    const { results, cache } = await search.searchTrips(query);
    res.setHeader("X-Cache", cache);
    res.json({ items: results, total: results.length, query: { from: query.from, to: query.to, date: query.date } });
  });

  r.get("/search/trips/:id/seat-map", async (req, res) => {
    const query = seatMapQuerySchema.parse(req.query);
    res.json({ seatMap: await search.seatMap(String(req.params.id), query) });
  });

  return r;
}
