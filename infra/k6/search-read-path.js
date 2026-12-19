// The read path alone: search + seat map at a fixed arrival rate. Run it twice, with and without the search cache
// (SEARCH_CACHE_TTL_SECONDS=0 on the API), to see what the cache buys.
//
//   k6 run -e RATE=100 -e DURATION=1m infra/k6/search-read-path.js
import http from "k6/http";
import { BASE, buildWorld } from "./lib.js";

export const options = {
  setupTimeout: "5m",
  scenarios: { reads: { executor: "constant-arrival-rate", rate: Number(__ENV.RATE || 100), timeUnit: "1s", duration: __ENV.DURATION || "1m", preAllocatedVUs: 100, maxVUs: 2000 } },
  thresholds: { http_req_failed: ["rate<0.01"], "http_req_duration{name:search}": ["p(95)<300"], dropped_iterations: ["count<1"] },
};

export function setup() {
  return buildWorld({ trips: 20, stops: 5, rows: 10, cols: 4, users: 1 });
}

export default function (w) {
  const from = Math.floor(Math.random() * 4);
  const to = from + 1 + Math.floor(Math.random() * (4 - from));
  http.get(`${BASE}/search/trips?from=${w.stopIds[from]}&to=${w.stopIds[to]}&date=${w.date}`, { tags: { name: "search" } });
  http.get(`${BASE}/search/trips/${w.trips[Math.floor(Math.random() * w.trips.length)].id}/seat-map?from=${w.stopIds[from]}&to=${w.stopIds[to]}`, { tags: { name: "seatmap" } });
}
