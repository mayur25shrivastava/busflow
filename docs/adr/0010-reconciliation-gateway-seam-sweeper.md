# ADR 0010: Reconciliation, the payment gateway seam, and the sweeper

- Status: accepted
- Date: 2026-11-27

## Context

Redis can lose data; processes die between two writes; the payment provider will change.

## Decisions

- **Reconciler (`reconcileHolds`)**: MongoDB wins. Live `HELD`/`PAYMENT_PENDING` bookings missing from Redis are
  re-held for their *remaining* time (`ttl = holdExpiresAt - now`, so it never extends them); if someone else now
  holds the seats the booking is expired. Redis entries whose booking is cancelled, confirmed, expired or absent
  are removed, except entries younger than 30 s with no booking row, which may be a hold request between its Redis
  write and its Mongo insert. Runs at startup and can run any time.
- **Sweeper**: every `SWEEP_INTERVAL_SECONDS` expire lapsed bookings (compare-and-set, so any number of instances
  may run it) and retry pending refunds. Redis ignores expired holds on its own, so correctness never waits for it.
- **`PaymentGateway` interface** (`createOrder`, `refund`, both idempotent on a caller-supplied key). The booking code
  never imports a provider. `MockGateway` is in-process with failure injection; a provider is one adapter file.
- **Transactions need a replica set**: the API refuses to start against a standalone MongoDB.

## Alternatives

Distributed leader election for the sweeper (unneeded, CAS makes duplicate work harmless); per-hold timers or
keyspace notifications for expiry (lost on restart); a message broker for refunds (Phase 4 introduces the job queue).
