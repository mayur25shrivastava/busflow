# ADR 0014: Workers as a second entry point, per-hold expiry jobs, sweeper as safety net

- Status: accepted
- Date: 2026-11-29

## Decisions

- **`apps/api` has two entry points** built from the same code and composed by one `buildServices()`: `server.js`
  (HTTP) and `worker.js` (queue consumer, outbox relay, maintenance timer). Run any number of workers
  (`docker compose up --scale worker=3`). `WORKERS_IN_API=true` runs the worker runtime inside the API process for
  one-process development. A separate `apps/worker` package was rejected: it would duplicate the service wiring.
- **Hold expiry is a delayed job** (`hold.expire` at deadline + 1 s, dedupe key `hold.expire:<id>:<deadline>`).
  Paying extends the hold, so the job re-checks the booking and re-schedules itself if the deadline moved.
- **Redis still decides seat availability** (lazy expiry), so a late or lost expiry job only delays the booking row
  saying `EXPIRED`; it never keeps a seat blocked.
- **The sweeper remains**, now as a job (`sweep` every `SWEEP_INTERVAL_SECONDS`, bucketed dedupe so N workers
  enqueue one): expire lapsed holds, retry pending refunds, promote waiting trips. `reconcile` runs at startup and
  periodically. Events are the fast path, sweeps guarantee eventual correctness if Redis loses the queue.
- **Operator trip cancellation** writes `trip.cancelled` in the same transaction as the status change; a job fans out
  `cancelByOperator` over HELD, PAYMENT_PENDING and CONFIRMED bookings (confirmed ones refunded 100%, regardless of
  the passenger tiers), and cancels the waitlist. A payment captured after the trip was cancelled is refunded.

## Consequences

Two processes to deploy and monitor. Worker metrics exist in-process only (Prometheus export: Phase 7).
