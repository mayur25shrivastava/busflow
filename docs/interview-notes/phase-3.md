# Phase 3 interview notes and resume bullets

## Five likely questions

### 1. "Two users click the same seat at the same moment. Walk me through exactly what happens."

Two layers with different jobs. First a **Redis Lua script**: it receives every requested seat key
plus the committed (sold) masks I read from MongoDB, checks each seat against those and against other
bookings' *unexpired* holds, and either writes all holds or none. Redis runs a script to completion
with nothing interleaved, so "check then write across several seats" is atomic without locks. The loser
gets `409 SEATS_UNAVAILABLE` and nothing is held. Second, when the payment is confirmed, a **MongoDB
transaction** sets the seat bits with `updateOne({…, mask: {$bitsAllClear: segMask}}, {$bit: {mask: {or: segMask}}})`
for each seat and compare-and-sets the booking. If another sale got there first the filter matches nothing,
the transaction aborts, and the payer is refunded. Redis decides who *may try*; MongoDB decides what is *sold*.

*Proof:* 500 parallel HTTP requests on one seat produce exactly one 201 and 499 clean 409s; 500 requests across all
ten segment ranges yield granted ranges that are pairwise disjoint; and with Redis deliberately wiped between holds,
20 bookings reach payment and 20 simultaneous captures confirm exactly one and refund 19.

*Alternatives:* MongoDB only (every abandoned browse writes to the primary; correctness would need a sweeper),
Redis only (not durable), Redlock-style locks (fencing problems, more round trips). *Cost:* two systems, plus a reconciler.

### 2. "How do you make 'create a hold' safe to retry?"

The booking id is derived from `sha256(userId:Idempotency-Key)`. A retry targets the same id: if that booking
exists I compare its request to the new one and replay it (or answer 422 if the key was reused for something
different); if not, I acquire the Redis hold *as that booking id* (the script ignores a booking's own entry, so it is
idempotent) and insert the row. Concurrent duplicates all pass the acquire and only one insert wins on `_id`; the others
return it. There is no lock, no TTL to tune, no "in progress" state, and it survives a Redis restart because the
booking row is the record. (My first design was a Redis lock plus a stored response; I dropped it because it
needed all of those extras and lost its memory when Redis did.)

*Trade-off:* a key means one booking forever, so a client needs a new key for a fresh attempt after expiry.

### 3. "A payment webhook arrives twice, late, or after the hold expired. What happens?"

First, authenticity: HMAC over the *raw* bytes with constant-time comparison (so the JSON parser keeps the raw body).
Then dedupe on a unique event id, marking an event processed only after its effects commit, so a crash gets a retry.
Every effect is idempotent regardless (compare-and-set on `(state, version)`, conditional seat updates, refunds keyed by
payment id), so two deliveries racing each other are safe too (tested with 10 at once). For a **late** capture, the state
machine has `EXPIRED -> CONFIRMED`: if the seats are still free I re-take the Redis hold, commit, and confirm; if someone
else holds or bought them I refund in full. A customer who paid must never end with neither a seat nor their money.

*Edge cases covered:* a second different payment on a paid order (refunded), amount mismatch (refunded), unknown order
(acknowledged), `payment.failed` followed by a successful retry (treated as a late capture).

### 4. "Why a state machine, and how do you stop two actors changing a booking at once?"

All legal transitions live in one pure table (`packages/state-machine`) and every write is
`updateOne({_id, state, version}, {$set: {state: next}, $inc: {version: 1}, $push: {history}})`, with `next` computed by
the table. If the webhook, the expiry sweeper and the user all act at once, exactly one compare-and-set matches; the
others re-read and re-decide (that loop is explicit in `applyCapture`). The table is tested exhaustively: all 9 legal
transitions pass and all 39 other (state, event) pairs are rejected. The `history` array is the audit trail.

*Alternatives:* ad hoc `if (state === …)` checks scattered through services (drift and races); pessimistic locks (hold
locks across network calls); event sourcing (more than this needs).

### 5. "Redis restarts and forgets every hold. What breaks?"

Nothing that matters for money: the seat bits are in MongoDB and the sale transaction is conditional on them. What *can*
happen is that two people hold the same seat and both reach payment; only one transaction commits and the other is refunded.
The reconciler narrows that window: at startup (and on demand) it re-creates holds for live bookings for their *remaining* time
(it never extends them), expires a booking whose seats were re-held by someone else in the meantime, and removes Redis entries
whose booking is cancelled, confirmed or gone, while leaving very young entries alone because a hold request may be
between its Redis write and its Mongo insert. MongoDB wins every disagreement because it is the durable store.

*Honest gap:* between the restart and the reconciliation a seat can look free to a second person; that is acceptable only because
the durable layer is the final authority.

## Trade-offs to be ready to defend

- Holds fail closed when Redis is down (503) while search degrades gracefully: availability of browsing vs correctness of holding.
- Refund tiers are fixed constants (a product decision), integer paise rounded down; per-operator policies are later work.
- New holds do not invalidate the search cache (too frequent); confirms and cancels do. Search may overcount held seats for up to 20 s.
- The sweeper is not leader-elected; compare-and-set makes duplicate runs harmless and the design avoids a coordinator.
- Orders are created through an idempotent gateway call before the booking moves to `PAYMENT_PENDING`: a crash between leaves an unpaid order, never an unpaid seat.
- Single-node replica set in tests and Docker proves the transaction semantics, not failover behaviour.

## What the process taught me (a good story)

My refund-tier test failed on its first run (30 hours ahead returned the 90% tier). I resisted editing the
policy: the policy tests were already passing, so I checked the fixture and found my helper added a per-trip hour offset to
"avoid clashes" that were impossible anyway (each trip has its own bus). I fixed the fixture so an explicit time is exact.
Later, two older tests broke because they passed a partial Redis stub into `createApp` and my hold store registered Lua
scripts in its constructor. I made registration lazy rather than changing the tests, since building an app should not need a
working Redis. Both times I identified *which side was wrong* before touching anything.

## Resume bullets (fill placeholders only with numbers you measure)

- Built a **two-layer seat reservation system**: atomic multi-seat holds in **Redis Lua** (Redis clock, lazy expiry) plus
  **MongoDB transactions with conditional bitmask updates** for the durable sale; proven with **500 parallel requests per seat yielding exactly one winner**
  and a Redis-wipe test in which 20 simultaneous payments for one seat confirm exactly one and refund 19.
- Implemented a **booking state machine** (9 legal transitions, 39 illegal pairs exhaustively tested) with compare-and-set
  on `(state, version)`, **idempotent holds** keyed by a derived booking id, and a Redis/Mongo **reconciler**.
- Integrated **signed, deduplicated payment webhooks** (HMAC over raw body, at-least-once safe) with late-payment recovery,
  idempotent refunds and tiered cancellation policy behind a provider-agnostic gateway interface; hold latency p95 **[X] ms** at **[Y] req/s** *(measure in Phase 6)*.

## Check before moving on

See the summary message for the manual verification list.
