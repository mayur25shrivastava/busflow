/**
 * Delay before retry number `attempt` (1 = the first retry after the first failure):
 *
 *     delay = jitter * min(cap, base * 2^(attempt-1)),   jitter uniform in [0.5, 1)
 *
 * Exponential growth stops hammering a struggling dependency; the cap keeps the wait bounded;
 * the jitter spreads out jobs that failed together so they do not all retry in the same instant
 * (the "thundering herd"). `random` is injectable so tests are deterministic.
 */
export function backoffDelay(attempt: number, opts: { baseMs?: number; capMs?: number } = {}, random: () => number = Math.random): number {
  const base = opts.baseMs ?? 1000;
  const cap = opts.capMs ?? 5 * 60_000;
  const exp = Math.min(cap, base * 2 ** Math.max(0, attempt - 1));
  return Math.round(exp * (0.5 + random() * 0.5));
}
