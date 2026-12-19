import type { Redis } from "ioredis";
import { ERROR_CODES } from "@busflow/shared";
import { AppError, serviceUnavailable } from "../../errors";

/**
 * VIRTUAL WAITING ROOM (admission control for hot trips)
 *
 * When a popular trip goes on sale thousands of people hit "hold" at once; most would fail with SEATS_UNAVAILABLE
 * after burning database and Redis capacity. A waiting room limits how many people are inside the booking funnel for
 * that trip at once (`maxActive`) and lets the rest wait in a FIFO line.
 *
 * Per trip, four Redis keys (one cluster slot via the {tripId} hash tag):
 *     wr:{T}:active  ZSET  member = userId, score = admission expiry (ms)   people allowed to hold right now
 *     wr:{T}:queue   ZSET  member = userId, score = arrival sequence        the line; strict FIFO
 *     wr:{T}:seen    ZSET  member = userId, score = last poll (ms)          who is still there
 *     wr:{T}:seq     counter                                                arrival numbers (ties impossible, unlike timestamps)
 *
 * PULL-BASED ADMISSION: there is no background process. Every join/poll first runs `advance`: drop expired
 * admissions, drop queued users who stopped polling (`staleMs`: closed the tab), then admit from the HEAD of the line
 * while there is room. So the line only moves when someone is looking at it, which is exactly when it matters, and
 * nothing needs to be scheduled or recovered after a crash. Everything is one Lua script, hence atomic, and uses
 * Redis TIME.
 *
 * Fairness: admission is strictly in arrival order. Not guaranteed: that an admitted user actually books (they hold
 * a slot until they leave, book, or `admissionMs` passes), nor fairness across trips.
 */
const ADVANCE = `
local function advance(prefix, now, maxActive, admitMs, staleMs)
  redis.call('ZREMRANGEBYSCORE', prefix .. 'active', '-inf', now)
  local stale = redis.call('ZRANGEBYSCORE', prefix .. 'seen', '-inf', now - staleMs)
  for _, u in ipairs(stale) do
    redis.call('ZREM', prefix .. 'queue', u)
    redis.call('ZREM', prefix .. 'seen', u)
  end
  local free = maxActive - redis.call('ZCARD', prefix .. 'active')
  if free > 0 then
    local heads = redis.call('ZRANGE', prefix .. 'queue', 0, free - 1)
    for _, u in ipairs(heads) do
      redis.call('ZREM', prefix .. 'queue', u)
      redis.call('ZREM', prefix .. 'seen', u)
      redis.call('ZADD', prefix .. 'active', now + admitMs, u)
    end
  end
end
local function now_ms()
  local t = redis.call('TIME')
  return tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
end
`;

// ARGV: prefix, user, maxActive, admitMs, staleMs, enqueue(1|0)
// Returns { state, a, b }: state 1 = admitted (a = expiry ms), 0 = waiting (a = position, b = line length), 2 = not in the room
const ENTER = `${ADVANCE}
local prefix, user = ARGV[1], ARGV[2]
local maxActive, admitMs, staleMs, enqueue = tonumber(ARGV[3]), tonumber(ARGV[4]), tonumber(ARGV[5]), tonumber(ARGV[6])
local now = now_ms()
advance(prefix, now, maxActive, admitMs, staleMs)
local expiry = redis.call('ZSCORE', prefix .. 'active', user)
if expiry then return { 1, tonumber(expiry), 0 } end
if redis.call('ZSCORE', prefix .. 'queue', user) then
  redis.call('ZADD', prefix .. 'seen', now, user)             -- polling is the heartbeat
elseif enqueue == 1 then
  local seq = redis.call('INCR', prefix .. 'seq')
  redis.call('ZADD', prefix .. 'queue', seq, user)
  redis.call('ZADD', prefix .. 'seen', now, user)
  advance(prefix, now, maxActive, admitMs, staleMs)           -- an empty line + free slot admits the newcomer at once
  local e2 = redis.call('ZSCORE', prefix .. 'active', user)
  if e2 then return { 1, tonumber(e2), 0 } end
else
  return { 2, 0, 0 }
end
for _, k in ipairs({ 'active', 'queue', 'seen', 'seq' }) do redis.call('PEXPIRE', prefix .. k, admitMs + staleMs + 60000) end
return { 0, redis.call('ZRANK', prefix .. 'queue', user) + 1, redis.call('ZCARD', prefix .. 'queue') }
`;

// ARGV: prefix, user, maxActive, admitMs, staleMs
const LEAVE = `${ADVANCE}
local prefix, user = ARGV[1], ARGV[2]
local now = now_ms()
redis.call('ZREM', prefix .. 'active', user)
redis.call('ZREM', prefix .. 'queue', user)
redis.call('ZREM', prefix .. 'seen', user)
advance(prefix, now, tonumber(ARGV[3]), tonumber(ARGV[4]), tonumber(ARGV[5]))
return 1
`;

export interface RoomConfig {
  enabled: boolean;
  maxActive: number;
}

export type RoomStatus =
  | { state: "NOT_REQUIRED" }
  | { state: "ADMITTED"; expiresAt: string }
  | { state: "WAITING"; position: number; queueLength: number }
  | { state: "NOT_IN_ROOM" };

type EnterCmd = (prefix: string, user: string, maxActive: number, admitMs: number, staleMs: number, enqueue: number) => Promise<[number, number, number]>;
type LeaveCmd = (prefix: string, user: string, maxActive: number, admitMs: number, staleMs: number) => Promise<number>;

export class WaitingRoom {
  constructor(
    private readonly redis: Redis,
    private readonly admissionSeconds: number,
    private readonly staleSeconds: number,
  ) {}

  private cmds(): { enter: EnterCmd; leave: LeaveCmd } {
    const r = this.redis as unknown as Record<string, unknown>;
    if (!r.bfWrEnter) this.redis.defineCommand("bfWrEnter", { numberOfKeys: 0, lua: ENTER });
    if (!r.bfWrLeave) this.redis.defineCommand("bfWrLeave", { numberOfKeys: 0, lua: LEAVE });
    // Arrow wrappers: ioredis commands must be called with the client as `this`.
    return {
      enter: (...a) => (this.redis as unknown as { bfWrEnter: EnterCmd }).bfWrEnter(...a),
      leave: (...a) => (this.redis as unknown as { bfWrLeave: LeaveCmd }).bfWrLeave(...a),
    };
  }

  private prefix(tripId: string) {
    return `wr:{${tripId}}:`;
  }

  private async run<T>(op: () => Promise<T>): Promise<T> {
    try {
      return await op();
    } catch {
      // Fail CLOSED: with the waiting room on, admission is the gate; if we cannot check it we cannot let people in.
      throw serviceUnavailable("The waiting room is temporarily unavailable; please retry");
    }
  }

  async join(tripId: string, userId: string, cfg: RoomConfig): Promise<RoomStatus> {
    return this.enter(tripId, userId, cfg, 1);
  }

  /** Poll: reports the current place in line and doubles as the heartbeat that keeps the place. */
  async status(tripId: string, userId: string, cfg: RoomConfig): Promise<RoomStatus> {
    return this.enter(tripId, userId, cfg, 0);
  }

  private async enter(tripId: string, userId: string, cfg: RoomConfig, enqueue: number): Promise<RoomStatus> {
    if (!cfg.enabled) return { state: "NOT_REQUIRED" };
    const [state, a, b] = await this.run(() =>
      this.cmds().enter(this.prefix(tripId), userId, cfg.maxActive, this.admissionSeconds * 1000, this.staleSeconds * 1000, enqueue),
    );
    if (state === 1) return { state: "ADMITTED", expiresAt: new Date(a).toISOString() };
    if (state === 0) return { state: "WAITING", position: a, queueLength: b };
    return { state: "NOT_IN_ROOM" };
  }

  /** Leave the line or give up an admission (frees the slot for the next person at once). */
  async leave(tripId: string, userId: string, cfg: RoomConfig): Promise<void> {
    if (!cfg.enabled) return;
    await this.run(() => this.cmds().leave(this.prefix(tripId), userId, cfg.maxActive, this.admissionSeconds * 1000, this.staleSeconds * 1000));
  }

  /** The gate used by booking.hold. Does NOT advance the line (only join/poll do), it only checks the admission. */
  async assertAdmitted(trip: { _id: unknown; waitingRoom?: RoomConfig | null }, userId: string): Promise<void> {
    const cfg = trip.waitingRoom;
    if (!cfg?.enabled) return;
    const score = await this.run(() => this.redis.zscore(`${this.prefix(String(trip._id))}active`, userId));
    if (score === null || Number(score) <= Date.now()) {
      throw new AppError(403, ERROR_CODES.WAITING_ROOM_REQUIRED, "This trip is in high demand: join the waiting room and wait to be admitted before holding seats", {
        tripId: String(trip._id),
      });
    }
  }
}
