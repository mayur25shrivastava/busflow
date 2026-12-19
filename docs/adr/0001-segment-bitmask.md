# ADR 0001: Per-seat bitmask over route segments, capped at 30 segments

- Status: accepted (cap enforced in Phase 1; engine implemented and verified in Phase 2: `packages/inventory`)
- Date: 2026-11-25

## Context

A route with N stops has N-1 segments. A booking from stop `f` to stop `t` occupies segments
`f … t-1`. Two bookings conflict on a seat iff their segment sets intersect. We need an
availability check that is cheap enough to run in a Redis Lua script and an atomic update.

## Options

| Option | Pros | Cons |
|---|---|---|
| Interval list per seat (`[from,to)` pairs) | unbounded stops, intuitive | overlap check is O(k); awkward to update atomically; hard to index |
| One document per (trip, seat, segment) | easy queries, per-segment locking | seats × segments rows per trip (40 × 20 = 800); a booking must change several rows atomically; slow availability scans |
| **Bitmask per (trip, seat)** | one integer compare; one single-document atomic update; tiny; trivial in Lua | segment cap; less readable |

## Decision

Store `mask` (bit *i* = segment *i* is sold) in one `seatinventories` document per (trip, seat).
`segMask(f,t) = ((1 << (t-f)) - 1) << f`. A seat is free for a booking iff `mask & segMask == 0`.

**Cap of 30 segments (31 stops).** JavaScript bitwise operators and Redis Lua `bit.*` work on
32-bit signed integers; bit 31 is the sign bit and would break `<<`. 30 is a safe, round limit
and far above real bus routes. The cap is enforced in the shared zod schema
(`MAX_SEGMENTS`) so no longer route can ever be created.

## Consequences

- Overlap checks are one `&`; a booking is a single-document compare-and-set on `(mask, version)`.
- Routes with more than 30 segments are rejected; splitting a very long route into two trips is the escape hatch.
- Values must stay within int32 range in Mongo (`Number` is a double, exact up to 2^53, so storing
  an int32 is safe).
