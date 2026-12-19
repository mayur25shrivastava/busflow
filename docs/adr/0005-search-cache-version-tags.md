# ADR 0005: Cache search results in Redis with version-tag invalidation and a short TTL

- Status: accepted
- Date: 2026-11-26

## Context

Search is the highest-traffic read (every visitor, many repeats of the same popular route and
date) and it is expensive: it reads routes, trips, every seat row of every candidate trip, and
display data. Results go stale whenever seats are sold, held, freed, or a trip changes. The
queries are unbounded in variety (any stop pair × date × flag), so we cannot enumerate which
cache keys a change affects.

## Options

| Option | Pros | Cons |
|---|---|---|
| No cache | always fresh | every search hits MongoDB with a multi-collection fan-out; the load tests in Phase 6 would be dominated by it |
| TTL only (e.g. 20 s) | trivial | a trip you just created or cancelled shows wrong for up to 20 s |
| Delete affected keys on change | fresh | cannot enumerate affected keys; and a slow in-flight search can re-insert stale data after the delete (a classic cache race) |
| **Version tag per boarding date + short TTL** | no enumeration; no stale re-insertion; cheap invalidation (a few INCRs) | old entries linger until TTL; one change invalidates every search on those dates |

## Decision

Key: `search:{from}:{to}:{date}:{includeSoldOut}:v{N}` where `N` is the value of the counter
`search:ver:{date}` when the result was computed. Invalidation is `INCR` on the counters. Entries
expire after 20 seconds regardless.

A trip with service date S can be boarded on S … S+4 (routes may run up to 72 h and the
boarding stop can be late in the journey), so a change increments the counters for those five
dates.

**Why no stale re-insertion:** a search that read old data and finishes after an invalidation
writes under the *old* version, which no later reader looks up (they read the bumped counter
first). With delete-based invalidation the same search would resurrect the stale value.

**Failure behaviour:** Redis is optional for correctness. Every cache call has a 250 ms timeout;
any error means "compute from MongoDB" (`X-Cache: BYPASS`). A failed invalidation is logged and
the entries expire on the TTL.

## Consistency contract (what to say in an interview)

A search result may be out of date by **at most the TTL (20 s)**, and sooner when the change is
reported to the cache. Search is advisory: the authoritative check is the atomic seat hold in
Phase 3. A stale "3 seats left" produces a polite failure at hold time, never a double booking.
The seat map for a single trip is **not** cached, because the passenger is about to choose a
seat and it is a single-trip read.

## Consequences

- Phase 3 must call `bumpForServiceDate` on every booking, hold release and cancellation.
  Holds themselves will not (they are short and would invalidate constantly); search will count
  held seats from Redis at read time, as the engine API already allows.
- Under heavy booking load, the per-date invalidation means popular dates cache poorly. Phase 6
  measures hit ratio; the escape hatch is a per-route counter, or accepting the TTL-only staleness
  for seat counts (and invalidating only on structural trip changes).
- A test (`search.test.ts`, "documents its staleness") pins the behaviour: a change nobody reports
  is served stale until invalidated or expired.
