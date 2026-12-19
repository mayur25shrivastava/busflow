# Testing

## Approach

- **Integration first.** API tests boot the real Express app (`createApp`) against a real
  MongoDB and Redis and drive it over HTTP with Supertest. Nothing is mocked except where a
  test deliberately breaks a dependency (the readiness test passes a failing Redis client).
- **Isolation.** Each test file creates a database named `busflow_test_<random>` and drops it
  afterwards, so files cannot see each other's data. Files run serially (`fileParallelism: false`).
- **Unit tests** cover pure logic: zod schemas and the segment cap (`packages/shared`), the
  logger, correlation context and redaction (`packages/observability`), config parsing.

## What exists in Phase 1

| File | Proves |
|---|---|
| `auth.test.ts` | registration/login rules, no user enumeration, forged/expired/`alg:none` tokens rejected, refresh rotation, reuse detection revokes the family, only hashes stored, logout idempotent, admin-only operator creation |
| `rbac.test.ts` | 401 / 403 matrix on every write endpoint, operator data isolation (404 not 403), admin must name the operator, cross-operator trip construction refused |
| `catalog.test.ts` | stops (dedupe by city+name, search is not a regex, delete blocked while used), route validation (5 failure shapes, 31-stop cap), routes frozen once trips exist, bus layout generation and immutability |
| `trips.test.ts` | inventory row per seat, IST service date, price count, bus overlap rules (including back-to-back and 8 simultaneous identical requests -> one winner), edit/cancel semantics, DRAFT recovery never zeroes a sold mask |
| `platform.test.ts` | `/health` vs `/ready` (503 names the failing dependency), request-id handling, error shape, 400 for bad JSON/ids, 413, no internals leaked on 500, config validation |

## What exists in Phase 2

| File | Proves |
|---|---|
| `packages/inventory/test/segments.test.ts` | the roadmap's worked example replayed step by step, 30-segment boundary (no sign bit), every malformed range rejected, adjacent bookings do not conflict, `release` refuses unsold or half-sold segments, fares are additive |
| `packages/inventory/test/seats.test.ts` | seat states (free / held / booked, booked wins), held seats excluded without being marked sold, different segments of one trip see different free seats |
| `packages/inventory/test/oracle.test.ts` | the bitmask agrees with a naive per-segment model: 100,000 random overlap pairs, 50,000 mask values, 10,000 random sell/cancel histories, 20,000 "offer many bookings to one seat" runs (accepted bookings pairwise disjoint), 20,000 pricing splits |
| `apps/api/test/search.test.ts` | direction sensitivity, boarding-date semantics across midnight, ordering, DRAFT/CANCELLED/departed exclusion, a table of 7 segment ranges with hand-computed free-seat counts, sold-out hiding vs `includeSoldOut`, seat map vs search agreement, seat-map error cases, cache MISS/HIT, invalidation on create/edit/cancel/move-across-midnight, documented staleness, Redis-down BYPASS |
| `apps/api/test/dates.test.ts`, `packages/shared/test/schemas.test.ts` | date arithmetic and IST day boundary; search query validation (impossible dates, identical stops) |

## What exists in Phase 3

| File | Proves |
|---|---|
| `packages/state-machine/test` | all 9 legal transitions, **every one of the 39 other (state, event) pairs is rejected**, every state reachable, only `REFUNDED` terminal, no cycles |
| `apps/api/test/hold-store.test.ts` | the Lua script against real Redis: all-or-nothing, disjoint segments coexist, expiry (Redis clock), idempotent re-acquire, extend never shortens, **500 parallel acquires on one seat -> exactly 1 winner**, 500 multi-seat contenders -> granted masks pairwise disjoint and equal to Redis state |
| `apps/api/test/refund-policy.test.ts` | tier boundaries to the millisecond, monotonic, integer rounding down |
| `apps/api/test/bookings.test.ts` | hold/pay/confirm/cancel over HTTP, per-segment sharing, all-or-nothing, validation, idempotent replay / reuse / concurrent same key / Redis state gone, webhook signature (missing, wrong, tampered), dedupe (10 simultaneous deliveries), duplicate and mismatched payments, failed payment frees seats, the durable layer after a Redis wipe, refund tiers, failed refund retried once, ownership |
| `apps/api/test/bookings-concurrency.test.ts` | **500 parallel HTTP holds on one seat -> exactly 1 wins, 499 `SEATS_UNAVAILABLE`**; 500 holds with all 10 segment ranges -> granted ranges pairwise disjoint; 500 multi-seat holds; 100 users racing to pay; 20 simultaneous captures of 20 bookings for one seat -> exactly 1 `CONFIRMED`, 19 refunded |
| `apps/api/test/bookings-time.test.ts` | real 1-second holds: lapsed holds free seats immediately, sweeper, `HOLD_LOST`, late payment confirmed / refunded when held by someone else / refunded when bought by someone else, failed-then-successful retry |
| `apps/api/test/bookings-reconcile.test.ts` | holds rebuilt after a Redis wipe, expired on conflict, orphans removed but in-flight holds kept |

Every booking test ends by checking the database invariants (`assertInventoryConsistent`): no overlapping
`CONFIRMED` bookings per seat, and each seat's mask equals the OR of its confirmed bookings.

## What exists in Phase 4

**`packages/queue/test/queue.test.ts` (19 tests, real Redis):**
200 jobs across 8 competing workers each run exactly once; a delayed job fires exactly once with 10 workers; 100 simultaneous claims
return distinct jobs; a job whose worker stops heartbeating is reclaimed and the stale worker cannot ack it (fencing); a poison job goes
to the DLQ after N attempts; `NonRetryableError` skips retries; dedupe keys hold under 50 simultaneous enqueues; graceful shutdown hands
back unfinished jobs; and a **SIGKILL chaos test**: 300 jobs, child worker processes killed with `kill -9` at random, every job still
completes (at-least-once, no job lost).

**`apps/api/test/waitlist.test.ts` (11):** join rules and limits; offer, pay, convert; strict order and partial fulfilment; a party that
does not fit does not block others; **4 cancellations at once plus 12 concurrent promoters: exactly 4 offers, seats {0,1,2,3} each once,
Redis holds agree, inventory consistent**; offer expiry through the delayed job promotes the next person; leaving while offered; trip
cancellation fan-out (HELD cancelled, CONFIRMED refunded 100%, waitlist closed, notifications); notification idempotency; event replay.

**`apps/api/test/outbox.test.ts` (4):** one event pair per state change even with racing cancels; relay crash after enqueue re-publishes
without duplicate jobs; queue outage keeps rows `PENDING` and records errors, then delivers all; six relays at once publish each event once;
unpaid hold expires via its own job with no sweeper.

**`apps/api/test/chaos.test.ts` (1):** every handler run fails 30% before and 30% after doing its work (seeded, replayable); the end state
is still correct: 4 offers in order, no dead jobs, each notification exactly once.

Worker tests run the real relay, handlers and queue consumer in the test process (`test/worker-world.ts`); nothing is mocked.
The chaos test injects failures at the handler boundary; real process kills are only exercised at the queue-package level.

## How Phase 4 was verified

`pnpm lint`, `pnpm typecheck`, `pnpm build` and `pnpm test` (all packages) passed on MongoDB 7.0.34 (replica set) and Redis 7.0.15 built
from conda-forge; the API suite was run twice with `TEST_MONGO_ATOMIC=1`. Not exercised: `docker compose up` with the new `worker`
service, the GitHub Actions run, and any multi-process end-to-end kill of the API's worker entry.

## What exists in Phase 5

**`apps/api/test/ratelimit.test.ts` (13):** exact burst size; refill rate and capacity cap; sustained rate never exceeded over a longer
run; **300 simultaneous requests against a bucket of 20 admit exactly 20**; independent buckets; cost > 1; fail-open when Redis is down;
idle buckets expire; over HTTP: login brute force gets 10 normal 401s then 429 with `Retry-After`, per-user write limits, a forged token
cannot pick another user's bucket, the webhook is never throttled, search is limited but health is not.

**`apps/api/test/stream.test.ts` (8):** SSE headers and greeting, bad id; a hold reaches every viewer of that trip and no other trip;
**two viewers see a seat go free -> held -> booked -> free** (checked against the REST seat map); a burst of 40 changes coalesces to at most 4
events; Redis unsubscribe when the last viewer leaves; per-IP and process-wide caps; a client with a backed-up buffer is dropped; shutdown
ends all streams.

**`apps/api/test/waitingroom.test.ts` (12):** first `maxActive` admitted and the rest queued in order; a freed slot goes to the head of the
line even if someone at the back polls first; admission order equals arrival order over 25 leave/admit rounds; **200 simultaneous joins admit
exactly `maxActive` with unique queue positions** (checked in Redis too); never more than `maxActive` active under concurrent polling; queued
users who stop polling are dropped; admissions expire; over HTTP: holds are blocked until admitted, the next person is admitted when one leaves
or pays, replays and waitlist offers bypass, only the owning operator can switch it on.

**`apps/web/src/format.test.ts` (4)** unit tests for money, countdown and IST dates.

**`apps/web/e2e/*.spec.ts` (6, Playwright + Chromium, real API + workers + MongoDB + Redis + Vite):** search -> hold -> countdown -> pay -> ticket ->
notification; release and recover a hold from My bookings; **two browsers watch one seat go available -> held -> booked -> available live**;
two browsers race for one seat (exactly one wins, the loser sees why); waiting room queues a passenger and admits them automatically;
sold-out bus: waitlist -> offer -> pay.

Run browser tests with `pnpm e2e` (starts the API with in-process workers on :4100 and Vite on :5174, uses a throwaway database and Redis db 5).
The e2e suite was run 4 times in a row without a failure after the last fix; before that two tests failed on test bugs (not app bugs): ambiguous
selectors and a 10 s timeout shorter than the notification polling interval.

## How Phase 5 was verified

`pnpm lint`, `pnpm typecheck`, `pnpm build`, `pnpm test` and `pnpm e2e` (see the final run in the delivery summary). Not exercised: the new CI
`e2e` job on GitHub Actions, Docker, Firefox/WebKit, real devices, load (no k6 yet: Phase 6).

## What exists in Phase 6

- `packages/loadtest/test/` (46 tests): the invariant checker is tested by feeding it a clean world (must pass) and then one
  corruption at a time (leaked seat bit, missing bits, overlapping holds, phantom/double refund, lost payment, illegal transition,
  stuck job...), each of which must be reported; the mock gateway service (retries, duplicates, forged events, the order-payments endpoint); the histogram (about 1% error)
  and metrics.
- `apps/api/test/invariants.integration.test.ts` (8): the same checker against a real database through `loadSnapshot`: accepts the genuine
  result and detects planted corruption (including a planted Redis hold).
- `apps/api/test/reconcile.test.ts` (10): lost capture confirmed; idempotent; late-payment rules; backoff and stop; provider outage;
  the sweep job; a second capture on an already-captured order; and the two regression tests for the `refundOwn` race (deterministic + 15-iteration concurrent stress).
  The regression tests were verified to FAIL with the fix disabled.
- Whole-system runs (`pnpm sim run`) are not part of `pnpm test` (minutes long); they are the acceptance test for the invariants.

## How Phase 6 was verified

See the delivery summary and [simulator.md](simulator.md) for the exact runs. k6 scripts ran once (see infra/k6/README.md). Not executed: Docker, GitHub Actions.

## What exists in Phase 7

- `apps/api/test/search.singleflight.test.ts` (3): 50 concurrent misses compute once; different keys do not coalesce; a failed computation is not remembered.
- `apps/api/test/metrics.test.ts` (4): token required; route-pattern labels (no ids in series); cache counter; 404 in production without a token.
- `apps/api/test/security.test.ts` (7): headers, operator injection in body and query, body cap, no stack traces, no account enumeration, dev routes absent in production, empty env values.
- `rbac.test.ts`: `/stream/stats` is admin-only.
- Not tests: `apps/api/src/scripts/bench-search.ts` (micro-benchmark) and the before/after load runs in ADR 0021.

## Running

```bash
# needs a MongoDB REPLICA SET (transactions) and Redis reachable (defaults below)
pnpm test
TEST_MONGO_URL=mongodb://127.0.0.1:27017 TEST_REDIS_URL=redis://127.0.0.1:6379 pnpm test
```

`TEST_MONGO_ATOMIC=1` additionally enables the test that fires 10 concurrent refreshes with one
token and expects exactly one winner. It depends on MongoDB applying a filtered `updateOne`
atomically per document, which real MongoDB guarantees. **CI sets it.**

## Honest note on how Phase 1 was verified

The sandbox used to build this phase had no Docker daemon and no MongoDB binary. The suite was
run against **FerretDB 1.24 (SQLite backend)**, a MongoDB-compatible server, plus a real Redis.
A probe showed FerretDB does *not* apply concurrent filtered updates atomically (10 parallel
`updateOne` calls with an `$exists:false` filter modified 2 documents instead of 1), so the one
atomicity-dependent test was skipped locally. Everything else passed there.

What that means for you: run `pnpm test` once against real MongoDB (`docker run -p 27017:27017 mongo:7`)
with `TEST_MONGO_ATOMIC=1` before relying on refresh-token rotation under concurrency. From Phase 3
onward the suite requires real MongoDB as a **replica set** (transactions); FerretDB is not used.

Phase 2 added one more finding of the same kind: `{ "stops.stopId": { $all: [a, b] } }` returned
no rows on FerretDB although the equivalent two-equality `$and` works, so the search query uses
`$and` (same meaning, portable, and each clause can use the multikey index). **Not verified
here:** that MongoDB actually uses the multikey index for this query. Run
`db.routes.find({$and:[{"stops.stopId":ObjectId("...")},{"stops.stopId":ObjectId("...")}]}).explain("executionStats")`
against real MongoDB and look for an `IXSCAN` on `stops.stopId_1`.

Also not exercised in the sandbox: `docker compose up` itself and the GitHub Actions workflow.
Their files were validated (`docker compose config`, YAML parse) and the Dockerfile's runtime
stage was reproduced step by step on the host, but the image was never built.

## How Phase 3 was verified

Run against **real MongoDB 7.0.34** (conda-forge build, single-node replica set `rs0`) and **Redis 7.0.15** in the
build sandbox, because Docker was unavailable. Not exercised there: the `mongo:7` image, `docker compose up`, and the
GitHub Actions workflow (its Mongo step changed to start a replica set). A built `dist/server.js` was started against
the same services (ready probe, unsigned webhook -> 401, dev gateway -> 200) and was confirmed to refuse a standalone MongoDB.

To run MongoDB as a replica set locally: `docker run -d -p 27017:27017 mongo:7 --replSet rs0 --bind_ip_all`, then
`docker exec <id> mongosh --eval 'rs.initiate({_id:"rs0",members:[{_id:0,host:"127.0.0.1:27017"}]})'`.
