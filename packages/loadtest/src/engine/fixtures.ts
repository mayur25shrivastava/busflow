import { randomBytes } from "node:crypto";
import { Api } from "./client";
import { Metrics } from "./metrics";

/** Everything the run needs, created through the public API (the same path a real deployment uses). */
export interface World {
  stops: { id: string; name: string; city: string }[];
  trips: { id: string; seatCount: number; segments: number }[];
  operatorToken: string;
  users: { email: string; token: string }[];
}

export interface WorldSpec {
  adminEmail: string;
  adminPassword: string;
  trips: number;
  stops: number;
  rows: number;
  cols: number;
  users: number;
  /** Trips with a virtual waiting room (the hottest ones). */
  waitingRoomTrips?: number;
  waitingRoomMaxActive?: number;
  log?: (m: string) => void;
}

const rnd = () => randomBytes(4).toString("hex");

async function must<T>(label: string, p: Promise<{ status: number; json: T; code: string | undefined }>): Promise<T> {
  const r = await p;
  if (r.status < 200 || r.status >= 300) throw new Error(`setup failed: ${label} -> ${r.status} ${r.code ?? ""} ${JSON.stringify(r.json)}`);
  return r.json;
}

/** Run `fn` over `items` with at most `limit` in flight. */
export async function pool<T>(items: T[], limit: number, fn: (item: T, i: number) => Promise<void>): Promise<void> {
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        await fn(items[i]!, i);
      }
    }),
  );
}

export async function buildWorld(baseUrl: string, spec: WorldSpec): Promise<World> {
  const metrics = new Metrics(); // setup traffic is not part of the measured run
  const api = new Api(baseUrl, metrics, 60_000);
  const log = spec.log ?? (() => undefined);
  const call = <T>(label: string, o: Parameters<Api["call"]>[0]) => must<T>(label, api.call<T>({ ...o, measure: false }));
  const tag = rnd();

  const admin = await call<{ accessToken: string }>("admin login", { op: "setup", path: "/auth/login", body: { email: spec.adminEmail, password: spec.adminPassword } });
  const opEmail = `op-${tag}@sim.busflow.dev`;
  await call("create operator", { op: "setup", path: "/admin/operators", token: admin.accessToken, body: { email: opEmail, password: "operator-pass-123", name: "Sim Operator", companyName: "Sim Travels" } });
  const operatorToken = (await call<{ accessToken: string }>("operator login", { op: "setup", path: "/auth/login", body: { email: opEmail, password: "operator-pass-123" } })).accessToken;

  // A corridor of N stops, 60 minutes apart: N-1 segments, so passengers choose many different, overlapping ranges.
  const stops: World["stops"] = [];
  for (let i = 0; i < spec.stops; i++) {
    const { stop } = await call<{ stop: { id: string; name: string; city: string } }>("stop", { op: "setup", path: "/stops", token: operatorToken, body: { name: `Sim Stop ${i}-${tag}`, city: `SimCity${tag}` } });
    stops.push(stop);
  }
  const { route } = await call<{ route: { id: string } }>("route", {
    op: "setup",
    path: "/routes",
    token: operatorToken,
    body: { name: `Sim corridor ${tag}`, stops: stops.map((s, i) => ({ stopId: s.id, distanceKm: i * 50, minutesFromStart: i * 60 })) },
  });

  // Departures start tomorrow so every run has boardable trips whatever time it is; one bus per trip (a bus cannot depart twice at one instant).
  const tomorrow = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(new Date(Date.now() + 86_400_000));
  const trips: World["trips"] = [];
  await pool(Array.from({ length: spec.trips }, (_, i) => i), 8, async (i) => {
    const { bus } = await call<{ bus: { id: string } }>("bus", { op: "setup", path: "/buses", token: operatorToken, body: { regNo: `SIM${tag.toUpperCase()}${i}`, rows: spec.rows, cols: spec.cols } });
    const hour = String(6 + (i % 14)).padStart(2, "0");
    const { trip } = await call<{ trip: { id: string } }>("trip", {
      op: "setup",
      path: "/trips",
      token: operatorToken,
      body: { routeId: route.id, busId: bus.id, departureAt: new Date(`${tomorrow}T${hour}:${String((i * 7) % 60).padStart(2, "0")}:00+05:30`).toISOString(), segmentPrices: Array.from({ length: spec.stops - 1 }, (_, k) => 10_000 + 2_500 * k) },
    });
    trips[i] = { id: trip.id, seatCount: spec.rows * spec.cols, segments: spec.stops - 1 };
  });
  for (let i = 0; i < (spec.waitingRoomTrips ?? 0); i++) {
    await call("waiting room", { op: "setup", path: `/trips/${trips[i]!.id}/waiting-room`, method: "PUT", token: operatorToken, body: { enabled: true, maxActive: spec.waitingRoomMaxActive ?? 50 } });
  }

  log(`registering ${spec.users} passengers...`);
  const users: World["users"] = new Array(spec.users);
  await pool(Array.from({ length: spec.users }, (_, i) => i), 48, async (i) => {
    const email = `u${i}-${tag}@sim.busflow.dev`;
    const out = await call<{ accessToken: string }>("register", { op: "setup", path: "/auth/register", body: { email, password: "passenger-pass-123", name: `Sim User ${i}` } });
    users[i] = { email, token: out.accessToken };
  });
  return { stops, trips, operatorToken, users };
}
