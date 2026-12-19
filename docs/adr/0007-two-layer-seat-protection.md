# ADR 0007: Redis Lua holds for contention, MongoDB conditional transaction for the sale

- Status: accepted
- Date: 2026-11-27

## Context

Many people look at the same seat at once. We need (a) a fast, fair way to decide who gets to
*try* to pay, with automatic release when they walk away, and (b) a guarantee that two sales of
overlapping segments of one seat can never both be recorded, even if the fast layer misbehaves.

## Options

1. **MongoDB only**: a booking is a conditional update on `seat_inventory`; "holds" are rows with
   an expiry. Correct, but every browse-and-abandon writes to the primary, expiry needs a sweeper
   to be *correct* (not just tidy), and the hot path is the slowest store.
2. **Redis only**: holds and sales both in Redis. Fast, but Redis is not durable by default, and a
   restart or failover would forget sold seats.
3. **Both, with distinct jobs (chosen).**

## Decision

- **Holds** live in Redis as one hash per (trip, seat): `bookingId -> "<segMask>:<expiresAtMs>"`.
  A Lua script checks every requested seat (committed mask passed in from Mongo, plus the unexpired
  holds of other bookings) and writes all of them or none. Redis executes a script without
  interleaving other commands, so this is atomic across seats with no locks. Expiry uses Redis's
  own `TIME`, and expired entries are ignored (and deleted) lazily, so a hold ends on time even if
  no sweeper runs.
- **The sale** is a MongoDB transaction: for each seat
  `updateOne({tripId, seatIndex, mask: {$bitsAllClear: segMask}}, {$bit: {mask: {or: segMask}}})`
  must match, then the booking's compare-and-set and the payment update. If any seat is already
  sold the transaction aborts and nothing changes.
- Redis answers "who may try"; MongoDB answers "what is really sold". If Redis loses every hold,
  two people could both reach the payment step, but only one transaction can commit; the other
  is refunded (tested: 20 bookings for one seat, 20 simultaneous captures, exactly 1 confirmed).

## Consequences

- Holding needs Redis; if it is down, hold requests fail with 503 (fail closed) while search degrades.
- Committed masks are read from Mongo before and after the Lua call (a sale could commit in between).
- A Redis Cluster would need the `{tripId}` hash tag already used in key names so one trip's seats share a slot.
- Costs: two systems to reason about, and the reconciler (ADR 0010).
