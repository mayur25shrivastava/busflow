# ADR 0019: Verify a run by invariants over the final state, not by expected outputs

- Status: accepted
- Date: 2026-12-03

## Context

Random traffic plus random failures has no "expected result" to compare against: which of two racing passengers
wins a seat is legitimately arbitrary. But some facts must hold in *every* correct run. A latency number says the
system is fast; only a correctness check says it is right.

## Decision

After traffic stops and chaos is switched off, the runner waits for the system to **drain** (no outbox rows, no due or
active jobs, no unfinished bookings, refunds or webhooks), takes a **snapshot** (`invariants/snapshot.ts`: raw MongoDB
collections, the Redis holds and queue, and the *payment provider's own ledger*) and runs a **pure function**
(`invariants/check.ts`) over it:

| | Invariant |
|---|---|
| I1 Inventory | each seat's sold bits equal exactly the OR of its CONFIRMED bookings; no two CONFIRMED bookings overlap on a seat |
| I2 Money | every payment the provider captured is a ticket, a refund, or a retained cancellation fee; nothing refunded twice, over-refunded or refunded without a capture; every ticket rests on a payment the provider really captured; our-fault refunds are full; `captured - refunded - tickets = retained fees` |
| I3 Lifecycle | each booking's history is a legal walk of the state machine, chained, ending in its current state, `version = transitions`; nothing stuck in HELD/PAYMENT_PENDING, no unfinished waitlist offers |
| I4 Holds | live Redis holds belong only to holding bookings, match their masks, never overlap, never cover sold bits |
| Q Quiescence | outbox, queue, dead letters and gateway deliveries are all empty (otherwise "not yet" could masquerade as "passed") |

Plus a **live sentinel** during the run (overlapping CONFIRMED bookings; safe mid-traffic because that state can never
legitimately exist, and re-verified before it is reported) and per-request checks (idempotent replays must return
the same booking; forged webhooks must get 401).

The money invariant uses the *gateway's* ledger as the source of truth. Our own database agreeing with itself proves
nothing about money that moved elsewhere.

**The checker is code, so it is tested.** 30 unit tests feed it deliberately corrupted snapshots and assert each
corruption is noticed *by the right rule*; 8 integration tests do the same against the real database through the real
snapshot loader (flip a seat bit, roll back a payment, tamper with an audit trail, plant a Redis hold, clone a
booking). A checker that always says "ok" is worse than none.

## Alternatives

Compare with a sequential model of the same requests (impossible: concurrency changes the answers); assert only on
HTTP responses (misses damage nobody was told about); continuous checking during the run (the snapshot is not atomic
across MongoDB, Redis and the gateway, so most invariants would false-positive, hence only the monotone sentinel runs live).

## Consequences

- A pass means "the facts above hold", not "the system is correct". Not covered: fairness of waitlist order, user-visible
  latency promises, notification delivery (emails are a stub), that the provider's ledger itself is right.
- `I4` checks 0 facts after a clean drain (no holds should remain). Its detection logic is exercised by the tests, not by
  the post-run state.
