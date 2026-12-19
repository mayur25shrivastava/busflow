// The concurrency story in one script: many users race for the SAME few seats on ONE trip.
// Correct behaviour: for every seat exactly one hold wins (201) and the rest get 409 SEATS_UNAVAILABLE; never a 500,
// never two winners. The winner count can be checked afterwards with `pnpm sim check` (invariant I1/I4).
//
//   k6 run -e VUS=200 -e DURATION=30s infra/k6/hold-contention.js
import { Counter } from "k6/metrics";
import { check } from "k6";
import { auth, buildWorld, post } from "./lib.js";

const winners = new Counter("hold_winners");
const losers = new Counter("hold_conflicts");

export const options = {
  setupTimeout: "5m",
  scenarios: { race: { executor: "constant-vus", vus: Number(__ENV.VUS || 200), duration: __ENV.DURATION || "30s" } },
  thresholds: {
    "checks{check:no 5xx}": ["rate==1"], // a 500 here would mean the lock-free seat protocol broke under pressure
    hold_winners: [`count<=${Number(__ENV.SEATS || 8)}`], // never more winners than seats for this segment range
  },
};

export function setup() {
  const seats = Number(__ENV.SEATS || 8);
  const w = buildWorld({ trips: 1, stops: 3, rows: seats / 2, cols: 2, users: Number(__ENV.VUS || 200) });
  return w;
}

export default function (w) {
  const token = w.tokens[(__VU - 1) % w.tokens.length];
  const seat = Math.floor(Math.random() * w.trips[0].seats);
  const res = post("/bookings/hold", { tripId: w.trips[0].id, from: w.stopIds[0], to: w.stopIds[2], seatIndexes: [seat] }, auth(token, { "Idempotency-Key": `k6-${__VU}-${__ITER}-${Date.now()}` }));
  check(res, { "no 5xx": (r) => r.status < 500 });
  if (res.status === 201) winners.add(1);
  else if (res.status === 409) losers.add(1);
}
