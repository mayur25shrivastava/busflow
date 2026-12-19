/**
 * Micro-benchmark of the search read path against an existing database (e.g. a simulator run's).
 * Usage: tsx src/scripts/bench-search.ts <mongoUrl> <redisUrl> [iterations]
 * Measures a cache MISS (the expensive path): compute from MongoDB plus the Redis held-seat overlay.
 */
import { Redis } from "ioredis";
import mongoose from "mongoose";
import { createLogger } from "@busflow/observability";
import { RouteModel, TripModel } from "../db/models";
import { HoldStore } from "../modules/bookings/hold.store";
import { SearchCache } from "../modules/search/search.cache";
import { SearchService } from "../modules/search/search.service";

async function main() {
  const [mongoUrl, redisUrl, itersArg] = process.argv.slice(2);
  if (!mongoUrl || !redisUrl) throw new Error("usage: bench-search <mongoUrl> <redisUrl> [iterations]");
  const iters = Number(itersArg ?? 200);
  await mongoose.connect(mongoUrl);
  const redis = new Redis(redisUrl);
  const log = createLogger({ service: "bench", level: "silent" });
  const svc = new SearchService(new SearchCache(null, log), new HoldStore(redis), log);
  const noHolds = new SearchService(new SearchCache(null, log), undefined, log);

  const trip = await TripModel.findOne({ status: "SCHEDULED" }).lean();
  if (!trip) throw new Error("no scheduled trip in this database");
  const route = await RouteModel.findById(trip.routeId).lean();
  const stops = route!.stops.map((s) => String(s.stopId));
  const nTrips = await TripModel.countDocuments({ routeId: trip.routeId, status: "SCHEDULED" });
  const date = new Date(trip.departureAt.getTime() + route!.stops[0]!.minutesFromStart * 60_000).toISOString().slice(0, 10);
  const pairs: [string, string][] = [];
  for (let i = 0; i < stops.length; i++) for (let j = i + 1; j < stops.length; j++) pairs.push([stops[i]!, stops[j]!]);

  const time = async (name: string, s: SearchService) => {
    const ms: number[] = [];
    let results = 0;
    for (let i = 0; i < iters; i++) {
      const [from, to] = pairs[i % pairs.length]!;
      const t0 = process.hrtime.bigint();
      const r = await s.searchTrips({ from, to, date, includeSoldOut: true });
      ms.push(Number(process.hrtime.bigint() - t0) / 1e6);
      results = r.results.length;
    }
    ms.sort((a, b) => a - b);
    const q = (p: number) => ms[Math.min(ms.length - 1, Math.floor(p * ms.length))]!.toFixed(1);
    console.log(`${name.padEnd(28)} trips=${nTrips} results=${results} n=${iters}  p50=${q(0.5)}ms p95=${q(0.95)}ms p99=${q(0.99)}ms`);
  };
  await time("with Redis held overlay", svc);
  await time("without held overlay", noHolds);
  await mongoose.disconnect();
  redis.disconnect();
}
main().catch((e) => {
  console.error(e);
  process.exit(1);
});
