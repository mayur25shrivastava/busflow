# ADR 0015: Token-bucket rate limiting in Redis (Lua), fail-open

- Status: accepted
- Date: 2026-12-01

## Context

Public endpoints (login, search, seat map) and booking mutations need protection from brute force and from a client
that loops. The limiter must be correct under concurrency, work across several API instances, and not become a new
way for the API to go down.

## Decision

A **token bucket** per (family, client). One Lua script does read, refill, spend and write atomically, using Redis
`TIME`; tokens are integer milli-tokens, so there is no float drift. A bucket gets `capacity` tokens and refills
`refillPerSec`; a request costs one. Refused requests get `429 RATE_LIMITED`, `Retry-After`, `RateLimit-Limit`
and `RateLimit-Remaining`. Idle buckets expire on their own (PEXPIRE just past the full-refill time).

| Family | Key | Burst | Sustained |
|---|---|---|---|
| global (everything except webhooks and the dev gateway) | IP | 300 | 100/s |
| auth (`/auth/*`) | IP | 10 | 0.2/s |
| search (`/search/*`) | IP | 60 | 20/s |
| write (`/bookings`, `/waitlist`, non-GET) | verified user id, else IP | 30 | 5/s |

- The user key comes from a **verified** JWT (not just decoded), so a forged `sub` cannot burn or dodge someone's bucket.
- The client IP is the socket address unless `TRUST_PROXY_HOPS` says how many proxies to trust for `X-Forwarded-For`
  (trusting it blindly would let anyone choose their own bucket).
- **Fail-open:** if Redis cannot answer, the request is allowed and a warning logged. Rate limiting protects capacity;
  it must not be the reason the API is down. Holds already fail closed on their own because they need Redis.
- The payment webhook is exempt: it is the provider calling us.

## Alternatives

Fixed window (simple, but lets 2x the limit through at a window boundary); sliding-window log (exact, but O(requests)
memory); `express-rate-limit` with the Redis store (works, but then the project shows no understanding of it);
leaky bucket (smooths bursts out, which is wrong for a page that fires several requests at once).

## Consequences

Numbers are judgement calls, not tuned; Phase 6/7 load tests should adjust them. One Redis round trip per request
(measured nowhere yet). Behind a proxy with the wrong hop count every user shares one IP bucket: configuration risk,
documented in `.env.example`. IPv6 clients are keyed by full address (a /64 prefix would be a better key; not done).
