# ADR 0004: Short-lived JWT access tokens plus rotating, hashed refresh tokens

- Status: accepted
- Date: 2026-11-25

## Context

A SPA frontend, an operator dashboard and (later) a load simulator that logs in thousands of
virtual users. Authentication must be cheap per request, revocable, and safe to leak a DB backup from.

## Options

| Option | Pros | Cons |
|---|---|---|
| Server sessions (cookie + Redis) | instant revocation | a Redis lookup per request; cookies bring CSRF handling; awkward for non-browser clients like the simulator |
| Long-lived JWT only | simplest | cannot revoke; a stolen token lives for weeks |
| **Short JWT + opaque rotating refresh token** | no DB hit per request; revocable at refresh time; reuse is detectable | role/deactivation changes lag up to the access TTL; more moving parts |

## Decision

- Access token: HS256 JWT, 15 min, claims `sub` + `role`; algorithm pinned when verifying
  (defends against `alg: none` and algorithm-confusion).
- Refresh token: 32 random bytes (base64url). Only the SHA-256 is stored, so a database leak
  yields no usable tokens. Each use **rotates** the token; the old record keeps `replacedByHash`.
  Presenting a rotated or revoked token revokes the entire `familyId`.
- Rotation is a compare-and-set (`updateOne` filtered on "not yet replaced"), so two concurrent
  refreshes cannot both succeed.
- bcrypt for passwords; unknown-email logins still run a bcrypt compare to equalise timing.

## Consequences

- Per-request auth is a signature check; no database or Redis dependency on the hot path.
- Up to 15 minutes of stale role/active status; acceptable for this product, and shortened by lowering the TTL.
- Because refresh records are never deleted by the app, they will need a retention job (a TTL
  index or sweeper) before production; planned for Phase 7.
- Rotation correctness under concurrency depends on atomic single-document updates. The test
  for it requires real MongoDB (`TEST_MONGO_ATOMIC=1`, see docs/testing.md).
