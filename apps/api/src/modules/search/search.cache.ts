import type { Redis } from "ioredis";
import type { Logger } from "@busflow/observability";
import { addDays } from "../../utils/dates";

/**
 * A trip with service date S can be boarded on S .. S+MAX_BOARDING_LAG_DAYS (routes may run up
 * to 72 h, and the boarding stop can be late in the journey), so a change to that trip must
 * invalidate searches for each of those dates. Shared by the search query and the cache.
 */
export const MAX_BOARDING_LAG_DAYS = 4;

export type CacheStatus = "HIT" | "MISS" | "BYPASS";

/**
 * Search-result cache with VERSION-TAG invalidation.
 *
 * Each boarding date has a counter `search:ver:{date}`. A cached result lives under a key that
 * contains the counter's value when the result was computed:
 *
 *     search:{from}:{to}:{date}:{soldOut}:v{counter}
 *
 * Invalidating means INCR on the counter. Nothing is deleted: the old entries simply stop being
 * looked up (and expire on their TTL). Compared with deleting keys this is race-free:
 *   - a slow search that read old data and finishes AFTER an invalidation writes under the old
 *     version, which no reader will ever ask for again, so stale data can never be re-published;
 *   - there is no need to find every key a change affects (from/to pairs are unbounded).
 *
 * Consistency contract (documented in ADR 0005): a cached answer may be stale by at most
 * `ttlSeconds`, and is invalidated sooner by any change this service is told about. Search is
 * advisory; the seat hold (Phase 3) is the authoritative check, so a stale "3 seats left"
 * costs a polite failure at hold time, never a double booking.
 *
 * Redis problems never fail a request: every operation has a short timeout and any error is
 * treated as "no cache" (status BYPASS).
 */
export class SearchCache {
  /** Computations in progress in this process, by cache key. */
  private readonly inflight = new Map<string, Promise<unknown>>();

  constructor(
    private readonly redis: Pick<Redis, "get" | "set" | "pipeline"> | null,
    private readonly log: Logger,
    private readonly ttlSeconds = 20,
    private readonly timeoutMs = 250,
  ) {}

  /** Current version for a boarding date. Throws on Redis failure (caller treats it as BYPASS). */
  private async version(date: string): Promise<number> {
    const raw = await this.guard(this.redis!.get(`search:ver:${date}`));
    return raw ? Number(raw) : 0;
  }

  private key(p: { from: string; to: string; date: string; includeSoldOut: boolean }, version: number): string {
    return `search:${p.from}:${p.to}:${p.date}:${p.includeSoldOut ? 1 : 0}:v${version}`;
  }

  /**
   * Return the cached value or compute and store it. `compute` runs at most once per call, and
   * always runs if the cache is unavailable.
   */
  async getOrCompute<T>(
    params: { from: string; to: string; date: string; includeSoldOut: boolean },
    compute: () => Promise<T>,
  ): Promise<{ value: T; status: CacheStatus }> {
    if (!this.redis) return { value: await compute(), status: "BYPASS" };

    let key: string;
    try {
      const version = await this.version(params.date);
      key = this.key(params, version);
      const hit = await this.guard(this.redis.get(key));
      if (hit) return { value: JSON.parse(hit) as T, status: "HIT" };
    } catch (err) {
      this.log.warn({ err: (err as Error).message }, "search cache unavailable; bypassing");
      return { value: await compute(), status: "BYPASS" };
    }

    // Single-flight: when many requests miss on the same key at once (a cold key, or right after an
    // invalidation), one computes and the rest wait for it instead of each hitting MongoDB.
    // In-process only (not a distributed lock): N API instances compute at most N times.
    const pending = this.inflight.get(key);
    if (pending) return { value: (await pending) as T, status: "MISS" };
    const flight = compute();
    this.inflight.set(key, flight);
    let value: T;
    try {
      value = await flight;
    } finally {
      this.inflight.delete(key);
    }
    // Best effort: failing to store costs only a later recomputation.
    this.guard(this.redis.set(key, JSON.stringify(value), "EX", this.ttlSeconds)).catch((err: Error) =>
      this.log.warn({ err: err.message }, "search cache write failed"),
    );
    return { value, status: "MISS" };
  }

  /**
   * Invalidate searches that could include a trip with this service date. Never throws: a
   * failed invalidation is logged and the entries expire on their TTL (bounded staleness).
   */
  async bumpForServiceDate(serviceDate: string): Promise<void> {
    if (!this.redis) return;
    try {
      const pipeline = this.redis.pipeline();
      for (let i = 0; i <= MAX_BOARDING_LAG_DAYS; i++) pipeline.incr(`search:ver:${addDays(serviceDate, i)}`);
      await this.guard(pipeline.exec());
    } catch (err) {
      this.log.warn({ err: (err as Error).message, serviceDate }, "search cache invalidation failed; entries will expire on TTL");
    }
  }

  /** Reject if Redis does not answer in time, so a Redis outage cannot stall the API. */
  private guard<T>(op: Promise<T>): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("redis timeout")), this.timeoutMs);
    });
    return Promise.race([op, timeout]).finally(() => clearTimeout(timer));
  }
}
