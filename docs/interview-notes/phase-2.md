# Phase 2 interview notes and resume bullets

## Five likely questions

### 1. "Walk me through how you model seat availability when one seat can be sold in pieces."

Each route with N stops has N-1 segments. Every seat on a trip carries one integer where bit *i*
means "sold for segment *i*". A booking from stop `f` to stop `t` becomes the mask
`((1 << (t-f)) - 1) << f`: a run of ones starting at bit `f`. A seat can take a booking iff
`occupied & mask == 0`; selling is `|`, cancelling is `& ~mask`. So A→C and C→E coexist on one
seat (`0011` and `1100` share no bit), while B→D conflicts with both. The check is one machine
operation and the update is one single-document compare-and-set, which is what makes the
concurrent booking in Phase 3 tractable.

*Alternatives:* an interval list per seat (O(k) overlap, awkward to update atomically) or a row per
(seat, segment) (hundreds of rows per trip; a booking must change several rows atomically).
*Limit:* 30 segments, because bit operations in JavaScript and Redis Lua are 32-bit signed.

### 2. "How do you know the bitmask logic is correct?"

I compare it against an obviously correct naive model, a boolean per segment and loops, on
random inputs: 100,000 random pairs of bookings for overlap agreement, 10,000 random
sell/cancel histories (mask must equal the naive seat after every step), 20,000 random
"offer many bookings to one seat" runs (accepted bookings must be pairwise disjoint), and
additivity of pricing. Plus the hand-worked examples, the 30-segment boundary (no sign-bit
trouble) and rejection of every malformed range. The point of an oracle is that the clever version
is verified against one simple enough to check by reading it.

### 3. "A trip leaves at 22:00 and passes my stop after midnight. Which date do I search?"

The date the passenger *boards*. Trips are indexed by the date the bus leaves its first stop, so
a search for date D reads trips with service date in `[D-4, D]` on routes through both stops,
computes each trip's exact boarding time (departure + that stop's offset), and keeps trips
whose boarding date in IST is D and which have not left. The 4-day look-back comes from the
72-hour route limit. Tested with a 22:00 departure found at stop D on the next day and not on the
first. Dates are compared as calendar strings in a fixed timezone, so server time zone cannot
change results.

### 4. "How does your search cache stay correct?"

It is a version-tag cache. The key includes a per-date counter; invalidation increments the
counters instead of deleting keys. Two benefits: I do not need to know which (from, to) pairs a
change affects, and a slow search that read old data cannot re-insert it after an invalidation
(it writes under the old version that nobody reads). A 20 s TTL bounds staleness for changes the
cache is never told about. Redis failure is a bypass, never an error. And I state the
contract plainly: results can be up to 20 s stale, and that is safe because the atomic seat hold
in Phase 3 is the authority.

*Honest trade-off:* any change invalidates every search on that date range, so under heavy
booking load the hit ratio drops; Phase 6 will measure it, and a per-route counter is the fix.

### 5. "Why can the same trip show up differently on the seat map and in search?"

It cannot, and a test enforces it: for several segment ranges the seat map's free count equals the
search result's `seatsAvailable`, because both call the same pure engine (`seatState`,
`countFreeSeats`). The seat map additionally is *not* cached (single trip, user about to choose).
The engine already takes a "held seats" overlay so Phase 3 can add Redis holds without touching
either endpoint.

## Trade-offs you should be able to explain unprompted

- Bitmask: fast and atomic, but capped at 30 segments and less readable than intervals.
- Pure engine package with no I/O: exhaustively testable, and reusable in Lua-mirroring logic.
- Search is advisory; the hold is authoritative (so stale search is acceptable).
- Version tags vs deleting keys vs TTL only.
- Searching by boarding date costs a 5-day read window; denormalizing per-stop dates is the
  next step if that becomes hot.

## What the process taught me (a good story)

My first run of the integration tests returned empty results for every query that should match.
Instead of guessing, I probed each query directly. `{ "stops.stopId": { $all: [a, b] } }`
returned nothing on the Mongo-compatible server I test locally, while a plain equality on the same
path worked. I replaced it with two equality clauses, which means the same thing and is portable
(and each clause can use the multikey index). In the same debugging session I noticed my test
fixture had 30-minute hops while my expectations assumed 60: a wrong test, not wrong code, and
I fixed the fixture rather than the assertions. Verifying which side is wrong before changing
anything is the habit worth showing.

## Resume bullets (fill placeholders only with numbers you measure)

- Designed and implemented a **segment-based seat inventory engine** (per-seat bitmask over route
  segments) so a single seat can be sold in pieces across a route, verified against a naive model
  with **100,000+ randomized comparisons** and property tests.
- Built **segment-aware trip search and seat-map APIs** (direction-sensitive, boarding-date
  semantics across midnight, per-segment fares, sold-out listing for waitlists) over MongoDB
  multikey and compound indexes; search p95 of **[X] ms** at **[Y] trips** *(measure in Phase 6/7)*.
- Added a **Redis search cache with version-tag invalidation** and bounded staleness that degrades
  gracefully when Redis is down; cache hit ratio **[Z]%** under load *(measure in Phase 6)*.

## Check before moving on

See the summary message for the manual verification list.
