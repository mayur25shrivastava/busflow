// Full funnel at a fixed ARRIVAL RATE (open model: k6's constant-arrival-rate executor, see ADR 0018):
// search -> seat map -> hold -> pay -> poll until confirmed.
//
//   k6 run -e RATE=20 -e DURATION=2m -e USERS=2000 infra/k6/booking-flow.js
//
// Checks that matter more than latency: no 5xx, and every "hold" is 201 or an expected 409 (never 500).
import http from "k6/http";
import { sleep } from "k6";
import { Counter, Trend } from "k6/metrics";
import { BASE, auth, buildWorld, okOr, pay, post } from "./lib.js";

const RATE = Number(__ENV.RATE || 20);
const DURATION = __ENV.DURATION || "2m";
const USERS = Number(__ENV.USERS || 2000);

const confirmed = new Counter("bookings_confirmed");
const conflicts = new Counter("seat_conflicts");
const payToConfirmed = new Trend("pay_to_confirmed_ms", true);

export const options = {
  setupTimeout: "10m",
  scenarios: {
    funnel: {
      executor: "constant-arrival-rate", // open model: arrivals do not wait for earlier iterations
      rate: RATE,
      timeUnit: "1s",
      duration: DURATION,
      preAllocatedVUs: 200,
      maxVUs: 5000,
    },
  },
  thresholds: {
    http_req_failed: ["rate<0.01"],
    "http_req_duration{name:hold}": ["p(95)<500", "p(99)<1500"],
    "http_req_duration{name:search}": ["p(95)<500"],
    dropped_iterations: ["count<1"], // k6 itself could not start arrivals on time: the generator is the bottleneck
  },
};

export function setup() {
  return buildWorld({ trips: 20, stops: 5, rows: 10, cols: 4, users: USERS });
}

export default function (w) {
  const token = w.tokens[(__ITER + __VU * 7919) % w.tokens.length];
  const trip = w.trips[Math.floor(Math.random() ** 2 * w.trips.length)]; // skewed towards the first trips
  const from = Math.floor(Math.random() * 4);
  const to = from + 1 + Math.floor(Math.random() * (4 - from));
  const f = w.stopIds[from];
  const t = w.stopIds[to];

  http.get(`${BASE}/search/trips?from=${f}&to=${t}&date=${w.date}`, { tags: { name: "search" } });
  sleep(0.2);
  const map = http.get(`${BASE}/search/trips/${trip.id}/seat-map?from=${f}&to=${t}`, { tags: { name: "seatmap" } });
  const free = (map.json("seatMap.seats") || []).filter((s) => s.state === "free").map((s) => s.seatIndex);
  if (free.length === 0 || Math.random() > 0.6) return;

  const seat = free[Math.floor(Math.random() * free.length)];
  const hold = post("/bookings/hold", { tripId: trip.id, from: f, to: t, seatIndexes: [seat] }, { ...auth(token, { "Idempotency-Key": `k6-${__VU}-${__ITER}-${Date.now()}` }), tags: { name: "hold" } });
  okOr(hold, "hold is 201 or an expected 409", [201, 409]);
  if (hold.status === 409) {
    conflicts.add(1);
    return;
  }
  if (hold.status !== 201) return;
  const booking = hold.json("booking");
  const order = http.post(`${BASE}/bookings/${booking.id}/pay`, "{}", { ...auth(token), tags: { name: "pay" } });
  if (order.status !== 200) return;
  const paidAt = Date.now();
  pay(token, order.json("payment.orderId"), order.json("payment.amount"));
  for (let i = 0; i < 25; i++) {
    sleep(0.4);
    const b = http.get(`${BASE}/bookings/${booking.id}`, { ...auth(token), tags: { name: "poll" } });
    if (b.json("booking.state") === "CONFIRMED") {
      confirmed.add(1);
      payToConfirmed.add(Date.now() - paidAt);
      break;
    }
  }
}
