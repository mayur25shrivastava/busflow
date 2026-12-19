# ADR 0021: Search read path: parallel held-seat overlay and single-flight misses

- Status: accepted
- Date: 2026-12-04

## Context

Phase 6 showed search as the slowest endpoint (p99 about 2 s in the chaos run; at 40 sessions/s search p50 was 4.9 s). Reading the code
suggested two suspects, so I measured before changing anything (`apps/api/src/scripts/bench-search.ts`, a cache MISS against a
100-trip database from the simulator):

- The held-seat overlay was fetched **one trip at a time**: one Redis round trip per trip. Benchmark: p50 55.5 ms with the overlay, 31.8 ms without it, so about 24 ms of every miss was sequential waiting.
- When many requests missed on the same key at once (cold key, or the moment after an invalidation), **each one** recomputed from MongoDB.

## Decision

1. Fetch all trips' overlays together (`Promise.all`): the requests are written back-to-back on one connection, so they share one wait. Keys stay per trip (hash-tagged), so this still works on Redis Cluster; a single multi-trip script would not.
2. **Single-flight** in `SearchCache.getOrCompute`: concurrent misses on one key share one computation. In-process only; N API instances compute at most N times. A failed computation is not remembered.

## Results (this machine: 2 vCPU shared with everything else; one run each, so treat as indicative)

- Benchmark, 100 trips, cache miss: p50 55.5 -> 42.1 ms, p95 69.1 -> 58.8 ms, p99 117.5 -> 94.0 ms (n=300).
- Same load before/after (`pnpm sim run --users 2500 --rate 40`, no chaos, A/B in one session by reverting the change): errors 3.0% -> 0%; overall p95 14.6 s -> 1.6 s;
  search p50 4.9 s -> 1.2 s; mean throughput 58 -> 89 requests/s. Invariants held in both runs.
- I did not profile which of the two changes accounts for how much of the saturated-load gain, and hold/pay latency improved too (they share the same CPU), so I would not claim a per-change split. The micro-benchmark isolates the overlay part only.

## Alternatives

- Cache seat overlays: rejected, they change every hold and the overlay exists to be fresh.
- Distributed lock for misses: more moving parts and a failure mode of its own; per-process coalescing removes most of the stampede for no new dependency.
- Denormalise availability into the trip document: faster reads, but a second source of truth to keep consistent with the seat bitmasks.

## Consequences

- A coalesced waiter reports `X-Cache: MISS`.
- Search latency under overload is bounded much better, but the knee is still there: 40 sessions/s on this box is near it. A bigger machine, not this change, moves it.
