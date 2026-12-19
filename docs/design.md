# Design document

Living document. Each phase adds to it. Sections marked *(planned)* describe the target design
from the Phase 0 roadmap and are not implemented yet.

## 1. Goals

Sell the same physical seat in pieces across a route, stay correct under heavy concurrency, and
prove it with a built-in simulator and automatically checked invariants.

## 2. Architecture (as of Phase 5)

```mermaid
flowchart LR
  C[Client / curl] -->|REST /api/v1| API[Express API]
  API --> M[(MongoDB)]
  API -->|search cache, seat holds, readiness| R[(Redis)]
  API --- INV[["packages/inventory<br/>pure bitmask engine"]]
  API --- SM[["packages/state-machine<br/>booking transitions"]]
  API -->|createOrder, refund| G[PaymentGateway interface]
  G --- MG[MockGateway]
  MG -.->|signed webhook| API
```

Redis holds the search cache (Phase 2), the seat holds (Phase 3) and answers the readiness probe;
queues and rate limits arrive in Phases 4-5. *(planned)* Workers, a realtime gateway and the traffic
simulator are added later (see the Phase 0 roadmap). MongoDB must be a replica set (transactions).

### Request pipeline

`helmet` → `cors` → **correlation id** (header + access log) → `express.json` (100 KB cap) →
**async context** → routers → `notFound` → **central error handler**.

The context middleware is deliberately placed *after* body parsing: body-parser resumes the
chain from a socket event callback, and `AsyncLocalStorage` context does not survive that hop.
Entering the context afterwards means every handler, and everything it awaits, logs with the
request's correlation id. (A test in `packages/observability` covers the propagation; the
placement rationale is in `apps/api/src/middleware/context.ts`.)

### Error contract

Every failure has one shape: `{ "error": { "code", "message", "details?", "requestId" } }`.
`AppError` and zod errors map to 4xx; unexpected errors are logged with the stack and returned
as a generic 500; a Mongo duplicate-key error (a unique index beating a racing request) is a 409.

## 3. Data model (Phase 1 collections)

| Collection | Purpose | Indexes |
|---|---|---|
| `users` | passenger / operator / admin; operator's `_id` is its `operatorId` | unique `email` |
| `refreshtokens` | hashed rotating refresh tokens grouped by `familyId` | unique `tokenHash`, `familyId`, `userId` |
| `stops` | shared reference data; `key` = lower-cased `city|name` | unique `key`, `(city,name)` |
| `routes` | ordered stops with `index`, `distanceKm`, `minutesFromStart` | `(operatorId,createdAt)`, multikey `stops.stopId` |
| `buses` | seat layout; each seat has a permanent `seatIndex` | unique `regNo`, `(operatorId,createdAt)` |
| `trips` | bus on a route at a time, one price per segment | `(routeId,serviceDate)`, `(operatorId,departureAt)`, `(serviceDate,status)`, unique `(busId,departureAt)` |
| `seatinventories` | one row per (trip, seat): `mask`, `version` | unique `(tripId,seatIndex)` |
| `bookings` | a user's claim on seats for a segment range; `state`, `version`, `history` | unique `(userId,idempotencyKey)`, `(tripId,state)`, `(userId,createdAt)`, `(state,holdExpiresAt)` |
| `payments` | one per booking (`_id` = booking id) plus one per stray duplicate payment | unique `gatewayOrderId`, sparse unique `gatewayPaymentId`, `(status,updatedAt)` |
| `webhookevents` | every gateway event id seen (dedupe) | unique `gatewayEventId` |

The Phase 0 roadmap lists the remaining collections (waitlist, outbox, ...).

### Invariants enforced in Phase 1

- A route has 2-31 stops, strictly increasing distance and time, the first stop at 0/0, no repeats
  (so at most 30 segments, see ADR 0001).
- A trip has exactly `stops - 1` positive integer prices (paise).
- A bus cannot run two trips whose `[departure, arrival]` windows overlap.
- Routes are frozen once a trip uses them; bus layouts are always frozen.
- Operators only ever see and change their own routes, buses and trips (404 otherwise).

## 4. Authentication and authorization

- **Access token:** JWT, HS256 (algorithm pinned on verify), 15 min, carries `sub` and `role`.
  Verified statelessly. Trade-off: role/deactivation changes apply after expiry.
- **Refresh token:** 32 random bytes, only its SHA-256 is stored, **rotated on every use**.
  Re-presenting a rotated token revokes the whole login family (reuse detection). The rotation
  step is a compare-and-set so concurrent refreshes cannot both win.
- **Passwords:** bcrypt (cost 10, configurable), max 72 chars; login does equal work for unknown
  emails to avoid user enumeration by timing.
- **RBAC:** `requireAuth` + `requireRole(...)` middleware; ownership checks in handlers. Public
  sign-up only creates passengers; operators are created by an admin.
- ADR 0004 records the alternatives.

## 5. Trip creation without transactions

Creating a trip writes the trip plus one inventory row per seat. Instead of a multi-document
transaction, it is a three-step idempotent sequence (insert `DRAFT` → upsert inventory with
`$setOnInsert` → flip to `SCHEDULED`) with a startup recovery sweep. See ADR 0003.

## 6. Segment inventory engine and search (Phase 2)

### The engine (`packages/inventory`)

Pure functions, no I/O. A seat's state on a trip is one integer; a booking is a mask over the
segments it travels; conflict is `occupied & booking != 0`. The same maths will run inside a Redis
Lua script in Phase 3, so the package deliberately avoids anything but 32-bit-safe integer
operations. Correctness is established by comparison with a naive per-segment model over
hundreds of thousands of random cases (`test/oracle.test.ts`). Alternatives and the 30-segment
cap: ADR 0001.

### Search: how a query is answered

`GET /search/trips?from&to&date`

1. **Routes**: routes through both stops (two equalities over the multikey index on
   `stops.stopId`), keeping only those where `from` comes before `to`. Direction matters.
2. **Trips**: `SCHEDULED` trips on those routes with `serviceDate` in `[date-4, date]`, then the
   exact boarding time (`departureAt` + the stop's `minutesFromStart`) is computed and trips are
   kept whose boarding date (IST) is `date` and which have not left. Why this window: ADR 0006.
3. **Availability**: one query reads the `seatinventories` rows of all candidate trips;
   `countFreeSeats` applies the segment mask for the requested stop range.
4. **Display data**: operator, bus and stop names are fetched once for all results, then
   assembled with the fare (sum of segment prices) and times at the passenger's own stops.

Trips with no free seat for the segment are left out unless `includeSoldOut=true`; the waitlist
(Phase 4) needs to see them.

### Seat map

`GET /search/trips/:id/seat-map?from&to` gives each seat's state for that segment range. It uses
the same engine as search and is a test-enforced invariant: the map's free count equals the
search result's `seatsAvailable`. It is never cached.

### Search cache

Redis, version-tag invalidation, 20 s TTL, graceful bypass. Full reasoning and the consistency
contract: ADR 0005. The one sentence to remember: search is advisory, the seat hold in Phase 3
is authoritative, so bounded staleness is safe.

```mermaid
sequenceDiagram
  participant P as Passenger
  participant A as API
  participant R as Redis
  participant M as MongoDB
  P->>A: GET /search/trips?from&to&date
  A->>R: GET search:ver:{date}
  A->>R: GET search:{from}:{to}:{date}:0:v{N}
  alt hit
    R-->>A: cached JSON
    A-->>P: 200 (X-Cache: HIT)
  else miss
    A->>M: routes, trips, inventory, names
    A->>R: SET ... EX 20 (best effort)
    A-->>P: 200 (X-Cache: MISS)
  end
  Note over A,R: any trip change: INCR search:ver:{S..S+4}
```

## 9. Holds, bookings and payments (Phase 3)

### Booking state machine (`packages/state-machine`, the only place transitions are decided)

```mermaid
stateDiagram-v2
  [*] --> HELD: hold
  HELD --> PAYMENT_PENDING: PAY_INITIATED
  HELD --> EXPIRED: HOLD_EXPIRED
  HELD --> CANCELLED: USER_RELEASED
  PAYMENT_PENDING --> CONFIRMED: PAYMENT_CAPTURED
  PAYMENT_PENDING --> EXPIRED: PAYMENT_FAILED / HOLD_EXPIRED
  EXPIRED --> CONFIRMED: LATE_PAYMENT_CAPTURED
  CONFIRMED --> CANCELLED: CANCEL_CONFIRMED
  CANCELLED --> REFUNDED: REFUND_SETTLED
```

Every change is `updateOne({_id, state, version}, {$set:{state}, $inc:{version:1}, $push:{history}})`;
a lost race matches nothing and the loser re-reads and re-decides. `history` is the audit trail.

### Hold -> pay -> confirm

```mermaid
sequenceDiagram
  participant U as Passenger
  participant A as API
  participant R as Redis (Lua)
  participant M as MongoDB
  participant G as Gateway
  U->>A: POST /bookings/hold (Idempotency-Key)
  A->>M: committed masks of the seats
  A->>R: acquire (all seats or none)
  A->>M: re-read masks, insert booking HELD
  U->>A: POST /bookings/:id/pay
  A->>R: extend hold to payment window
  A->>G: createOrder (idempotent)
  A->>M: payment CREATED, booking PAYMENT_PENDING
  U->>G: pays the order
  G->>A: POST /webhooks/payments (signed)
  A->>M: TRANSACTION: seat bits ($bitsAllClear), booking CAS, payment CAPTURED
  A->>R: release hold
```

Why this ordering and these checks are in ADRs [0007](adr/0007-two-layer-seat-protection.md) (two layers),
[0008](adr/0008-idempotent-hold-by-derived-booking-id.md) (idempotency), [0009](adr/0009-webhooks-late-payments-refunds.md)
(webhooks, late payment, refunds) and [0010](adr/0010-reconciliation-gateway-seam-sweeper.md) (reconciliation).

### Invariants checked by the tests, straight from the database

1. No two `CONFIRMED` bookings overlap on one seat of a trip.
2. Every seat's `mask` equals the OR of its `CONFIRMED` bookings' masks (no leaked or missing bits).
3. Refund money never exceeds what was captured, and each refund key reaches the gateway at most once effectively.

### Background work moved to workers in Phase 4

See section 10. The API process no longer runs timers unless `WORKERS_IN_API=true`.

## 10. Job queue, outbox, waitlist and notifications (Phase 4)

```
 API / any service ── Mongo txn: state change + outbox row ──┐
                                                             ▼
                     outbox relay ──enqueue(dedupe outbox:<id>)──▶ Redis queue (wait / active / dead)
                                                             ▲                    │ claim (atomic, Lua)
        delayed jobs: hold.expire, sweep, reconcile ─────────┘                    ▼
                                                                     worker(s): JobHandlers
                       hold.expire · booking.* · inventory.freed · trip.cancelled · sweep · reconcile
                                  │            │              │              │
                              expireIfDue   notify (key)    promote(trip)  fan-out cancel + 100% refund
```

- **Queue** (`packages/queue`, ADR 0011): sorted sets + Lua, visibility timeout with heartbeats, attempts as fencing
  token, jittered exponential backoff, dead-letter set, dedupe keys. At-least-once; no ordering.
- **Outbox** (ADR 0012): events are committed with the state change; the relay publishes them with a dedupe key.
  Every consumer is idempotent and re-reads current state.
- **Waitlist** (ADR 0013): `WAITING -> OFFERED -> CONVERTED | EXPIRED | CANCELLED`. An offer is a normal `HELD`
  booking with a deterministic id per entry, so concurrent promoters cannot double-offer. Strict `seq` order, small
  parties may pass a party that does not fit.
- **Notifications**: `notifications` rows unique on `key`; the e-mail channel is a logging stub that stamps `emailedAt`.
- **Expiry and safety nets** (ADR 0014): per-hold delayed job + periodic `sweep`/`reconcile` jobs.
- **Trip cancellation**: `trip.cancelled` event -> fan-out job cancels and fully refunds every booking.

New collections: `outboxes` (index `(status, createdAt)`), `counters`, `waitlistentries` (unique `seq`, partial unique
`(tripId, userId, fromIdx, toIdx)` for active states), `notifications` (unique `key`).

Invariant added to the Phase 3 list: a seat is never offered to two waitlist entries at once (checked in the tests from
the database and from Redis).

## 11. Real-time, waiting room, rate limiting and the web app (Phase 5)

```
 browser ──GET /search/.../seat-map──▶ API ──▶ Mongo (+ Redis holds)          (source of truth, polled on change)
    ▲  └──EventSource /stream/trips/:id──▶ TripStreamHub ◀── SUBSCRIBE rt:trip:<id> ◀── PUBLISH
    │            "changed" hint (no data)      (1 subscriber/process,                 ▲  from: hold, release (API) and
    └──────── refetch seat map ────────────     refcount per trip, coalesce,           │  booking.* / trip.cancelled handlers (workers, post-commit)
                                                caps, drop slow clients)
 hold ──▶ [waiting room gate: Redis active/queue/seen sets, Lua] ──▶ hold (Phase 3 path)
 every request ──▶ token bucket (Lua, per IP / per user) ──▶ 429 + Retry-After
```

- **Rate limiting** (ADR 0015): atomic token buckets, fail-open.
- **Live updates** (ADR 0016): SSE hints plus REST refetch; the stream is an optimisation, never the source of truth.
- **Waiting room** (ADR 0017): per-trip admission control, strict FIFO, pull-based, fails closed.
- **Web app** (`apps/web`, React 18 + Vite + react-router, no UI library): search, live seat map with hold countdown, waiting
  room panel, simulated-gateway payment, tickets, waitlist (offers resume the held booking), notifications (polled), operator
  dashboard (live occupancy, waiting-room switch, create/cancel trips). Access token in memory + localStorage, one shared
  refresh on `TOKEN_EXPIRED`. One idempotency key per hold attempt, kept across retries and queue admission.
  Colour is never the only seat-state signal (text marker and aria-label). Times are shown in IST.

## 12. Traffic simulator, chaos and verification (Phase 6)

Full guide: [simulator.md](simulator.md). Decisions: ADR 0018 (open-model load), 0019 (invariant verification), 0020 (chaos, reconciliation).

- **Load is open-model**: sessions arrive as a Poisson process at a fixed rate regardless of how the system is doing, and latency is
  measured from the *intended* start time. A closed loop of N users slows down when the server does and hides the problem
  (coordinated omission).
- **Verification is by invariants, not by scripted expectations.** After the run drains, a pure checker reads MongoDB, Redis and the
  payment gateway's own ledger and verifies: I1 inventory (seat bits equal CONFIRMED bookings, nothing sold twice), I2 money
  (captured = tickets + refunds + retained fees, no lost/double/phantom refunds), I3 lifecycle (every booking followed a legal
  state-machine path), I4 holds (Redis holds belong to live bookings, never overlap or cover sold seats), plus quiescence.
  The checker has its own tests that feed it corrupted data and require it to object.
- **Chaos uses real processes**: API, workers and a standalone mock gateway are OS processes; chaos is `SIGKILL`, Redis
  restart (with or without data), and a webhook storm (delay, duplicate, drop, reorder, forge, double pay, refund failures).
- **Provider reconciliation** (new in the API): the sweeper asks the payment provider what it holds for an order and feeds any
  capture through the same idempotent `applyCapture` the webhook uses. A webhook is a hint, not a guarantee. Both unpaid and
  already-settled payments are re-checked on an exponential backoff, up to 8 looks.
- The simulator found three real money bugs (ADR 0020): lost webhooks leaving customers charged with no ticket; a race in
  `refundOwn` when two captures of one order are processed together; and reconciliation ignoring orders already marked captured.

## 13. Hardening (Phase 7)

- **Search read path** (ADR 0021): held-seat overlays are fetched in parallel (one wait instead of one per trip) and concurrent cache misses on a key share one computation. Measured before/after, not assumed.
- **Metrics** (ADR 0022): `GET /metrics`, route-pattern labels (bounded cardinality), token-protected, off in production unless a token is set. Queue depth and SSE connections are gauges sampled at scrape time.
- **Security review** (`security.md`): operational endpoints are no longer public, regression tests for injection, size caps, enumeration and headers, dependency audit with the open items stated.
- **Config**: empty environment values count as unset (compose passes `""`).
- **Images**: an nginx-served web image that proxies `/api` (SSE-safe: no buffering, long read timeout) and a compose service for it. Not built here.

## 7. Observability (Phase 1 slice)

- pino JSON logs with `service`, ISO timestamps, secrets redacted, and `correlationId`/`userId`
  stamped on every line from async context. One access-log line per request (`/health`,
  `/ready` at debug level).
- `X-Request-Id` accepted if it looks safe, else generated; echoed in the response and in error bodies.
- `/health` (liveness, no dependencies) and `/ready` (Mongo + Redis, 503 on failure).
- Prometheus metrics and Grafana arrive in Phase 7. *(planned)*

## 8. Known limitations at this point

- No rate limiting yet (Phase 5): login is not throttled, and **one user can hold many seats by using many
  Idempotency-Keys** (each booking is capped at 6 seats, the number of bookings per user is not).
- Trip edits (e.g. moving the departure) still ignore existing bookings. (Cancelling a trip now fans out, Phase 4.)
- The bus-overlap check is check-then-insert: two simultaneous requests for *different but overlapping*
  departure times can both pass it; the unique `(busId, departureAt)` index only stops identical instants.
- Search results are cached for up to 20 s. Confirmations and cancellations invalidate the cache; new
  *holds* do not (they are high-frequency), so held-seat counts in search can lag by up to the TTL. The hold
  itself is always authoritative.
- Payments use the in-process `MockGateway`. No real provider adapter; the separate mock-gateway service with
  delayed/duplicated deliveries is planned for Phase 6. Webhooks have no timestamp tolerance (replays are
  stopped by event-id dedupe), and `webhookevents` is never pruned.
- Booking history is only exposed through the API per booking; there is no admin view of bookings yet.
- The sweeper compares `holdExpiresAt` (set from Redis's clock) with the app server's clock; skew only makes
  the booking row expire slightly early/late, never the seat (Redis decides that).
- If Redis is down, holds fail closed (503) while search keeps working from MongoDB.
- Search and seat-map endpoints are public and unthrottled (Phase 5). A search reads up to five days of trips on
  matching routes and filters in memory (ADR 0006); capped at 100, repeats cached. Not benchmarked (Phase 6/7).
- Dependencies in the Docker image are installed from `package.json` ranges (no lockfile inside the image).
- Not verified here: `docker compose up` and the GitHub Actions workflow (the build environment had no Docker or
  GitHub access). Tests ran on MongoDB 7.0.34 (single-node replica set) and Redis 7.0.15.

### Added in Phase 4

- The queue is **at-least-once and unordered**; correctness comes from idempotent handlers, not from the queue.
- Notifications' e-mail channel is a stub (log + `emailedAt`); there is no real provider or retry policy per channel.
- Workers are a second entry point of `apps/api`, not a separate deployable; metrics are in-process only (Phase 7).
- The `outboxes` and finished-job data are not pruned yet; queue jobs for finished work are deleted, outbox rows remain.
- Redis without persistence loses queued jobs on restart; the outbox re-publish only covers rows not yet `PUBLISHED`, and
  `sweep`/`reconcile` recover the rest (expiry, refunds, promotion), at the cost of delay. Cancellation notifications
  already `PUBLISHED` are not re-sent.
- Waitlist offers are polled/evented, not instant; a large party can wait longer than a small one behind it (ADR 0013).
- The single `waitlist` counter document is a write hotspot at very high join rates (fine at this scale).
- Not verified: Docker image build for the worker (`docker compose up --scale worker=N`), GitHub Actions. Tests ran on
  MongoDB 7.0.34 and Redis 7.0.15 built from conda-forge. No throughput or latency numbers have been measured.

### Added in Phase 5

- Rate-limit numbers are judgement calls, not tuned from load tests; the IP key is the full address (IPv6 /64 not grouped).
- `GET /stream/stats` is public; connection caps (5000/process, 20/IP) are unmeasured guesses.
- A hold that lapses by Redis TTL alone changes the seat map immediately but pushes the live update only when the
  `hold.expire` job runs (about a second later). Viewers still see the right data on any refetch.
- The waiting room lives only in Redis: a Redis restart empties the line. Polling is every 3 s per waiting user.
- The frontend is not deployed by Docker/compose (served by Vite in dev; no production image or reverse-proxy config yet),
  has no component tests (only a small formatter unit test and the Playwright specs), and notifications are polled, not pushed.
- The payment step in the UI uses the dev gateway endpoint (not mounted in production); a real checkout is out of scope.
- Browser tests ran in Chromium only, against MongoDB 7.0.34 and Redis 7.0.15 from conda-forge. Not verified: GitHub Actions
  (the new e2e job), Docker builds, other browsers, mobile layouts beyond the CSS breakpoint, accessibility audit with a screen reader.

### Added in Phase 6

- All simulator numbers come from ONE 2-vCPU machine running the load generator, API, two workers, the gateway, MongoDB and Redis
  together. They show behaviour and the saturation knee on that box; they are not production capacity.
- The simulator shortens hold, payment, sweep and offer timers and keeps rate limiting off by default so runs finish in minutes.
- Reconciliation looks at an order at most 8 times; anything older is for the provider's daily settlement report (not built).
  It only repairs what our own records point at: a provider payment for an order we never created is out of scope.
- The checker does not verify waitlist fairness or notification delivery. I4 checks live holds, and after a clean drain there are none, so its
  detection is proven by tests rather than by the big run.
- The k6 scripts in `infra/k6` were run once each (thresholds passed) but not as a benchmark. Docker, GitHub Actions and
  non-Chromium browsers remain unverified.

### Added in Phase 7

- Docker images (API, worker, web) and `docker-compose.yml` have never been built or run by me (no Docker daemon available); Prometheus and nginx configs were not run either.
- Workers expose no metrics port; reconciliation and job outcomes are visible only through the API's queue gauges and logs.
- Open dependency advisories: `zod` (production, high; needs the zod 4 migration) and dev tooling (`vitest`, `vite`): see `security.md`.
- The search speed-up numbers are single runs on a shared 2-vCPU machine. Single-flight is per process, not distributed.
- Mongo-side search cost is untouched (about 30 ms of the 42 ms miss at 100 trips); next candidates are projecting less inventory data or precomputing availability.
