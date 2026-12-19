# Phase 7 interview notes: hardening

## The 60-second story

After the simulator showed where the system hurt, I fixed what the data pointed at instead of what I guessed: I measured search, found the sequential Redis calls and the
cache stampede, fixed both and re-ran the same load with and without the change. Then I did a security pass, made operational endpoints non-public, added Prometheus
metrics with bounded label cardinality, and reviewed dependencies, stating plainly what is still open.

## Five likely questions

**1. How did you decide what to optimise in search?**
The Phase 6 run said search was the slowest operation (p99 about 2 s under chaos, p50 4.9 s when saturated). A micro-benchmark on a 100-trip database isolated the cost of
a cache miss: 55 ms with the held-seat overlay, 32 ms without, so 24 ms was waiting on one Redis round trip per trip. The second suspect was a stampede: many misses on one key each
recomputing. I fixed both and measured: miss p50 55 -> 42 ms; at 40 sessions/s, errors 3% -> 0% and overall p95 15 s -> 1.6 s. Honest limits: single runs on a shared 2-vCPU machine, and I did
not split the saturated-load gain between the two changes. Trade-off: single-flight is per process, so N instances compute at most N times; a distributed lock would add a failure mode.

**2. Why `Promise.all` for the overlay and not one Lua script for all trips?**
Hold keys are hash-tagged per trip (`hold:{tripId}:seat`) so a script only touches one slot, which keeps Redis Cluster possible. A multi-trip script would cross slots and fail on a cluster.
Concurrent commands on one connection are written back to back, so they share one wait.

**3. What does your metrics design get right?**
Cardinality. The `route` label is the route pattern, not the URL, so booking ids never create series, and anything unmatched is one `unmatched` series (scanners cannot grow it). Queue depth is sampled at scrape time
instead of kept as a counter that can drift. The endpoint fails closed: in production it is not served without a token. Limit: workers have no port, so their activity is only indirectly visible.

**4. What would you say about security, and what is still open?**
Covered and tested: injection (operators in body/query rejected by zod), body caps, no stack traces, no account enumeration, headers, signed webhooks, rotated refresh tokens with reuse detection, non-public ops endpoints.
Open, and I say so: a high `zod` advisory (needs the zod 4 migration; the 100 kB body cap bounds the input meanwhile), dev-tool advisories in vitest/vite, no pen test, no account lockout or MFA.
I did not enable Mongoose `sanitizeFilter` because it would rewrite my own `$in` filters; validation at the edge is the control.

**5. What did the review find that tests had not?**
Reading the compose file: `${ADMIN_EMAIL:-}` passes an empty string, which failed validation of optional settings, so the documented Docker path would have crashed at startup. Nobody had run it (no Docker here), so it was latent
since Phase 1. Fix: empty values count as unset, with a test. Also: `/stream/stats` was public. The lesson I would give: unrun configuration is untested code.

## Trade-offs to be ready to defend

- Tuned with measurements, but on a tiny shared box: the shape (what moved) transfers better than the absolute numbers.
- Per-process coalescing instead of a distributed lock.
- Not upgrading zod/vitest/vite now: a breaking migration for dev-only or bounded risks, scheduled and documented rather than rushed.
- nginx image written but not built here.

## Resume bullets (add the numbers only after you measure on your own hardware)

- Profiled the search endpoint with a purpose-built benchmark, removed N sequential Redis round trips (parallel overlay) and cache stampedes (single-flight), cutting cache-miss p50 by [X]% and p95 under overload from [X] s to [X] s.
- Added Prometheus metrics with bounded label cardinality and a fail-closed, token-protected endpoint; locked down operational endpoints and added security regression tests (injection, size caps, enumeration, headers).
- Audited dependencies, fixed the exploitable ones (router open redirects) and documented accepted risks with mitigations.

## Manual verification checklist

1. `curl -i localhost:4000/metrics` (development: open). With `NODE_ENV=production` and no `METRICS_TOKEN` it must be 404; with the token set, 401 without the header and 200 with it.
2. `curl localhost:4000/api/v1/stream/stats` must be 401.
3. `pnpm --filter @busflow/api exec tsx src/scripts/bench-search.ts <mongoUrl> <redisUrl>` against a simulator database and compare with ADR 0021.
4. `docker compose up --build` and open http://localhost:8080. **I have not done this; it is the first thing to try.** Watch for the SSE stream staying open behind nginx.
5. Run `pnpm audit` and compare with docs/security.md.

## Next phase

There is no Phase 8; the remaining work is yours: build the images, run the simulator on real hardware, and fill the `[X]` placeholders.
