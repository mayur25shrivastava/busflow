# ADR 0008: Idempotent holds through a booking id derived from (user, Idempotency-Key)

- Status: accepted
- Date: 2026-11-27

## Context

Clients retry: a timeout does not tell them whether the hold was created. A retry must return the
same booking, never a second hold, and concurrent duplicates must collapse into one.

## Options

1. **Redis lock + stored response** (Stripe-style): `SET NX` a key, store the response, replay it.
   Needs TTL choices, an "in progress" state with its own error, and loses its memory when Redis does.
2. **Separate idempotency collection** with a unique index. Durable, but another write per request
   and another thing to keep consistent with the booking.
3. **Derive the booking `_id` from `sha256(userId:key)` (chosen).**

## Decision

`bookingId = first 12 bytes of sha256("<userId>:<Idempotency-Key>")`. The hold flow is: if a booking
with that id exists, compare its request (trip, stops, seats) and replay it (200, header
`Idempotent-Replayed: true`) or answer 422 `IDEMPOTENCY_KEY_REUSED` when the request differs;
otherwise acquire the Redis hold *as that booking id* and insert the booking. The Lua script ignores
a booking's own entry, so concurrent duplicates all "succeed" at acquiring; the insert's unique `_id`
lets exactly one create the row and the rest return it. Also a unique index on `(userId, idempotencyKey)`.

## Consequences

- Durable, no lock, no TTL, survives Redis loss (tested), keys are per user.
- A key maps to one booking forever: after it expires the client needs a new key to try again.
- The key is required on `POST /bookings/hold`; payment start and cancel are naturally idempotent by state.
- The error code `IDEMPOTENCY_IN_PROGRESS` is reserved but unused: no request ever has to wait.
