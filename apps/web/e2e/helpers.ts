import { randomBytes } from "node:crypto";
import type { Browser, BrowserContext } from "@playwright/test";
import { E2E } from "../playwright.config";

export interface Tokens { accessToken: string; refreshToken: string }
const rnd = () => randomBytes(4).toString("hex");

async function call<T>(path: string, init: { method?: string; token?: string; body?: unknown; headers?: Record<string, string> } = {}): Promise<T> {
  const res = await fetch(`${E2E.api}${path}`, {
    method: init.method ?? (init.body !== undefined ? "POST" : "GET"),
    headers: { ...(init.body !== undefined ? { "Content-Type": "application/json" } : {}), ...(init.token ? { Authorization: `Bearer ${init.token}` } : {}), ...(init.headers ?? {}) },
    ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${init.method ?? "GET"} ${path} -> ${res.status} ${text}`);
  return (text ? JSON.parse(text) : undefined) as T;
}

let operatorToken: Promise<string> | undefined;
/** One operator for the whole run, created through the admin API (the same path a real deployment uses). */
export function operator(): Promise<string> {
  operatorToken ??= (async () => {
    const admin = await call<Tokens>("/auth/login", { body: { email: E2E.adminEmail, password: E2E.adminPassword } });
    const email = `op-${rnd()}@e2e.busflow.dev`;
    await call("/admin/operators", { token: admin.accessToken, body: { email, password: "operator-pass-123", name: "E2E Operator", companyName: "E2E Travels" } });
    return (await call<Tokens>("/auth/login", { body: { email, password: "operator-pass-123" } })).accessToken;
  })();
  return operatorToken;
}

export interface Fixture {
  tripId: string;
  from: string;
  to: string;
  fromLabel: string;
  toLabel: string;
  seats: number;
  operatorToken: string;
}

/** A fresh two-stop route, a bus and a trip departing tomorrow 10:00 IST. */
export async function createTrip(opts: { rows?: number; cols?: number; waitingRoom?: { maxActive: number } } = {}): Promise<Fixture> {
  const token = await operator();
  const tag = rnd();
  const mkStop = (n: string) => call<{ stop: { id: string; name: string; city: string } }>("/stops", { token, body: { name: `E2E ${n}${tag}`, city: `City${tag}` } });
  const [a, b] = await Promise.all([mkStop("A"), mkStop("B")]);
  const route = await call<{ route: { id: string } }>("/routes", {
    token,
    body: { name: `E2E ${tag}`, stops: [{ stopId: a.stop.id, distanceKm: 0, minutesFromStart: 0 }, { stopId: b.stop.id, distanceKm: 120, minutesFromStart: 150 }] },
  });
  const rows = opts.rows ?? 3;
  const cols = opts.cols ?? 4;
  const bus = await call<{ bus: { id: string } }>("/buses", { token, body: { regNo: `E2E${tag.toUpperCase()}`, rows, cols } });
  const tomorrow = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(new Date(Date.now() + 86_400_000));
  const trip = await call<{ trip: { id: string } }>("/trips", {
    token,
    body: { routeId: route.route.id, busId: bus.bus.id, departureAt: new Date(`${tomorrow}T10:00:00+05:30`).toISOString(), segmentPrices: [50000] },
  });
  if (opts.waitingRoom) await call(`/trips/${trip.trip.id}/waiting-room`, { token, method: "PUT", body: { enabled: true, maxActive: opts.waitingRoom.maxActive } });
  return {
    tripId: trip.trip.id,
    from: a.stop.id,
    to: b.stop.id,
    fromLabel: `${a.stop.name}, ${a.stop.city}`,
    toLabel: `${b.stop.name}, ${b.stop.city}`,
    seats: rows * cols,
    operatorToken: token,
  };
}

export async function registerUser(label = "pax"): Promise<{ email: string; password: string; name: string; tokens: Tokens }> {
  const email = `${label}-${rnd()}@e2e.busflow.dev`;
  const password = "passenger-pass-123";
  const name = `${label} ${rnd()}`;
  const tokens = await call<Tokens>("/auth/register", { body: { email, password, name } });
  return { email, password, name, tokens };
}

/** Start a browser context already signed in (what a returning user's stored session looks like). */
export async function signedInContext(browser: Browser, tokens: Tokens): Promise<BrowserContext> {
  const ctx = await browser.newContext();
  await ctx.addInitScript((t) => localStorage.setItem("busflow.tokens", JSON.stringify(t)), tokens);
  return ctx;
}

export const tripUrl = (f: Fixture) => `/trips/${f.tripId}?from=${f.from}&to=${f.to}`;

/** Direct API helpers for the "other people" in a scenario. */
export const apiAs = (tokens: Tokens) => ({
  hold: (f: Fixture, seatIndexes: number[], key = `e2e-${rnd()}-${rnd()}`) =>
    call<{ booking: { id: string } }>("/bookings/hold", { token: tokens.accessToken, headers: { "Idempotency-Key": key }, body: { tripId: f.tripId, from: f.from, to: f.to, seatIndexes } }),
  cancel: (bookingId: string) => call(`/bookings/${bookingId}/cancel`, { token: tokens.accessToken, method: "POST" }),
});
