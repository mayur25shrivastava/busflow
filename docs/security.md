# Security notes (Phase 7 review)

What was reviewed and what is covered by tests (`apps/api/test/security.test.ts`, `rbac.test.ts`, `metrics.test.ts`, `ratelimit.test.ts`, `auth.test.ts`):

| Area | State |
|---|---|
| Authentication | bcrypt hashes (cost `BCRYPT_ROUNDS`, default 10); short-lived access JWT; refresh tokens stored as SHA-256 hashes, rotated, with reuse detection that revokes the whole family |
| Account enumeration | wrong password and unknown email return the same status and message (tested) |
| Brute force | per-IP token buckets on auth and globally (ADR 0015) |
| Authorization | role checks on every operator/admin route; operators see only their own data (404, not 403); `/stream/stats` and `/metrics` are not public |
| Injection | every input goes through zod; MongoDB operator objects in bodies or query strings are rejected (tested). I did NOT enable Mongoose `sanitizeFilter`: it would also rewrite this codebase's own `$in`/`$lte` filters |
| Request size | JSON bodies capped at 100 kB (413, tested); nginx config also caps at 200 kB |
| Webhooks | HMAC-SHA256 over the raw bytes, constant-time compare, event-id dedupe, forged events rejected (83/83 in the chaos run) |
| Headers | helmet (nosniff, HSTS, frame options...); `x-powered-by` removed (tested) |
| Errors | no stack traces to clients (tested) |
| Secrets | none in the repo; `.env.example` only; compose refuses to start without JWT and webhook secrets |
| CSRF | not applicable: tokens travel in the `Authorization` header, not cookies |
| Dev-only routes | `/dev/mock-gateway/pay` is not mounted in production (tested) |

## Dependency audit (`pnpm audit`, after this phase)

- Fixed: `react-router-dom` 6 -> 7.18.x (high and moderate advisories, open redirects), and `cross-spawn` through an override.
- **Open, production: `zod` (high):** memory exhaustion validating very large constrained collections. The patched line is zod 4, a breaking migration across every schema, which I did not do in this phase. Mitigation in place: the 100 kB body cap bounds the size of any array an attacker can send, and query strings are bounded by Node's header limit. Treat it as a known item to schedule.
- Open, dev tooling only: `vitest`/`tinypool` (critical), `vite` dev server (high). They do not ship in the images, but a dev machine running the vitest UI or Vite dev server should not be exposed to untrusted networks. The fix is a major bump of vitest and vite together.

## Not reviewed / not done

- No penetration test, no fuzzing, no third-party review. TLS is expected at a reverse proxy (not configured here). No refresh-token cleanup job, no account lockout, no MFA, no CAPTCHA on registration.
- Rate-limit numbers are judgement calls, not tuned.
