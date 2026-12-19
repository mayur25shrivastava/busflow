import type { Redis } from "ioredis";
import { serviceUnavailable } from "../../errors";

/**
 * SEAT HOLDS IN REDIS
 *
 * A hold says "booking B is temporarily holding segment-mask M on seat S until time T".
 * Several bookings can hold the SAME seat as long as their segments do not overlap (A->C and
 * C->E), so a seat's holds are a small hash:
 *
 *     key   hold:{<tripId>}:<seatIndex>        (the {braces} are a Redis Cluster hash tag so all
 *                                               seats of one trip live in the same slot)
 *     field <bookingId>
 *     value "<segMask>:<expiresAtMs>"
 *
 * Every operation is a Lua script. Redis runs a script to completion without interleaving any
 * other command, so "check every requested seat, then write all of them" is ATOMIC across seats:
 * either the booking gets all its seats or none. That atomicity is the whole concurrency story
 * for holds (ADR 0007).
 *
 * TIME: expiry uses Redis's own clock (`TIME` inside the script), never the application's, so
 * app servers with skewed clocks cannot disagree about whether a hold is alive. The script
 * returns the expiry it chose and the service stores that in MongoDB.
 *
 * LAZY EXPIRY: expired entries are ignored by every check and deleted when next seen; there is
 * no per-entry timer. A key-level PEXPIRE (hold lifetime + 60 s) garbage-collects abandoned seats.
 *
 * MASKS: segment masks are below 2^30 (ADR 0001), so Lua's 32-bit `bit` library is exact.
 */

const PARSE = `
local function parse(v)
  local m, e = string.match(v, '^(%d+):(%d+)$')
  return tonumber(m), tonumber(e)
end
local function now_ms()
  local t = redis.call('TIME')
  return tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
end
local function keep_alive(key, ttl)
  -- never SHORTEN a key that other bookings' holds may still need
  local cur = redis.call('PTTL', key)
  if cur < ttl + 60000 then redis.call('PEXPIRE', key, ttl + 60000) end
end
`;

/**
 * acquire: all-or-nothing hold of one segment mask on several seats.
 *   KEYS[i]      hold key of the i-th requested seat
 *   ARGV[1]      bookingId
 *   ARGV[2]      segMask of the booking
 *   ARGV[3]      ttl in ms
 *   ARGV[3 + i]  COMMITTED (sold) mask of the i-th seat, read from MongoDB by the caller
 * Returns {1, expiresAtMs} on success, or {0, i1, i2, ...} listing (1-based) the seats that conflict.
 *
 * A seat conflicts if the segments are already sold OR another booking's unexpired hold overlaps.
 * The booking's OWN existing entry is ignored, which makes the call idempotent (a retry, or the
 * reconciler re-asserting a hold, just refreshes it).
 */
const ACQUIRE = `${PARSE}
local booking = ARGV[1]
local seg = tonumber(ARGV[2])
local ttl = tonumber(ARGV[3])
local now = now_ms()
local conflicts = {}
for i, key in ipairs(KEYS) do
  local blocked = bit.band(tonumber(ARGV[3 + i]), seg) ~= 0
  local entries = redis.call('HGETALL', key)
  for j = 1, #entries, 2 do
    local owner = entries[j]
    local m, e = parse(entries[j + 1])
    if e <= now then
      redis.call('HDEL', key, owner)
    elseif owner ~= booking and bit.band(m, seg) ~= 0 then
      blocked = true
    end
  end
  if blocked then conflicts[#conflicts + 1] = i end
end
if #conflicts > 0 then
  table.insert(conflicts, 1, 0)
  return conflicts
end
local exp = now + ttl
for _, key in ipairs(KEYS) do
  redis.call('HSET', key, booking, seg .. ':' .. exp)
  keep_alive(key, ttl)
end
return {1, exp}
`;

/** release: remove one booking's holds. KEYS = seat keys, ARGV[1] = bookingId. Returns entries removed. */
const RELEASE = `
local removed = 0
for _, key in ipairs(KEYS) do
  removed = removed + redis.call('HDEL', key, ARGV[1])
end
return removed
`;

/**
 * extend: push a booking's holds out to at least now + ttl (used when payment starts).
 * Fails, changing nothing, unless the booking still has a live hold on EVERY seat.
 *   ARGV[1] bookingId, ARGV[2] ttl in ms
 * Returns {1, expiresAtMs} or {0, i1, ...} listing the seats whose hold is missing or expired.
 */
const EXTEND = `${PARSE}
local booking = ARGV[1]
local ttl = tonumber(ARGV[2])
local now = now_ms()
local missing = {}
local current = {}
for i, key in ipairs(KEYS) do
  local v = redis.call('HGET', key, booking)
  local ok = false
  if v then
    local m, e = parse(v)
    if e > now then ok = true; current[i] = {m, e} end
  end
  if not ok then missing[#missing + 1] = i end
end
if #missing > 0 then
  table.insert(missing, 1, 0)
  return missing
end
local exp = now + ttl
for i, key in ipairs(KEYS) do
  local m, e = current[i][1], current[i][2]
  if e > exp then exp = e end
end
for i, key in ipairs(KEYS) do
  redis.call('HSET', key, booking, current[i][1] .. ':' .. exp)
  keep_alive(key, exp - now)
end
return {1, exp}
`;

/** heldMasks: for each seat key, the OR of the masks of all UNEXPIRED holds (read-only). */
const HELD_MASKS = `${PARSE}
local now = now_ms()
local out = {}
for i, key in ipairs(KEYS) do
  local mask = 0
  local entries = redis.call('HGETALL', key)
  for j = 1, #entries, 2 do
    local m, e = parse(entries[j + 1])
    if e > now then mask = bit.bor(mask, m) end
  end
  out[i] = mask
end
return out
`;

type Script = (...args: (string | number)[]) => Promise<number[]>;

export const holdKey = (tripId: string, seatIndex: number) => `hold:{${tripId}}:${seatIndex}`;

export interface AcquireRequest {
  tripId: string;
  bookingId: string;
  seatIndexes: number[];
  segMask: number;
  ttlMs: number;
  /** Committed (sold) mask of each seat, same order as seatIndexes. */
  committed: number[];
}

export type AcquireResult = { ok: true; expiresAtMs: number } | { ok: false; conflictSeats: number[] };
export type ExtendResult = { ok: true; expiresAtMs: number } | { ok: false; missingSeats: number[] };

export class HoldStore {
  private cached?: { acquire: Script; release: Script; extend: Script; heldMasks: Script };

  constructor(private readonly redis: Redis) {}

  /**
   * Registered on first use, not at construction, so building the app never touches Redis and
   * a Redis problem surfaces where it is handled (as a 503 here, or a graceful fallback in
   * search). ioredis sends EVALSHA and falls back to loading the script on NOSCRIPT. No
   * numberOfKeys is given, so each call passes the key count first.
   */
  private get scripts() {
    if (!this.cached) {
      this.redis.defineCommand("bfAcquire", { lua: ACQUIRE });
      this.redis.defineCommand("bfRelease", { lua: RELEASE });
      this.redis.defineCommand("bfExtend", { lua: EXTEND });
      this.redis.defineCommand("bfHeldMasks", { lua: HELD_MASKS });
      const r = this.redis as unknown as Record<string, Script>;
      this.cached = {
        acquire: (...a) => r.bfAcquire!(...a),
        release: (...a) => r.bfRelease!(...a),
        extend: (...a) => r.bfExtend!(...a),
        heldMasks: (...a) => r.bfHeldMasks!(...a),
      };
    }
    return this.cached;
  }

  async acquire(req: AcquireRequest): Promise<AcquireResult> {
    const keys = req.seatIndexes.map((s) => holdKey(req.tripId, s));
    const res = await this.run(() =>
      this.scripts.acquire(keys.length, ...keys, req.bookingId, req.segMask, req.ttlMs, ...req.committed),
    );
    return res[0] === 1
      ? { ok: true, expiresAtMs: res[1] as number }
      : { ok: false, conflictSeats: res.slice(1).map((i) => req.seatIndexes[i - 1] as number) };
  }

  async release(tripId: string, bookingId: string, seatIndexes: number[]): Promise<void> {
    const keys = seatIndexes.map((s) => holdKey(tripId, s));
    await this.run(() => this.scripts.release(keys.length, ...keys, bookingId));
  }

  async extend(tripId: string, bookingId: string, seatIndexes: number[], ttlMs: number): Promise<ExtendResult> {
    const keys = seatIndexes.map((s) => holdKey(tripId, s));
    const res = await this.run(() => this.scripts.extend(keys.length, ...keys, bookingId, ttlMs));
    return res[0] === 1
      ? { ok: true, expiresAtMs: res[1] as number }
      : { ok: false, missingSeats: res.slice(1).map((i) => seatIndexes[i - 1] as number) };
  }

  /** Held mask per seat (OR of unexpired holds). Seats with no holds map to 0. */
  async heldMasks(tripId: string, seatIndexes: number[]): Promise<Map<number, number>> {
    if (seatIndexes.length === 0) return new Map();
    const keys = seatIndexes.map((s) => holdKey(tripId, s));
    const masks = await this.run(() => this.scripts.heldMasks(keys.length, ...keys));
    return new Map(seatIndexes.map((seat, i) => [seat, masks[i] as number]));
  }

  /**
   * Every hold entry currently in Redis (live or expired-but-not-yet-deleted). Uses SCAN, so it
   * is safe on a big keyspace but NOT atomic: it is for the reconciler (a maintenance task), never
   * for a request path.
   */
  async listAll(): Promise<{ tripId: string; seatIndex: number; bookingId: string; mask: number; expiresAtMs: number }[]> {
    return this.run(async () => {
      const out: { tripId: string; seatIndex: number; bookingId: string; mask: number; expiresAtMs: number }[] = [];
      let cursor = "0";
      do {
        const [next, keys] = await this.redis.scan(cursor, "MATCH", "hold:*", "COUNT", 500);
        cursor = next;
        for (const key of keys) {
          const m = /^hold:\{([^}]+)\}:(\d+)$/.exec(key);
          if (!m) continue;
          const entries = await this.redis.hgetall(key);
          for (const [bookingId, value] of Object.entries(entries)) {
            const v = /^(\d+):(\d+)$/.exec(value);
            if (v) out.push({ tripId: m[1]!, seatIndex: Number(m[2]), bookingId, mask: Number(v[1]), expiresAtMs: Number(v[2]) });
          }
        }
      } while (cursor !== "0");
      return out;
    });
  }

  /** Redis trouble becomes a clean 503 instead of an opaque 500: holding seats needs Redis. */
  private async run<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (err) {
      throw serviceUnavailable(`Seat holding is temporarily unavailable (${(err as Error).message})`);
    }
  }
}
