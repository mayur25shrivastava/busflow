import type { NextFunction, Request, RequestHandler, Response } from "express";
import type { Redis } from "ioredis";
import jwt from "jsonwebtoken";
import type { Logger } from "@busflow/observability";
import { ERROR_CODES } from "@busflow/shared";
import { AppError } from "../../errors";

/**
 * TOKEN BUCKET, atomic in Redis.
 *
 * A bucket holds up to `capacity` tokens and gains `refillPerSec` tokens per second. A request costs
 * one token; with none left it is refused and told when a token will exist. Compared with a fixed
 * window this allows a burst up to `capacity` but never more than `refillPerSec` sustained, and has no
 * boundary effect (a fixed window lets 2x the limit through around the window edge).
 *
 * The whole read-refill-spend-write cycle is one Lua script, so concurrent requests cannot both
 * spend the same token. Time is Redis TIME, not the app server's clock (skew-proof).
 *
 * Precision: tokens are stored as integer MILLI-tokens and refill is elapsedMs x refillPerSec
 * (milli-tokens per ms), so there is no floating-point drift.
 *
 * Returns { allowed, remainingTokens, retryAfterMs }.
 */
const BUCKET = `
local key = KEYS[1]
local capacity = tonumber(ARGV[1]) * 1000
local refill = tonumber(ARGV[2])           -- milli-tokens per ms == tokens per second
local cost = tonumber(ARGV[3]) * 1000
local t = redis.call('TIME')
local now = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
local data = redis.call('HMGET', key, 'tokens', 'ts')
local tokens = tonumber(data[1])
local ts = tonumber(data[2])
if tokens == nil then
  tokens = capacity
  ts = now
end
local elapsed = now - ts
if elapsed < 0 then elapsed = 0 end
tokens = math.min(capacity, tokens + elapsed * refill)
local allowed = 0
local retry = 0
if tokens >= cost then
  tokens = tokens - cost
  allowed = 1
else
  retry = math.ceil((cost - tokens) / refill)
end
redis.call('HSET', key, 'tokens', math.floor(tokens), 'ts', now)
-- An idle bucket is full again after capacity/refill seconds; keep it a little longer then forget it.
redis.call('PEXPIRE', key, math.ceil(capacity / refill) + 1000)
return { allowed, math.floor(tokens / 1000), retry }
`;

export interface BucketSpec {
  /** Bucket family, part of the Redis key (e.g. "auth", "write"). */
  name: string;
  /** Burst size in requests. */
  capacity: number;
  /** Sustained rate in requests per second. */
  refillPerSec: number;
}

export interface Decision {
  allowed: boolean;
  remaining: number;
  retryAfterMs: number;
  /** True when Redis was unreachable and the request was let through (fail-open). */
  degraded: boolean;
}

type Cmd = (key: string, capacity: number, refill: number, cost: number) => Promise<[number, number, number]>;

export class RateLimiter {
  private cmd: Cmd | undefined;

  constructor(
    private readonly redis: Redis,
    private readonly log: Logger,
    private readonly enabled = true,
  ) {}

  private command(): Cmd {
    if (!this.cmd) {
      const r = this.redis as unknown as Record<string, unknown>;
      if (!r.bfRateBucket) this.redis.defineCommand("bfRateBucket", { numberOfKeys: 1, lua: BUCKET });
      this.cmd = (...a) => (this.redis as unknown as { bfRateBucket: Cmd }).bfRateBucket(...a);
    }
    return this.cmd;
  }

  /**
   * Spend `cost` tokens from the bucket `spec.name` for `id`. FAIL-OPEN: if Redis cannot answer, the request
   * is allowed (and logged). Rate limiting protects capacity; it must not become the reason the API is down
   * when Redis hiccups. (Booking holds already fail closed on their own because they need Redis.)
   */
  async take(spec: BucketSpec, id: string, cost = 1): Promise<Decision> {
    if (!this.enabled) return { allowed: true, remaining: spec.capacity, retryAfterMs: 0, degraded: false };
    try {
      const [allowed, remaining, retry] = await this.command()(`rl:{${spec.name}}:${id}`, spec.capacity, spec.refillPerSec, cost);
      return { allowed: allowed === 1, remaining, retryAfterMs: retry, degraded: false };
    } catch (err) {
      this.log.warn({ err: (err as Error).message, bucket: spec.name }, "rate limiter unavailable; allowing request");
      return { allowed: true, remaining: spec.capacity, retryAfterMs: 0, degraded: true };
    }
  }

  /** Express middleware: one bucket family, keyed by `keyOf(req)`. */
  middleware(spec: BucketSpec, keyOf: (req: Request) => string): RequestHandler {
    return (req: Request, res: Response, next: NextFunction) => {
      this.take(spec, keyOf(req)).then(
        (d) => {
          res.setHeader("RateLimit-Limit", String(spec.capacity));
          res.setHeader("RateLimit-Remaining", String(d.remaining));
          if (d.allowed) return next();
          const retryAfterSec = Math.max(1, Math.ceil(d.retryAfterMs / 1000));
          res.setHeader("Retry-After", String(retryAfterSec));
          next(new AppError(429, ERROR_CODES.RATE_LIMITED, "Too many requests; slow down", { retryAfterSeconds: retryAfterSec }));
        },
        next,
      );
    };
  }
}

export const clientIp = (req: Request): string => req.ip ?? req.socket.remoteAddress ?? "unknown";

/**
 * Key by user when the request carries a valid access token, else by IP. The token is verified (not just
 * decoded) so a forged `sub` cannot be used to dodge or to burn someone else's bucket.
 */
export function userOrIpKey(jwtSecret: string): (req: Request) => string {
  return (req) => {
    const m = req.header("authorization")?.match(/^Bearer (.+)$/i);
    if (m?.[1]) {
      try {
        const p = jwt.verify(m[1], jwtSecret, { algorithms: ["HS256"] });
        if (typeof p !== "string" && typeof p.sub === "string") return `u:${p.sub}`;
      } catch {
        /* fall through to IP */
      }
    }
    return `ip:${clientIp(req)}`;
  };
}

/** Default limits. Values are a judgement call (documented in ADR 0015) and not yet tuned from load tests (Phase 6/7). */
export const LIMITS = {
  /** Login/register/refresh by IP: slow enough to make password guessing impractical. */
  auth: { name: "auth", capacity: 10, refillPerSec: 0.2 },
  /** Anonymous search and seat-map reads, by IP. */
  search: { name: "search", capacity: 60, refillPerSec: 20 },
  /** Mutations by signed-in users (hold, pay, cancel, waitlist), by user. */
  write: { name: "write", capacity: 30, refillPerSec: 5 },
  /** Everything else by IP, a coarse ceiling. */
  global: { name: "global", capacity: 300, refillPerSec: 100 },
} satisfies Record<string, BucketSpec>;
