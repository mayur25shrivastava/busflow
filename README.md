# BusFlow: segment-based bus booking platform

> A bus booking platform where a seat can be sold in pieces across a route, with waitlist
> auto-promotion, safe under heavy concurrent load, plus a built-in traffic simulator to prove it.

A bus runs a route with ordered stops (A → B → C → D → E). A seat is not simply taken or free:
it can be sold A→C and resold C→E. Two bookings conflict only if their segments overlap.

## Status

| Phase | Scope | State |
|---|---|---|
| **1** | Foundations: monorepo, Docker, auth/RBAC, catalog CRUD, config, logging, CI | **done** |
| **2** | Segment inventory engine and search | **done** |
| **3** | Holds, booking state machine, payments, refunds | **done** |
| **4** | Job queue, outbox, waitlist, notifications | **done** |
| **5** | Real-time updates, waiting room, rate limiting, React frontend | **done** |
| **6** | Traffic simulator, chaos mode, invariant checker, payment reconciliation | **done** |
| **7** | Hardening: search tuning, Prometheus metrics, security pass, production images; resume kit | **done** |

## Quick start

Requirements: Node 22+, pnpm 10 (`corepack enable`), and either Docker or local MongoDB + Redis.

### With Docker (whole stack)

```bash
cp .env.example .env            # then set JWT_ACCESS_SECRET (32+ chars), WEBHOOK_SECRET (16+), ADMIN_EMAIL, ADMIN_PASSWORD
docker compose up --build
curl localhost:4000/ready       # {"status":"ready","checks":{"mongo":true,"redis":true}}
```

MongoDB runs as a single-node replica set (needed for transactions from Phase 3). Its port is
not published to the host because replica-set clients must resolve the member name `mongo`.

The compose file also starts the web app behind nginx at http://localhost:8080 (`/api` is proxied to the API). **These images have never been built by me**: no Docker daemon was available in my environment (I only checked the dependency-install step by reproducing it outside Docker).

### Without Docker (API on your machine)

```bash
pnpm install
cp .env.example .env            # MONGO_URL / REDIS_URL must point at running instances
pnpm dev:api                    # http://localhost:4000, restarts on change
pnpm --filter @busflow/api worker   # in a second terminal: job queue, outbox relay, waitlist, notifications
                                    # (or set WORKERS_IN_API=true to run them inside the API process)
pnpm dev:web                    # third terminal: http://localhost:5173 (Vite proxies /api to :4000)
pnpm seed:demo                  # optional: operator + stops + route + bus + a trip for tomorrow
```

Demo operator after seeding: `operator@demo.busflow.dev` / `demo-operator-pass`.

### Simulate traffic and chaos (Phase 6)

```bash
pnpm --filter @busflow/api build                      # the simulator runs the built API/worker as real processes
pnpm sim run --users 2000 --rate 20 --chaos full      # needs MongoDB (replica set) + Redis running locally
pnpm sim run --users 10000 --rate 20 --trips 20 --chaos full   # the "done when" run (about 10 minutes)
pnpm sim check --mongo URL --redis URL --gateway URL  # verify the invariants on a system you already have
```

Live dashboard at http://localhost:4400 while it runs. Exit code 0 only if every invariant holds. Details, flags and
results: [docs/simulator.md](docs/simulator.md).

### Use the web app (Phase 5)

With the API and worker running (or `WORKERS_IN_API=true`) and `pnpm seed:demo` done, run `pnpm dev:web` and open
http://localhost:5173. Sign in as the demo operator to see the dashboard (live occupancy, waiting-room switch, cancel trip),
or register a passenger: search a journey, pick seats (the map updates live when anyone else books), hold, pay through the
simulated gateway, and see your tickets, waitlist and notifications. Open the same trip in two browsers to watch seats change.
Browser tests: `pnpm --filter @busflow/web exec playwright install chromium` once, then `pnpm e2e` (needs local MongoDB replica set + Redis).

### Try the booking flow with curl (Phase 3)

With the API running outside Docker (`NODE_ENV=development`, so the dev gateway endpoint is mounted), after `pnpm seed:demo`:

```bash
API=http://localhost:4000/api/v1
# 1. a passenger
curl -s -X POST $API/auth/register -H 'content-type: application/json' \
  -d '{"email":"me@example.com","password":"correct-horse-battery","name":"Me"}'
TOKEN=<accessToken from the response>
# 2. find a trip, then its seat map (ids come from the search response)
curl -s "$API/search/trips?from=<stopId>&to=<stopId>&date=<YYYY-MM-DD>"
# 3. hold seats (the same Idempotency-Key can be retried safely)
curl -s -X POST $API/bookings/hold -H "authorization: Bearer $TOKEN" -H 'Idempotency-Key: demo-hold-0001' \
  -H 'content-type: application/json' -d '{"tripId":"...","from":"...","to":"...","seatIndexes":[0,1]}'
# 4. start payment -> orderId, then play the customer's payment (dev only)
curl -s -X POST $API/bookings/<bookingId>/pay -H "authorization: Bearer $TOKEN"
curl -s -X POST $API/dev/mock-gateway/pay -H 'content-type: application/json' -d '{"orderId":"<orderId>","amount":<amount>}'
curl -s $API/bookings/<bookingId> -H "authorization: Bearer $TOKEN"     # state: CONFIRMED
```

Against the Docker stack (`NODE_ENV=production`) the dev endpoint is not mounted; send a signed webhook yourself:
`BODY='{"id":"evt_demo0001","type":"payment.captured","createdAt":"2026-01-01T00:00:00.000Z","data":{"orderId":"<orderId>","paymentId":"pay_demo1","amount":<amount>,"currency":"INR"}}'`,
`SIG=sha256=$(printf %s "$BODY" | openssl dgst -sha256 -hmac "$WEBHOOK_SECRET" -hex | sed 's/^.* //')`, then
`curl -X POST localhost:4000/api/v1/webhooks/payments -H "x-signature: $SIG" -H 'content-type: application/json' -d "$BODY"`.

## Commands

| Command | What it does |
|---|---|
| `pnpm lint` | ESLint (typescript-eslint) over the whole repo |
| `pnpm typecheck` | `tsc --noEmit` in every package, strict mode |
| `pnpm build` | Bundles the API and the worker to `apps/api/dist` (tsup) |
| `pnpm dev:web` / `pnpm e2e` | Vite dev server / Playwright browser tests |
| `pnpm test` | All unit and integration tests. Integration tests need MongoDB and Redis (see below) |

### Running the tests

Integration tests boot the real Express app against a real MongoDB **replica set** (transactions) and Redis, each test file in
its own throwaway database. Defaults are `mongodb://127.0.0.1:27017` and `redis://127.0.0.1:6379`;
override with `TEST_MONGO_URL` and `TEST_REDIS_URL`. Set `TEST_MONGO_ATOMIC=1` when the database
is real MongoDB (CI does) to also run the tests that depend on per-document atomic updates.
See [docs/testing.md](docs/testing.md).

## Repository layout

```
apps/api/                Express API (auth, RBAC, catalog, search, holds, bookings, payments, waitlist, notifications)
                         + worker entry (queue consumer, outbox relay, maintenance)
packages/shared/         zod schemas, constants, error codes (shared by API and, later, web)
packages/inventory/      pure segment-bitmask engine: masks, seat states, fares (no I/O)
packages/state-machine/  pure booking state machine (the only place transitions are decided)
apps/web/                React + Vite frontend (passenger flow, operator dashboard) and Playwright tests
packages/queue/          Redis job queue: delayed jobs, retries, DLQ, crash recovery (Lua), no BullMQ
packages/observability/  pino logger + AsyncLocalStorage correlation-id context
packages/loadtest/       traffic simulator, chaos controller, mock payment-gateway service, invariant checker (`pnpm sim`)
infra/prometheus/        minimal Prometheus scrape config (not run here)
infra/k6/                k6 scripts for HTTP-level load (written, NOT yet executed: see its README)
docs/                    design.md, api.md, testing.md, adr/, interview-notes/
```

Workspace packages are source-only (`main` points at `src/index.ts`); the API bundler inlines
them. See [ADR 0002](docs/adr/0002-monorepo-source-only-packages.md).

## API at a glance

Base path `/api/v1`. Full reference: [docs/api.md](docs/api.md).

| Area | Endpoints |
|---|---|
| Auth | `POST /auth/register` · `login` · `refresh` · `logout` · `GET /auth/me` · `POST /admin/operators` (admin) |
| Stops | public `GET /stops`, `GET /stops/:id` · operator/admin `POST` · admin `PATCH`, `DELETE` |
| Routes, Buses | operator/admin CRUD, scoped to the owning operator |
| Trips | operator/admin: create, list, get, `PATCH`, `POST /trips/:id/cancel` |
| Search (public) | `GET /search/trips?from&to&date[&includeSoldOut]` · `GET /search/trips/:id/seat-map?from&to` |
| Bookings (signed in) | `POST /bookings/hold` (needs `Idempotency-Key`) · `POST /bookings/:id/pay` · `POST /bookings/:id/cancel` · `GET /bookings`, `/bookings/:id` |
| Payments | `POST /webhooks/payments` (HMAC-signed, called by the gateway) · dev-only `POST /dev/mock-gateway/pay` |
| Waitlist (signed in) | `POST /waitlist` · `GET /waitlist` · `DELETE /waitlist/:id` |
| Notifications | `GET /notifications` · `POST /notifications/:id/read` · `POST /notifications/read-all` |
| Waiting room (signed in) | `POST/GET/DELETE /waiting-room/:tripId` · operator `PUT /trips/:id/waiting-room` |
| Live updates | `GET /stream/trips/:id` (Server-Sent Events) |
| Admin queue | `GET /admin/queue` (stats + dead jobs) · `POST /admin/queue/dead/:id/retry` |
| Ops | `GET /health` (liveness) · `GET /ready` (Mongo + Redis) · `GET /metrics` (Prometheus; token-protected, off in production without `METRICS_TOKEN`) · admin `GET /stream/stats` |

## Documentation

- [Design doc](docs/design.md): architecture and how it evolves per phase
- [Security notes](docs/security.md) · [Resume kit and interview prep](docs/resume-kit.md)
- [Simulator and chaos](docs/simulator.md): how to run it, what it checks, what it found
- [ADRs](docs/adr/): architecture decision records
- Interview notes and resume bullets: [Phase 1](docs/interview-notes/phase-1.md) · [Phase 2](docs/interview-notes/phase-2.md) · [Phase 3](docs/interview-notes/phase-3.md) · [Phase 4](docs/interview-notes/phase-4.md) · [Phase 5](docs/interview-notes/phase-5.md) · [Phase 6](docs/interview-notes/phase-6.md) · [Phase 7](docs/interview-notes/phase-7.md)
