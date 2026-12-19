# BusFlow resume kit

Everything here is traceable to something in this repository. Numbers marked **[measured here]** come from runs on ONE shared 2-vCPU machine (the load
generator, API, workers, gateway, MongoDB and Redis together), so quote them with that context or re-measure on your own hardware. `[X]` means I did not measure it.

## One-liner

BusFlow: a segment-based bus booking platform (a seat can be sold A to C and resold C to E) with Redis seat holds, MongoDB transactions, a custom Redis job queue, waitlist auto-promotion, live updates, and a traffic and chaos simulator that proves money and inventory stay correct.

## Stack

TypeScript (strict), Node/Express 5, MongoDB 7 (replica set, transactions), Redis 7 (Lua), React + Vite, Server-Sent Events, Vitest, Playwright, k6, Prometheus client, Docker/nginx (written, not run), pnpm monorepo.

## Resume bullets (pick 4 to 6)

1. Designed a segment-based seat inventory (per-seat bitmask over route segments) so overlapping bookings are rejected and non-overlapping ones coexist; covered by unit tests and checked by an invariant checker over [10,000]-passenger runs.
2. Built Redis Lua seat holds with TTL and a booking state machine with compare-and-set versioning; concurrency tests fire [X] simultaneous requests at the same seat and assert exactly one winner.
3. Implemented payments end to end: HMAC-signed, de-duplicated webhooks, idempotent refunds, and provider reconciliation with exponential backoff after chaos testing showed lost webhooks could charge customers with no ticket.
4. Wrote a Redis job queue (delayed jobs, retries, dead-letter queue, crash recovery in Lua) and a transactional outbox; handlers are idempotent so at-least-once delivery is safe.
5. Built a traffic and chaos simulator (open-model Poisson load without coordinated omission, SIGKILL of workers/API, Redis restart/wipe, duplicate/delayed/forged webhooks) and an invariant checker with its own corruption tests; a 10,000-passenger full-chaos run ended with all four invariants holding **[measured here]**.
6. Found and fixed three money-correctness bugs with the simulator (lost webhooks, a concurrent double-capture race, a reconciliation blind spot), each with a regression test verified to fail without the fix.
7. Profiled and tuned search (parallel Redis overlay, single-flight cache misses): at a saturating 40 sessions/s load, errors fell from about 3% to 0% and overall p95 from about 15 s to 1.6 s **[measured here, A/B in one session]**.
8. Added real-time seat updates over SSE, a virtual waiting room and token-bucket rate limiting, Prometheus metrics, and a security pass with regression tests; React frontend with [6] Playwright end-to-end tests.

Numbers you may quote with the context above: 10,000 distinct passengers, about 48k requests in 10 minutes with p95 53 ms and p99 145 ms and 0.8% errors (all from injected outages) under full chaos; 4 invariants over about 11,000 checked facts; test counts at delivery: api 262, loadtest 46, queue 19, inventory 30, state-machine 17, shared 10, observability 5, web 4, plus 6 Playwright tests.

## Claims to avoid

- Production capacity, requests per second "at scale", or anything about uptime: none of that was measured.
- "Deployed", "containerised and running": the Docker images were never built or run by me.
- "Zero vulnerabilities": there is an open `zod` advisory and dev-tool advisories (docs/security.md).
- "Exactly-once": the queue is at-least-once; exactness comes from idempotent handlers.

## Ten questions the project should let you answer (one-line answers; details in docs/interview-notes/)

1. How do you stop two people booking the same seat? Redis Lua hold (atomic check-and-set on the segment mask) then a Mongo transaction that re-checks the committed mask; the Redis hold is a fast gate, MongoDB is the authority.
2. What if Redis loses its data? A reconciler rebuilds holds from MongoDB; MongoDB wins every disagreement. Tested by a Redis wipe in the chaos run.
3. How do you handle duplicate or lost payment webhooks? Signed + de-duplicated by event id; and because webhooks can be lost, reconciliation asks the provider.
4. Why a custom queue? To own the semantics (visibility timeout, DLQ, crash recovery) and show them under test; the trade-off is maintenance versus BullMQ.
5. How does the waitlist promote fairly? FIFO by sequence with offers that expire; fairness is not verified by the checker.
6. How do you measure load honestly? Open model, intended-start latency, generator-lag monitoring.
7. How do you know it is correct after chaos? Invariants over the database plus the provider's ledger, and tests that corrupt the data to prove the checker notices.
8. What did chaos find? Three money bugs (ADR 0020).
9. What would you do next? Real hardware benchmarks, worker metrics, zod 4 and vitest upgrades, run the Docker path, a settlement-report comparison.
10. What are the project's biggest weaknesses? Single-machine numbers, mock payment provider, unrun images, no pen test.
