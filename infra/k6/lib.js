// Shared helpers for the k6 scripts. k6 runs plain ES modules in its own runtime (no Node, no npm).
import http from "k6/http";
import { check, fail } from "k6";

export const BASE = __ENV.BASE_URL || "http://localhost:4000/api/v1";
export const GATEWAY = __ENV.GATEWAY_URL || ""; // set to use the standalone mock gateway; otherwise the dev /dev/mock-gateway/pay route
export const ADMIN_EMAIL = __ENV.ADMIN_EMAIL || "admin@busflow.dev";
export const ADMIN_PASSWORD = __ENV.ADMIN_PASSWORD || "change-me-admin-password";

export const json = { headers: { "Content-Type": "application/json" } };
export const auth = (token, extra = {}) => ({ headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}`, ...extra } });

export function post(path, body, params = json) {
  return http.post(`${BASE}${path}`, JSON.stringify(body), params);
}

function must(res, label) {
  if (res.status < 200 || res.status >= 300) fail(`setup: ${label} -> ${res.status} ${res.body}`);
  return res.json();
}

/**
 * Builds a corridor of `stops` stops, `trips` trips (one bus each) departing tomorrow, and registers `users` passengers.
 * Runs once in setup(): k6 hands the returned object to every VU.
 */
export function buildWorld({ trips, stops, rows, cols, users }) {
  const tag = Math.random().toString(16).slice(2, 8);
  const admin = must(post("/auth/login", { email: ADMIN_EMAIL, password: ADMIN_PASSWORD }), "admin login");
  const opEmail = `op-${tag}@k6.busflow.dev`;
  must(post("/admin/operators", { email: opEmail, password: "operator-pass-123", name: "k6 Operator", companyName: "k6 Travels" }, auth(admin.accessToken)), "operator");
  const op = must(post("/auth/login", { email: opEmail, password: "operator-pass-123" }), "operator login");
  const stopIds = [];
  for (let i = 0; i < stops; i++) stopIds.push(must(post("/stops", { name: `k6 Stop ${i}-${tag}`, city: `K6City${tag}` }, auth(op.accessToken)), "stop").stop.id);
  const route = must(post("/routes", { name: `k6 corridor ${tag}`, stops: stopIds.map((s, i) => ({ stopId: s, distanceKm: i * 50, minutesFromStart: i * 60 })) }, auth(op.accessToken)), "route").route.id;
  const tomorrow = new Date(Date.now() + 86400000).toISOString().slice(0, 10);
  const tripList = [];
  for (let i = 0; i < trips; i++) {
    const bus = must(post("/buses", { regNo: `K6${tag.toUpperCase()}${i}`, rows, cols }, auth(op.accessToken)), "bus").bus.id;
    const dep = new Date(`${tomorrow}T${String(6 + (i % 14)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}:00+05:30`).toISOString();
    const trip = must(post("/trips", { routeId: route, busId: bus, departureAt: dep, segmentPrices: stopIds.slice(1).map((_, k) => 10000 + 2500 * k) }, auth(op.accessToken)), "trip").trip;
    tripList.push({ id: trip.id, seats: rows * cols });
  }
  const tokens = [];
  for (let i = 0; i < users; i++) {
    const r = must(post("/auth/register", { email: `u${i}-${tag}@k6.busflow.dev`, password: "passenger-pass-123", name: `k6 User ${i}` }), "register");
    tokens.push(r.accessToken);
  }
  return { stopIds, trips: tripList, tokens, date: tomorrow };
}

/** The customer "pays": the standalone gateway if GATEWAY_URL is set, else the dev route that feeds the webhook handler directly. */
export function pay(token, orderId, amount) {
  if (GATEWAY) return http.post(`${GATEWAY}/checkout/${orderId}/pay`, JSON.stringify({ outcome: "captured" }), json);
  return post("/dev/mock-gateway/pay", { orderId, amount }, auth(token));
}

export const okOr = (res, name, codes) => check(res, { [name]: (r) => codes.includes(r.status) });
