# Phase 1 interview notes and resume bullets

## Five likely questions

### 1. "How does your authentication work, and what happens if a refresh token leaks?"

Short-lived (15 min) HS256 JWT access tokens are verified with no database call, with the
algorithm pinned so `alg: none` and algorithm-confusion tokens fail. Refresh tokens are 32
random bytes; only their SHA-256 is stored, so a DB leak gives an attacker nothing usable. Each
refresh **rotates** the token. If a rotated token is presented again, two parties hold it, so I
revoke the whole login family and force a fresh login (reuse detection, as in the OAuth 2.0
security BCP). The rotation itself is a compare-and-set on "not yet replaced", so concurrent
refreshes cannot both win.

*Trade-offs to state:* role or deactivation changes lag up to the access TTL; refresh records
need a retention job before production; I did not add rate limiting yet (Phase 5), so login is
not throttled. Naming your own gaps is a strength.

### 2. "Why did you create trips without a transaction? Isn't that unsafe?"

A trip needs up to 60 inventory rows. A transaction would work but requires a replica set and
buys atomicity I can get cheaper through idempotency: insert the trip as `DRAFT`, upsert the
inventory with `$setOnInsert` (never resetting a row that may already be sold), then flip to
`SCHEDULED`. Only `SCHEDULED` trips are bookable, so a crash leaves an invisible draft, never a
bookable trip with holes, and a startup sweep finishes drafts. I do use transactions in Phase 3
where several documents must change together; the point is choosing them deliberately.

*Trade-off:* the trip exists but is unbookable for a few milliseconds, which is what we want.

### 3. "Why cap routes at 30 segments?"

Each seat's occupancy is a bitmask with one bit per segment, so an overlap check is one `&`
and a booking is one single-document compare-and-set. JavaScript and Redis Lua bit operations
are 32-bit signed, and bit 31 is the sign bit, so 30 is the safe limit. Alternatives were an
interval list per seat (O(k) overlap checks, hard to update atomically) or a row per
seat-segment (800 rows for 40 seats × 20 segments and multi-row atomic claims). The cap is
enforced in the shared zod schema so a longer route cannot exist. A longer route can be split in two.

### 4. "How do you stop one operator seeing another's data?"

Ownership is resolved server-side from the token, never trusted from the body: an operator's
`operatorId` is always their own id, and listings add an owner filter. Accessing someone else's
resource returns **404, not 403**, so the API does not confirm it exists. Admins must name the
operator explicitly when creating on their behalf, and a test matrix covers every resource
(read, patch, delete, cancel, and building a trip out of another operator's route or bus).

### 5. "What does /health vs /ready do, and how do you trace one request through the logs?"

`/health` is liveness and deliberately does not touch Mongo or Redis, so a database outage does
not make the orchestrator restart healthy containers in a loop. `/ready` pings both and returns
503 naming the failing one, so a load balancer stops routing there. Every request gets a
correlation id (accepted from `X-Request-Id` only if it matches a safe pattern, else generated),
stored in `AsyncLocalStorage`, and the pino `mixin` stamps it onto every log line, including
those from code deep in a service. It is also returned in the header and in every error body, so
a user's error report maps straight to log lines.

*Detail worth knowing:* the context middleware sits **after** `express.json()`, because
body-parser resumes the chain from a socket event callback and AsyncLocalStorage context does
not survive that hop.

## Trade-offs you should be able to explain unprompted

- Stateless JWT (no per-request DB hit) vs instant revocation (server sessions).
- Idempotent multi-step creation vs a transaction.
- Bitmask: fast and atomic, but capped and less readable.
- Source-only workspace packages: no build ordering, but each new package must be registered in
  tsconfig paths, the Vitest alias and the Dockerfile.
- Integration tests against a real database: slower than mocks, but they caught real behaviour
  (see "what the process taught me" below).

## What the process taught me (a good story)

Writing the concurrent-refresh test exposed that my local MongoDB-compatible server did not
apply filtered updates atomically. I probed it directly (10 parallel updates modified 2
documents, not 1), concluded the problem was the test database rather than my code, gated that
test behind a flag, documented why, and set it to run on real MongoDB in CI. Being able to
say "I verified rather than assumed, and I know exactly what I did not verify" is exactly the
engineering maturity interviewers look for.

## Resume bullets (fill the placeholders only with numbers you measure)

- Built the foundation of a **segment-based bus booking platform** as a TypeScript pnpm monorepo
  (Express, MongoDB, Redis, Docker Compose, GitHub Actions CI) with strict typing, zod
  validation shared across packages, and a single error contract.
- Implemented **JWT auth with rotating, hashed refresh tokens and reuse detection**, plus
  role-based access control across passenger/operator/admin with tenant isolation, covered by an
  **[N]-test** integration suite running against real MongoDB and Redis.
- Designed a **crash-safe, transaction-free trip creation flow** (idempotent DRAFT → SCHEDULED
  with startup recovery) and enforced the segment-bitmask constraint at the schema level.
- Added **structured logging with request-scoped correlation IDs** (AsyncLocalStorage + pino),
  liveness/readiness probes, graceful shutdown, and a containerised stack with a replica-set
  MongoDB.

`[N]` = the final test count printed by `pnpm test` on your machine (this phase's run printed
the numbers in the summary; re-run against real MongoDB and use that figure).

## Check before moving on

See the summary message for the manual verification list.
