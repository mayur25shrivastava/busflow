# ADR 0006: Search by the date the passenger boards, not the date the trip starts

- Status: accepted
- Date: 2026-11-26

## Context

A trip has one departure instant (from its first stop) and a `serviceDate` derived from it.
Passengers board at *their* stop, possibly hours later, possibly after midnight. A bus leaving
Bhopal at 22:00 reaches Indore at 01:30 the next day. A passenger searching "Indore → Mumbai on
the 11th" expects it, although the trip's service date is the 10th.

## Options

1. **Search by trip service date.** Simple and index-friendly, but wrong for any passenger who
   boards after midnight.
2. **Search by boarding date.** Correct; needs the boarding time (departure + the stop's offset)
   and a way to find candidate trips efficiently.
3. Store a denormalized boarding date per stop on each trip. Fast, but a large write
   amplification and a migration burden whenever a route or departure changes.

## Decision

Option 2. Trips stay indexed by `(routeId, serviceDate)`. For a boarding date D the query
fetches trips on usable routes with `serviceDate ∈ [D-4, D]` (routes may run 72 h, so the boarding
stop is at most 3 days after the first departure, plus one day for crossing midnight), then
computes the exact boarding time per trip and keeps those where the IST date of the boarding time
is D and the bus has not yet left.

"Day" always means the application timezone (`Asia/Kolkata`, no daylight saving). Date arithmetic
(`addDays`) is done on calendar strings in UTC so server timezone cannot affect it.

## Consequences

- Correct across midnight; covered by a test (22:00 departure found from stop D on the next day
  and not on the first day).
- Each search reads up to five days of trips for the matching routes and filters in memory. That
  is bounded (a route runs a handful of trips per day, results capped at 100) but not free; the
  cache absorbs repeats. If routes with many daily trips make this expensive, option 3 is the next step.
- The cache invalidation fan-out (ADR 0005) uses the same five-day window for the same reason.
- The window constant (`MAX_BOARDING_LAG_DAYS = 4`) is tied to the 72-hour limit on route
  duration in the shared schema. Raising that limit requires raising this constant.
