import type { Redis } from "ioredis";
import { ObjectId, type Db } from "mongodb";
import type { GatewayLedger, HoldRow, Snapshot } from "./types";

/**
 * Reads the durable state straight from MongoDB and Redis (raw collections, not the API's models:
 * the checker must not share code with the thing it is checking) plus the gateway's own ledger.
 * Collection names are Mongoose's defaults for the API's models.
 */
export interface SnapshotSources {
  db: Db;
  redis: Redis;
  /** Fetches the payment provider's ledger (see gateway/server.ts GET /ledger). */
  fetchLedger: () => Promise<GatewayLedger & { undelivered: number }>;
  queueName?: string;
  /** Restrict to these trips (the simulator's own); default is every trip in the database. */
  tripIds?: string[];
}

const hex = (id: unknown): string => String(id);

export async function loadSnapshot(src: SnapshotSources): Promise<Snapshot> {
  const { db, redis } = src;
  const queue = src.queueName ?? "busflow";
  const tripFilter = src.tripIds ? { _id: { $in: src.tripIds.map((id) => new ObjectId(id)) } } : {};
  const trips = await db.collection("trips").find(tripFilter, { projection: { segmentCount: 1, seatCount: 1 } }).toArray();
  const tripOids = trips.map((t) => t._id);
  const byTrip = { tripId: { $in: tripOids } };

  const [seats, bookings, waitlist, outboxPending] = await Promise.all([
    db.collection("seatinventories").find(byTrip, { projection: { tripId: 1, seatIndex: 1, mask: 1 } }).toArray(),
    db
      .collection("bookings")
      .find(byTrip, { projection: { tripId: 1, state: 1, segMask: 1, seatIndexes: 1, amount: 1, version: 1, refundAmount: 1, history: 1 } })
      .toArray(),
    db.collection("waitlistentries").find(byTrip, { projection: { state: 1, offeredBookingId: 1 } }).toArray(),
    db.collection("outboxes").countDocuments({ status: "PENDING" }),
  ]);
  const bookingIds = bookings.map((b) => b._id);
  const payments = await db
    .collection("payments")
    .find({ bookingId: { $in: bookingIds } }, { projection: { bookingId: 1, status: 1, amount: 1, gatewayPaymentId: 1, refundAmount: 1, refundId: 1, refundReason: 1 } })
    .toArray();

  const [sec, micro] = await redis.time();
  const nowMs = Number(sec) * 1000 + Math.floor(Number(micro) / 1000);
  const holds = await loadHolds(redis, new Set(trips.map((t) => hex(t._id))));
  const [due, active, dead] = await Promise.all([
    redis.zcount(`q:{${queue}}:wait`, "-inf", nowMs),
    redis.zcard(`q:{${queue}}:active`),
    redis.zcard(`q:{${queue}}:dead`),
  ]);
  const ledger = await src.fetchLedger();

  return {
    takenAtMs: nowMs,
    trips: trips.map((t) => ({ id: hex(t._id), segmentCount: t.segmentCount as number, seatCount: t.seatCount as number })),
    seats: seats.map((s) => ({ tripId: hex(s.tripId), seatIndex: s.seatIndex as number, mask: s.mask as number })),
    bookings: bookings.map((b) => ({
      id: hex(b._id),
      tripId: hex(b.tripId),
      state: b.state as string,
      segMask: b.segMask as number,
      seatIndexes: b.seatIndexes as number[],
      amount: b.amount as number,
      version: b.version as number,
      refundAmount: b.refundAmount as number | undefined,
      history: ((b.history ?? []) as { from: string | null; to: string; event: string }[]).map((h) => ({ from: h.from ?? null, to: h.to, event: h.event })),
    })),
    payments: payments.map((p) => ({
      id: hex(p._id),
      bookingId: hex(p.bookingId),
      status: p.status as string,
      amount: p.amount as number,
      gatewayPaymentId: p.gatewayPaymentId as string | undefined,
      refundAmount: p.refundAmount as number | undefined,
      refundId: p.refundId as string | undefined,
      refundReason: p.refundReason as string | undefined,
    })),
    holds: holds.map((h) => ({ ...h })),
    waitlist: waitlist.map((w) => ({ id: hex(w._id), state: w.state as string, offeredBookingId: w.offeredBookingId ? hex(w.offeredBookingId) : undefined })),
    gateway: { captured: ledger.captured, refunds: ledger.refunds },
    backlog: { outboxPending, queueWaiting: due, queueActive: active, queueDead: dead, gatewayUndelivered: ledger.undelivered },
  };
}

/** Every hold entry in Redis for the given trips (SCAN: not atomic, fine once traffic has stopped). */
async function loadHolds(redis: Redis, tripIds: Set<string>): Promise<HoldRow[]> {
  const out: HoldRow[] = [];
  let cursor = "0";
  do {
    const [next, keys] = await redis.scan(cursor, "MATCH", "hold:*", "COUNT", 500);
    cursor = next;
    for (const key of keys) {
      const m = /^hold:\{([^}]+)\}:(\d+)$/.exec(key);
      if (!m || !tripIds.has(m[1]!)) continue;
      const entries = await redis.hgetall(key);
      for (const [bookingId, value] of Object.entries(entries)) {
        const mm = /^(\d+):(\d+)$/.exec(value);
        if (mm) out.push({ tripId: m[1]!, seatIndex: Number(m[2]), bookingId, segMask: Number(mm[1]), expiresAtMs: Number(mm[2]) });
      }
    }
  } while (cursor !== "0");
  return out;
}
