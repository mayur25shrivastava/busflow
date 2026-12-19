# ADR 0017: Virtual waiting room (admission control for hot trips)

- Status: accepted
- Date: 2026-12-01

## Context

At an on-sale moment thousands of people press "hold" together; almost all fail with SEATS_UNAVAILABLE after costing
database and Redis work. We want to limit how many are in the booking funnel for one trip, and make the rest wait in
a fair line, instead of rejecting them at random.

## Decision

An operator switches the waiting room on per trip (`PUT /trips/:id/waiting-room {enabled, maxActive}`). When on, a **new
hold needs an admission**; otherwise `403 WAITING_ROOM_REQUIRED`. Replays of an existing hold and waitlist offers are not gated.

Per trip, three sorted sets and a counter in one cluster slot: `active` (userId, score = admission expiry), `queue`
(userId, score = arrival number from `INCR`, strictly FIFO, no ties), `seen` (userId, score = last poll).

- **Pull-based admission, one Lua script.** Every join/poll first runs `advance`: drop expired admissions, drop queued
  users who stopped polling for `WAITING_ROOM_STALE_SECONDS`, then admit from the HEAD of the line while there is room.
  No background process to schedule, run twice or recover; the line moves exactly when someone is looking at it.
  Polling is the heartbeat, so closing the tab gives up the place (a sleeping laptop is told to rejoin at the back).
- An admission lasts `WAITING_ROOM_ADMISSION_SECONDS` or until the user leaves or a payment of theirs for that trip
  confirms (the confirm event frees the slot early).
- **Fails closed:** if the gate cannot be checked, holds on that trip return 503.
- The browser UI joins on the first 403, polls every 3 s, and places the hold automatically on admission.

## Guarantees and non-guarantees

Strict arrival order of admission; never more than `maxActive` admissions at once (tested under a 200-user stampede). Not
guaranteed: that an admitted user actually buys, fairness across trips, or protection against one person using many accounts.

## Alternatives

Random lottery (fair-ish but frustrating); rejecting with `Retry-After` (thundering herd of retries, no order); a token
issued per user with a signed expiry (stateless, but no queue position and no cap on concurrent admissions); an
external waiting-room service (not the point of the project).

## Consequences

Polling cost: one Lua call per waiting user per 3 s. Position numbers jump when people ahead abandon. A user who leaves in
the middle of a multi-booking session must rejoin. Redis-only state: a Redis restart empties the line (people rejoin).
