import type { Api } from "./client";
import type { World } from "./fixtures";
import type { Metrics } from "./metrics";
import { between, seededRng, sleep, type Rng } from "../rng";

/**
 * USER JOURNEYS (the "virtual user" behaviour). One session = one passenger doing one thing.
 * The funnel mirrors real booking sites: most people search, fewer open a seat map, fewer still
 * hold seats, fewer pay; a few cancel; people who find the bus sold out may join the waitlist.
 * Every probability is configurable (Mix), because "what mix?" is the first question about any load test.
 */
export interface Mix {
  /** Of sessions that searched: fraction that look at a seat map and try to hold seats. */
  pHold: number;
  /** Of holds: fraction that pick seats WITHOUT looking (stale page / bots): guarantees seat conflicts. */
  pBlind: number;
  /** Of successful holds: fraction that go on to pay. */
  pPay: number;
  /** Of holds that do not pay: fraction that release explicitly (the rest just abandon and let the hold expire). */
  pRelease: number;
  /** Of confirmed bookings: fraction that cancel. */
  pCancel: number;
  /** Of users who meet a sold-out bus (or lose a seat race): fraction that join the waitlist. */
  pWaitlist: number;
  /** Of waitlist offers: fraction that pay. */
  pPayOffer: number;
  /** Of holds: fraction that retry the SAME request with the SAME Idempotency-Key (a double-click / network retry). */
  pRetryHold: number;
  /** Zipf exponent for trip popularity (0 = uniform; ~1.1 = a few hot trips take most of the traffic). */
  skew: number;
  /** Think time between steps, uniform in [min, max] ms. */
  thinkMs: [number, number];
  /** Most seats in one booking (weighted towards 1-2). */
  maxSeats: number;
  /** Give up waiting for a payment to confirm / an offer to arrive / admission, in seconds. */
  confirmTimeoutS: number;
  waitlistWaitS: number;
  waitingRoomWaitS: number;
}

export const DEFAULT_MIX: Mix = {
  pHold: 0.55, pBlind: 0.15, pPay: 0.7, pRelease: 0.3, pCancel: 0.12, pWaitlist: 0.5, pPayOffer: 0.8, pRetryHold: 0.04,
  skew: 1.0, thinkMs: [50, 400], maxSeats: 3, confirmTimeoutS: 20, waitlistWaitS: 30, waitingRoomWaitS: 30,
};

export interface Env {
  api: Api;
  gateway: Api;
  world: World;
  metrics: Metrics;
  mix: Mix;
  /** Booking departs tomorrow IST (the date the search endpoint needs). */
  date: string;
  seed: number;
  /** Divide every think time by this (1 = real time; tests use bigger numbers). */
  timeScale: number;
}

const TERMINAL_FOR_POLL = new Set(["CONFIRMED", "CANCELLED", "REFUNDED"]);

export class Zipf {
  private readonly cdf: number[];
  constructor(n: number, s: number) {
    const w = Array.from({ length: n }, (_, i) => 1 / (i + 1) ** s);
    const total = w.reduce((a, b) => a + b, 0);
    let acc = 0;
    this.cdf = w.map((x) => (acc += x / total));
  }
  pick(rng: Rng): number {
    const u = rng();
    const i = this.cdf.findIndex((c) => u <= c);
    return i === -1 ? this.cdf.length - 1 : i;
  }
}

interface Booking { id: string; state: string; seatIndexes: number[] }

/** Runs one passenger session. Never throws: failures are counted, because a crashed VU would silently shrink the load. */
export async function runSession(env: Env, userIndex: number, sessionNo: number, zipf: Zipf, intendedStartMs: number): Promise<void> {
  const rng = seededRng(env.seed * 1_000_003 + sessionNo);
  const { metrics: m } = env;
  m.inflightSessions++;
  try {
    await journey(env, userIndex, sessionNo, zipf, rng, intendedStartMs);
  } catch (err) {
    m.inc("session_crashed");
    m.event("bug", `session ${sessionNo} crashed: ${(err as Error).message}`);
  } finally {
    m.inflightSessions--;
    m.inc("sessions_done");
  }
}

async function journey(env: Env, userIndex: number, sessionNo: number, zipf: Zipf, rng: Rng, intendedStartMs: number): Promise<void> {
  const { api, world, metrics: m, mix } = env;
  const user = world.users[userIndex % world.users.length]!;
  const think = () => sleep(between(rng, mix.thinkMs[0], mix.thinkMs[1]) / env.timeScale);

  const trip = world.trips[zipf.pick(rng)]!;
  // Mostly short hops, sometimes long ones: a rider boards at stop i and leaves at stop j > i.
  const from = Math.floor(rng() * (trip.segments));
  const hop = 1 + Math.min(trip.segments - from - 1, Math.floor(-Math.log(1 - rng()) * 1.2));
  const to = from + hop;
  const fromStop = world.stops[from]!.id;
  const toStop = world.stops[to]!.id;

  // 1. search (the first request of the session is measured from its scheduled arrival: coordinated omission)
  await api.call({ op: "search", path: `/search/trips?from=${fromStop}&to=${toStop}&date=${env.date}`, intendedStartMs });
  m.inc("sessions_searched");
  if (rng() >= mix.pHold) return; // just browsing
  await think();

  // 2. pick seats and hold (retry once on a lost race, like a person would)
  let booking: Booking | undefined;
  let soldOut = false;
  for (let attempt = 0; attempt < 2 && !booking; attempt++) {
    const map = await api.call<{ seatMap: { seats: { seatIndex: number; state: string }[]; waitingRoom: boolean } }>({ op: "seatmap", path: `/search/trips/${trip.id}/seat-map?from=${fromStop}&to=${toStop}` });
    if (map.status !== 200) return;
    const seats = map.json.seatMap.seats;
    const free = seats.filter((s) => s.state === "free").map((s) => s.seatIndex);
    const blind = rng() < mix.pBlind;
    if (free.length === 0 && !blind) {
      soldOut = true;
      break;
    }
    const want = Math.min(1 + (rng() < 0.4 ? 1 : 0) + (rng() < 0.1 ? Math.floor(rng() * (mix.maxSeats - 1)) : 0), mix.maxSeats);
    const pool = blind ? seats.map((s) => s.seatIndex) : free;
    const seatIndexes = shuffle(pool, rng).slice(0, Math.min(want, pool.length));
    await think();

    const key = `sim-${userIndex}-${sessionNo}-${attempt}`;
    let held = await hold(env, user.token, { tripId: trip.id, from: fromStop, to: toStop, seatIndexes }, key);
    if (held === "waiting_room") {
      if (!(await enterWaitingRoom(env, user.token, trip.id, rng))) return;
      held = await hold(env, user.token, { tripId: trip.id, from: fromStop, to: toStop, seatIndexes }, key);
    }
    if (typeof held === "object") {
      booking = held;
      m.inc("holds_ok");
      if (rng() < mix.pRetryHold) await idempotentReplay(env, user.token, { tripId: trip.id, from: fromStop, to: toStop, seatIndexes }, key, held.id);
    } else if (held === "conflict") {
      m.inc("hold_conflicts");
      soldOut = true; // lost the race; if the retry also fails they consider the bus full
    } else {
      return; // rate limited or an error (already counted): the user gives up
    }
  }

  if (!booking) {
    if (soldOut && rng() < mix.pWaitlist) await waitlistFlow(env, user.token, trip.id, fromStop, toStop, rng, think);
    return;
  }

  // 3. pay, release, or walk away
  await think();
  if (rng() < mix.pPay) {
    const confirmed = await payFlow(env, user.token, booking.id);
    if (confirmed && rng() < mix.pCancel) {
      await think();
      const res = await api.call<{ refund: { amount: number } | null }>({ op: "cancel", path: `/bookings/${booking.id}/cancel`, method: "POST", body: {}, token: user.token });
      if (res.status === 200) {
        m.inc("cancels");
        m.inc("refund_paise_promised", res.json.refund?.amount ?? 0);
      }
    }
  } else if (rng() < mix.pRelease) {
    const res = await api.call({ op: "cancel", path: `/bookings/${booking.id}/cancel`, method: "POST", body: {}, token: user.token });
    if (res.status === 200) m.inc("releases");
  } else {
    m.inc("abandoned_holds"); // the hold just expires; the worker frees the seats
  }
}

async function hold(env: Env, token: string, body: object, key: string): Promise<Booking | "conflict" | "waiting_room" | "other"> {
  const r = await env.api.call<{ booking: Booking }>({ op: "hold", path: "/bookings/hold", token, body, headers: { "idempotency-key": key } });
  if (r.status === 201 || r.status === 200) return r.json.booking;
  if (r.status === 409 && r.code === "SEATS_UNAVAILABLE") return "conflict";
  if (r.status === 403 && r.code === "WAITING_ROOM_REQUIRED") return "waiting_room";
  if (r.status === 429) env.metrics.inc("rate_limited");
  return "other";
}

/** Resend the identical hold: the API must answer with the SAME booking (Idempotent-Replayed), never a second hold. */
async function idempotentReplay(env: Env, token: string, body: object, key: string, bookingId: string): Promise<void> {
  const r = await env.api.call<{ booking: Booking }>({ op: "hold_replay", path: "/bookings/hold", token, body, headers: { "idempotency-key": key } });
  if (r.status !== 200 && r.status !== 201) return; // no answer (timeout during chaos / overload): nothing to judge
  env.metrics.inc("idempotent_replays");
  if (r.status === 200 && r.json.booking?.id === bookingId) env.metrics.inc("idempotent_replays_correct");
  else {
    env.metrics.inc("idempotency_violations");
    env.metrics.event("bug", `idempotent replay returned booking ${r.json.booking?.id} instead of ${bookingId}`);
  }
}

async function enterWaitingRoom(env: Env, token: string, tripId: string, rng: Rng): Promise<boolean> {
  const { api, metrics: m } = env;
  m.inc("waiting_room_joined");
  const deadline = Date.now() + (env.mix.waitingRoomWaitS * 1000) / env.timeScale;
  let r = await api.call<{ state: string }>({ op: "waiting_room", path: `/waiting-room/${tripId}`, method: "POST", body: {}, token });
  while (r.status === 200 && r.json.state === "WAITING" && Date.now() < deadline) {
    await sleep(between(rng, 800, 1500) / env.timeScale); // polling keeps the place in line
    r = await api.call<{ state: string }>({ op: "waiting_room", path: `/waiting-room/${tripId}`, token });
  }
  if (r.status === 200 && (r.json.state === "ADMITTED" || r.json.state === "NOT_REQUIRED")) {
    m.inc("waiting_room_admitted");
    return true;
  }
  m.inc("waiting_room_gave_up");
  await api.call({ op: "waiting_room", path: `/waiting-room/${tripId}`, method: "DELETE", token });
  return false;
}

/** Start payment, "pay" at the gateway, then wait for the webhook to confirm the booking. Returns true if CONFIRMED. */
async function payFlow(env: Env, token: string, bookingId: string): Promise<boolean> {
  const { api, gateway, metrics: m } = env;
  let pay = await api.call<{ payment: { orderId: string } }>({ op: "pay", path: `/bookings/${bookingId}/pay`, method: "POST", body: {}, token });
  if (pay.status === 503) {
    await sleep(500 / env.timeScale); // the gateway was unavailable: the seats stay held, so a user retries
    pay = await api.call<{ payment: { orderId: string } }>({ op: "pay", path: `/bookings/${bookingId}/pay`, method: "POST", body: {}, token });
  }
  if (pay.status !== 200) return false;
  const paidAt = Date.now();
  // The customer's browser talking to the gateway: not our system, so it is not measured as ours.
  await gateway.call({ op: "checkout", path: `/checkout/${pay.json.payment.orderId}/pay`, method: "POST", body: { outcome: "captured" }, measure: false });
  const deadline = paidAt + (env.mix.confirmTimeoutS * 1000) / env.timeScale;
  let state = "PAYMENT_PENDING";
  while (Date.now() < deadline) {
    await sleep(400 / env.timeScale);
    const r = await api.call<{ booking: Booking }>({ op: "poll_booking", path: `/bookings/${bookingId}`, token });
    if (r.status === 200) state = r.json.booking.state;
    if (TERMINAL_FOR_POLL.has(state)) break;
  }
  if (state === "CONFIRMED") {
    m.inc("bookings_confirmed");
    m.observe("pay_to_confirmed", Date.now() - paidAt);
    return true;
  }
  m.inc(state === "EXPIRED" || state === "PAYMENT_PENDING" ? "pay_unconfirmed" : "pay_other");
  return false;
}

async function waitlistFlow(env: Env, token: string, tripId: string, from: string, to: string, rng: Rng, think: () => Promise<void>): Promise<void> {
  const { api, metrics: m, mix } = env;
  await think();
  const joined = await api.call<{ entry: { id: string } }>({ op: "waitlist_join", path: "/waitlist", token, body: { tripId, from, to, seatCount: 1 } });
  if (joined.status !== 201) return;
  m.inc("waitlist_joined");
  const deadline = Date.now() + (mix.waitlistWaitS * 1000) / env.timeScale;
  while (Date.now() < deadline) {
    await sleep(between(rng, 2500, 3500) / env.timeScale);
    const r = await api.call<{ items: { id: string; state: string; offeredBookingId: string | null }[] }>({ op: "waitlist_poll", path: "/waitlist", token });
    const mine = r.json.items?.find((e) => e.id === joined.json.entry.id);
    if (mine?.state === "OFFERED" && mine.offeredBookingId) {
      m.inc("waitlist_offers");
      if (rng() < mix.pPayOffer && (await payFlow(env, token, mine.offeredBookingId))) m.inc("promotions");
      return;
    }
    if (mine && mine.state !== "WAITING") return;
  }
  await api.call({ op: "waitlist_leave", path: `/waitlist/${joined.json.entry.id}`, method: "DELETE", token });
  m.inc("waitlist_gave_up");
}

function shuffle<T>(xs: T[], rng: Rng): T[] {
  const a = xs.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [a[i], a[j]] = [a[j]!, a[i]!];
  }
  return a;
}
