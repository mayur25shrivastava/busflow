# Phase 5 interview notes and resume bullets

## Five likely questions

### 1. "How do two browsers see the same seat change live? Why SSE, and what do you push?"

Seat changes publish a tiny hint on a Redis pub/sub channel per trip; each API process holds one subscriber, reference-counted per trip, and fans the
hint out to its open SSE connections. The hint carries **no seat data**: the browser refetches the normal REST seat map. So the REST endpoint stays the
single source of truth, and a lost, duplicated or reordered hint costs at most one extra refetch. On every (re)connect the server sends `hello`, which
also triggers a refetch, repairing anything missed during a disconnect. SSE over WebSocket because traffic is one-way, it is plain HTTP (existing auth,
CORS, rate limits, proxies) and `EventSource` reconnects by itself.

*Backpressure:* per-client coalescing (a burst of 40 changes became at most 4 events in a test), dropping a client whose socket buffer passes 64 KB, and
connection caps per IP and per process. *Proof:* a test where two viewers watch one seat go free -> held -> booked -> free (confirmed against the REST map),
and the Playwright version of it with two real browser contexts.

*Trade-offs:* each change costs every watcher one GET (bounded by coalescing); a hold that expires by TTL alone is pushed only when the expiry job runs, about
a second later; ~6 connections per browser per host on HTTP/1.1; caps are unmeasured guesses.

### 2. "Walk me through your rate limiter. Why a token bucket, and what if Redis is down?"

Token bucket: capacity = allowed burst, refill = sustained rate. One Lua script does read, refill, spend and write atomically (so concurrent requests cannot
spend the same token), uses Redis `TIME` (no clock skew between app servers) and integer milli-tokens (no float drift). A fixed window lets 2x the limit
through at the window edge; a sliding log costs memory per request; a leaky bucket would flatten legitimate bursts such as a page firing several requests.
Keys: IP for anonymous and auth endpoints, **verified** user id for mutations (a forged token falls back to the caller's IP, tested). The IP is the socket
address unless `TRUST_PROXY_HOPS` says how many proxies to trust, because trusting `X-Forwarded-For` blindly lets clients pick their bucket.

*Redis down:* **fail-open** (log and allow). Rate limiting protects capacity and must not itself cause an outage; holds fail closed anyway because they need Redis.
*Proof:* 300 simultaneous requests against a bucket of 20 admit exactly 20; refill rate and sustained-rate tests.

*Trade-offs:* the numbers are judgement calls, untuned until Phase 6 load tests; one extra Redis round trip per request (unmeasured); IPv6 not grouped by /64.

### 3. "What is the waiting room for, and how do you keep it fair without a background process?"

Purpose: at an on-sale moment thousands hold at once and most fail; admission control caps how many are in the funnel per trip and queues the rest. State per
trip is three sorted sets (active admissions with expiry, queue ordered by an `INCR` arrival number, last-seen) and everything is one Lua script. It is
**pull-based**: each join or poll first expires admissions, drops queued users who stopped polling, then admits from the head of the line while there is room.
So there is no timer or worker to schedule, duplicate or recover; the line moves when someone is looking at it, and polling doubles as the heartbeat.
Order comes from a counter, not timestamps (ties are impossible). The gate on `hold` only reads the admission set.

*Proof:* 200 simultaneous joins admit exactly `maxActive` with unique positions 1..180 (checked in Redis too); admission order equals arrival order over 25
leave/admit rounds; a back-of-line user polling first cannot jump the queue; abandoned users are dropped; the HTTP test shows the real hold being refused until
admitted, and a confirmed payment freeing the slot early.

*Trade-offs:* a poll per waiting user per 3 s; a Redis restart empties the line; admitted users can sit on a slot until it expires; it does not stop one person using
many accounts; it fails closed (503) when the gate cannot be checked.

### 4. "Your UI holds seats and pays. How do you avoid double holds when the network flakes or the waiting room delays the request?"

One idempotency key per hold *attempt*, kept in a ref and reused for every retry, including the automatic retry after the waiting room admits the user; it changes
only when the seat selection changes. The server derives the booking id from (user, key), so a repeat returns the same booking (HTTP 200 with
`Idempotent-Replayed`) and never a second hold (Phase 3). The held booking lives on the server, so a page reload recovers it from My bookings ("Continue" resumes
the hold with its remaining time); the countdown is computed from the server's `holdExpiresAt`, not from a local timer start. If someone else takes a seat while you
are choosing, the live map removes it from your selection; on `SEATS_UNAVAILABLE` the screen refetches and clears it.

*Proof:* Playwright: two browsers clicking Hold on one seat at the same instant: exactly one wins, the other sees an error and a map that already shows the seat taken.

### 5. "How did you test the frontend, and what did the tests catch?"

Real-stack browser tests: Playwright drives Chromium against the actual API (with the worker runtime in-process), MongoDB replica set, Redis and the Vite dev server; each
run uses a throwaway database. Six scenarios: the full purchase and the resulting notification, recovering a hold after a reload, the two-browser live seat flip, a seat race,
waiting-room admission, and waitlist offer-and-pay. Fixtures are created through the real API (an operator made via the admin endpoint, as in a real deployment), and
other "people" act through the API while the browser under test watches.

Honest account: the first runs failed, and every failure was a test bug, not an app bug (an ambiguous `getByLabel`, a form defaulting to today while the fixture trip departs
tomorrow, a `confirm()` dialog nobody accepted, and a 10 s assertion shorter than the 10 s notification poll, which also led me to poll every 5 s). After that it passed 4 consecutive runs. It
does not prove cross-browser behaviour, mobile layout, or accessibility with a screen reader.

## Limits to state up front

No frontend Docker image or production proxy config; notifications are polled, not pushed; rate-limit and cap numbers are untuned; the stream stats endpoint is public;
Chromium only; no component tests; no load numbers yet (Phase 6); the payment step uses the dev gateway.

## Resume bullets (fill placeholders only with numbers you measured)

- Built live seat availability over Server-Sent Events (Redis pub/sub hints, per-client coalescing, slow-client eviction, connection caps); verified end to end with two-browser Playwright tests; [N] concurrent viewers at p95 update latency [X] ms on [hardware].
- Implemented an atomic Lua token-bucket rate limiter (per-IP and per-user, fail-open), proven to admit exactly the bucket size under 300 simultaneous requests; sustained [X] req/s overhead [Y] ms p95.
- Designed a Redis-backed virtual waiting room (strict FIFO, pull-based admission in one Lua script) that never exceeds the admission cap under 200 concurrent joins; absorbed [N] simultaneous users on a [M]-seat trip.
- Built a React/TypeScript booking app (live seat map, hold countdown, idempotent holds, waitlist offers, operator dashboard) with a Playwright suite running against the real stack.

## Manual verification list (not done in my environment)

1. `pnpm seed:demo`, `pnpm dev:api`, `pnpm --filter @busflow/api worker`, `pnpm dev:web`: click through search -> hold -> pay in the browser, then open the same trip in a second window and watch seats change.
2. Resize to a phone width (about 375 px) and check the seat grid and forms; try keyboard-only booking (Tab, Enter, Space) and a screen reader.
3. Switch the waiting room on from the operator dashboard with `maxActive` 1; two passengers: the second is queued and admitted when the first pays.
4. Put nginx or Caddy in front (`TRUST_PROXY_HOPS=1`, buffering off for `/api/v1/stream/`) and confirm the stream stays open and the client IP in logs is the real one.
5. Run the CI `e2e` job on GitHub Actions and the Docker build; try Firefox and Safari.
