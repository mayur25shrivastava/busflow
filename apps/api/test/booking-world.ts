import { randomBytes } from "node:crypto";
import jwt from "jsonwebtoken";
import { Types } from "mongoose";
import { BookingModel, SeatInventoryModel } from "../src/db/models";
import { buildWebhookEvent } from "../src/modules/payments/mock-gateway";
import { SIGNATURE_HEADER, signPayload } from "../src/modules/payments/signature";
import { bearer, makeBus, makeRoute, makeStops, setup, type Account, type TestContext } from "./helpers";

/**
 * Shared fixture for the booking tests: 5 stops A..E (indexes 0..4), 60 minutes apart, 4
 * segments, prices 100/250/150/1200 paise per segment, 4-seat buses (seat indexes 0..3).
 * Everything goes through the real HTTP API against real MongoDB and Redis.
 */
export const PRICES = [100, 250, 150, 1200];
export const SEGMENTS = 4;

export interface World {
  ctx: TestContext;
  S: string[];
  routeId: string;
  admin: Account;
  op: Account;
  makeTrip(opts?: { hoursAhead?: number }): Promise<{ id: string; departureAt: string }>;
  /** A passenger with a real DB user and token. */
  passenger(label?: string): Promise<Account>;
  hold(user: Account, tripId: string, from: number, to: number, seats: number[], key?: string): ReturnType<ReturnType<TestContext["api"]>["post"]>;
  /** hold() that must succeed (201/200); returns the booking JSON. */
  mustHold(user: Account, tripId: string, from: number, to: number, seats: number[], key?: string): Promise<BookingJson>;
  pay(user: Account, bookingId: string): Promise<{ orderId: string; amount: number }>;
  /** Deliver a signed webhook like the gateway would. */
  webhook(event: object, opts?: { signature?: string }): ReturnType<ReturnType<TestContext["api"]>["post"]>;
  capture(orderId: string, amount: number, extra?: { paymentId?: string; id?: string }): ReturnType<World["webhook"]>;
  booking(id: string): Promise<{ state: string; version: number; refundAmount?: number } & Record<string, unknown>>;
  seatMask(tripId: string, seat: number): Promise<number>;
  close(): Promise<void>;
}

export interface BookingJson {
  id: string;
  state: string;
  seatIndexes: number[];
  amount: number;
  holdExpiresAt: string;
}

export async function buildWorld(overrides: Record<string, string> = {}): Promise<World> {
  const ctx = await setup(overrides);
  const admin = await ctx.loginAs("admin");
  const op = await ctx.loginAs("operator");
  const S = await makeStops(ctx, admin, ["A", "B", "C", "D", "E"], "Bookville");
  const routeId = (
    await makeRoute(ctx, op, S, { stops: S.map((stopId, i) => ({ stopId, distanceKm: i * 10, minutesFromStart: i * 60 })) })
  ).id;
  let busCounter = 0;
  let slot = 0;

  const world: World = {
    ctx,
    S,
    routeId,
    admin,
    op,
    async makeTrip(opts = {}) {
      const bus = await makeBus(ctx, op, `BK-BUS-${randomBytes(3).toString("hex")}-${++busCounter}`, 2, 2);
      // Every trip gets its own bus, so departures never clash; an explicit hoursAhead is exact (refund tiers depend on it).
      const departureAt = new Date(Date.now() + (opts.hoursAhead ?? 120) * 3600_000 + (opts.hoursAhead === undefined ? ++slot * 60_000 : 0)).toISOString();
      const res = await ctx.api().post("/api/v1/trips").set(bearer(op)).send({ routeId, busId: bus.id, departureAt, segmentPrices: PRICES });
      if (res.status !== 201) throw new Error(`makeTrip failed: ${JSON.stringify(res.body)}`);
      return { id: res.body.trip.id as string, departureAt: res.body.trip.departureAt as string };
    },
    passenger: (label = "pax") => ctx.loginAs("passenger", label),
    hold(user, tripId, from, to, seats, key = `key-${randomBytes(8).toString("hex")}`) {
      return ctx
        .api()
        .post("/api/v1/bookings/hold")
        .set(bearer(user))
        .set("Idempotency-Key", key)
        .send({ tripId, from: S[from], to: S[to], seatIndexes: seats });
    },
    async mustHold(user, tripId, from, to, seats, key) {
      const res = await world.hold(user, tripId, from, to, seats, key);
      if (res.status !== 201 && res.status !== 200) throw new Error(`hold failed: ${res.status} ${JSON.stringify(res.body)}`);
      return res.body.booking as BookingJson;
    },
    async pay(user, bookingId) {
      const res = await ctx.api().post(`/api/v1/bookings/${bookingId}/pay`).set(bearer(user));
      if (res.status !== 200) throw new Error(`pay failed: ${res.status} ${JSON.stringify(res.body)}`);
      return { orderId: res.body.payment.orderId, amount: res.body.payment.amount };
    },
    webhook(event, opts = {}) {
      const raw = JSON.stringify(event);
      return ctx
        .api()
        .post("/api/v1/webhooks/payments")
        .set("Content-Type", "application/json")
        .set(SIGNATURE_HEADER, opts.signature ?? signPayload(ctx.config.WEBHOOK_SECRET, raw))
        .send(raw);
    },
    capture(orderId, amount, extra = {}) {
      return world.webhook(buildWebhookEvent({ type: "payment.captured", orderId, amount, ...extra }));
    },
    async booking(id) {
      const b = await BookingModel.findById(id).lean();
      if (!b) throw new Error("no such booking");
      return b as never;
    },
    async seatMask(tripId, seat) {
      const row = await SeatInventoryModel.findOne({ tripId: new Types.ObjectId(tripId), seatIndex: seat }).lean();
      return row!.mask;
    },
    close: () => ctx.close(),
  };
  return world;
}

/** Signed JWT for a user that need not exist in the DB (requireAuth is stateless). Used for load tests. */
export const tokenFor = (secret: string, userId: string) => jwt.sign({ sub: userId, role: "passenger" }, secret, { algorithm: "HS256", expiresIn: 600 });

/**
 * THE invariants every booking test ends with, read straight from the database:
 *  1. no two CONFIRMED bookings overlap on the same seat of a trip;
 *  2. every seat's committed mask equals the OR of its CONFIRMED bookings' masks (no leaked or missing bits).
 */
export async function assertInventoryConsistent(tripId: string, seatCount = 4): Promise<void> {
  const confirmed = await BookingModel.find({ tripId: new Types.ObjectId(tripId), state: "CONFIRMED" }).lean();
  for (let seat = 0; seat < seatCount; seat++) {
    const mine = confirmed.filter((b) => b.seatIndexes.includes(seat));
    let union = 0;
    for (const b of mine) {
      if ((union & b.segMask) !== 0) throw new Error(`DOUBLE BOOKING on seat ${seat}: overlapping CONFIRMED bookings`);
      union |= b.segMask;
    }
    const row = await SeatInventoryModel.findOne({ tripId: new Types.ObjectId(tripId), seatIndex: seat }).lean();
    if (row!.mask !== union) throw new Error(`seat ${seat}: committed mask ${row!.mask} != confirmed bookings ${union}`);
  }
}
