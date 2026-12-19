# ADR 0013: Waitlist fairness and the promoter

- Status: accepted
- Date: 2026-11-29

## Decision

- A waitlist entry is for a trip, a journey (from/to) and a party size. **Order is a strict global `seq`** from an
  atomic counter document, not a timestamp (timestamps tie). At most 5 active entries per user; one active entry per
  (user, trip, journey) via a partial unique index.
- **An offer is an ordinary `HELD` booking** created for the passenger, with the usual hold, payment and expiry paths.
  Nothing about paying, expiring or cancelling is special-cased; the waitlist only reacts to the booking events.
- **The promoter** (`promote(tripId)`) walks `WAITING` entries in `seq` order and tries to hold seats for each.
  A party that does not fit keeps its place and **does not block smaller parties behind it** (skip, not stall).
  The price is that a large party can wait longer than a small one behind it; strict head-of-line blocking would
  waste seats.
- **Concurrency without a lock:** the offer booking id is `bookingIdFor("waitlist", entryId)`, so two promoters
  racing for one entry target the same booking row; the unique id decides, the loser releases the extra seats it
  grabbed, and the entry moves `WAITING -> OFFERED` by compare-and-set. `reconcileHolds` also drops holds on seats a
  booking does not list.
- Offer lifecycle: paid -> `CONVERTED`; hold lapses -> `EXPIRED` (the next person is offered the seats);
  passenger leaves -> `CANCELLED`, seats released; trip cancelled -> `CANCELLED` for everyone.

## Alternatives

A distributed lock per trip (adds a failure mode and a lease to tune); a Redis list as the queue (a second source of
truth for order); auto-booking the waitlisted passenger (needs a stored payment method).

## Consequences

Offers are not instant: event -> relay -> job -> promoter. The sweeper also promotes every trip with waiting
passengers, as a safety net. The advisory "seats are free, book instead" check at join time can be stale by a moment.
