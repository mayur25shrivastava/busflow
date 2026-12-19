import { Redis } from "ioredis";
import type { Logger } from "@busflow/observability";

export function createRedis(url: string, log: Logger): Redis {
  const redis = new Redis(url, {
    lazyConnect: true,
    maxRetriesPerRequest: 2,
    // Reconnect forever with capped backoff. A Redis outage must not crash the API; the
    // readiness probe reports it and routes that need Redis fail fast.
    retryStrategy: (times) => Math.min(times * 200, 2000),
  });
  // ioredis emits 'error' on every failed reconnect; without a listener Node would throw.
  redis.on("error", (err) => log.warn({ err: err.message }, "redis error"));
  return redis;
}

/** True if Redis answers PING within `timeoutMs`. Used by the readiness probe. */
export async function pingRedis(redis: Redis, timeoutMs = 1000): Promise<boolean> {
  try {
    const reply = await Promise.race([
      redis.ping(),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error("redis ping timeout")), timeoutMs)),
    ]);
    return reply === "PONG";
  } catch {
    return false;
  }
}
