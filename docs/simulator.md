# Traffic simulator, chaos mode and invariant checker (Phase 6)

`packages/loadtest` answers one question: **after a realistic mess, is the data still right?** It does that by running the system
as real processes, throwing traffic and failures at it, waiting for it to settle, and then checking invariants against the
databases and the payment provider's own ledger. Decisions: [ADR 0018](adr/0018-open-model-load-coordinated-omission.md),
[0019](adr/0019-invariant-based-verification.md), [0020](adr/0020-chaos-controls-and-payment-reconciliation.md).

## Run it

Needs MongoDB (replica set) and Redis on localhost and a built API.

```bash
pnpm --filter @busflow/api build
pnpm sim run --users 200 --rate 10                          # smoke, about a minute
pnpm sim run --users 2000 --rate 20 --chaos full            # a few minutes
pnpm sim run --users 10000 --rate 20 --trips 20 --chaos full   # the acceptance run, about 10 minutes
pnpm sim run --users 3000 --spike 20 --waiting-room 2       # flash sale: everyone arrives within 20 s
pnpm sim run --users 800 --rate 15 --trips 10 --chaos webhooks --gateway-env '{"MAX_ATTEMPTS":"1"}'   # gateway gives up on webhooks at once
pnpm sim:gateway                                            # the mock payment gateway on its own (port 4200)
pnpm sim check --mongo URL --redis URL --gateway URL        # check an existing system
```

Open http://localhost:4400 during a run: live requests/s, latency percentiles, errors, business counters, gauges, and chaos buttons
(kill a worker, kill the API, restart Redis, wipe Redis, webhook storm). Each run writes `report.md`, `report.json` and process logs under
`sim-runs/` (or `--out`). Exit code is 0 only if all invariants hold and no extra failure condition (forged event accepted, idempotency
violation, overlapping CONFIRMED seen live) occurred. All flags: `pnpm sim --help`.

## What a virtual user does

Search, view the seat map, try to hold seats (blind picks: collisions are expected, retried), then one of: pay, release, or walk away
(hold expires). Some confirmed passengers cancel; some who failed to get seats join the waitlist and may accept an offer. Some requests are replayed with the
same `Idempotency-Key` to check the replay returns the same booking. Seats are picked Zipf-skewed so a few trips are hot.
Expected rejections (409 conflict, 429, waiting-room 403) are counted separately from errors.

## What gets checked

| | Invariant |
|---|---|
| I1 | seat bits in inventory equal the CONFIRMED bookings; no seat sold twice |
| I2 | money: captured = tickets + refunds + retained fees; every gateway capture is recorded; no double/phantom/over refund; our refund records equal the gateway ledger |
| I3 | every booking followed a legal path of the state machine; `version == history length - 1`; nothing stuck |
| I4 | every Redis hold belongs to a holding booking and never overlaps another hold or a sold seat |
| Q | after quiescence: no outbox rows, queued/active jobs, pending refunds, offers or undelivered webhooks |

The checker is a pure function over a snapshot; its tests (`packages/loadtest/test/invariants.test.ts`, and
`apps/api/test/invariants.integration.test.ts` on a real database) feed it corrupted data and require specific violations.

## Results (single 2-vCPU machine: load generator, API, 2 workers, gateway, MongoDB and Redis all together)

**Acceptance run**: 10,000 distinct passengers, 20 sessions/s (open model), 20 trips x 40 seats, 5 stops, 2 workers, `--chaos full`, seed 1.
Chaos: 3 worker kills (one worker, then both), 1 API kill, 1 Redis restart keeping data, 1 Redis restart wiping data, webhook storm throughout.
**ALL INVARIANTS HOLD** (I1 2210 facts, I2 4743, I3 3872, I4 0 live holds after drain, Q drained in 4.1 s).

| | |
|---|---|
| Requests | 48,209 in 597 s (mean 80.8/s, peak 213/s); 385 errors (0.80%), caused by the outages |
| Latency, all calls | p50 6.6 ms, p95 52.7 ms, p99 144.7 ms, max 4.6 s |
| Per call p50 / p95 / p99 | search 21 / 124 / 1976 ms; hold 15 / 53 / 124 ms; pay 17 / 62 / 126 ms |
| pay -> confirmed | p50 827 ms, p95 1.6 s, p99 4.5 s |
| Load generator health | worst event-loop lag 69 ms; 0 sessions dropped |
| Business | holds 2226, conflicts 782, confirmed 1558, cancels 195, waitlist joins 1589, offers 56, promotions 44; 87/87 idempotent replays correct |
| Gateway under storm | 1666 captured, 162 failed, 1048 duplicate copies, 311 dropped, 83 forged (83 rejected, 0 accepted), 256 refunds issued with 47 injected failures |
| Money (paise) | captured 44,302,500 = tickets 37,670,000 + refunded 4,433,125 + retained fees 2,199,375 |

Notes: this run had no waiting room. An earlier run with 2 trips behind the waiting room also passed, but on the code before the third
fix below. In this run the gateway never abandoned a webhook, so the reconciler was not *needed*; its repair is proven by the targeted run below and by unit tests.

**Capacity sweep** (no chaos, 2,500 users): 15 sessions/s: 0% errors, p95 42 ms. 25/s: 0% errors, p95 108 ms. 40/s: saturated (6% errors, p95 about 20 s,
search p50 4.9 s). The knee on this box is between 25 and 40 sessions/s (about 60 to 100 requests/s); invariants still held when saturated. Search was the slowest endpoint and was tuned in Phase 7 (ADR 0021): the same 40 sessions/s load, run again
after the change (and A/B-checked by reverting it), gave 0% errors and overall p95 about 1.6 s instead of about 3% errors and p95 about 15 s. The knee is still near 40 sessions/s on this box; the table above is the Phase 6 baseline.

## What it found (all fixed; details in ADR 0020)

1. **Lost webhooks left customers charged with no ticket** (first 10k run: 8 payments). Fix: provider reconciliation.
2. **Two captures of one order processed at once lost the second payment** (second 10k run). Fix in `refundOwn`; regression tests fail without it.
3. **Reconciliation ignored orders already marked captured**, so a double payment whose second webhook was lost stayed invisible. Found by the
   `MAX_ATTEMPTS=1` run (I2 failed); fix verified by a test that fails without it, and by that run passing afterwards (60 abandoned deliveries, all invariants hold).
   The diagnosis was inferred from code and database state, not observed on the specific lost payment.

## Limits and what is not verified

- One small machine; numbers are not production capacity and are not comparable to other setups. Timers are shortened; rate limiting is off by default.
- The acceptance run and the `MAX_ATTEMPTS=1` run were done on the code just before two small later edits (an unused variable removed; the mock gateway's delivery decisions moved to their own seeded random stream, which fixed a flaky reproducibility test). Neither changes API behaviour. I did not re-run the 10k scenario afterwards.
- One run of the older `apps/api/test/chaos.test.ts` failed once in a parallel full-suite run and then passed 15 times (5 alone, 10 under CPU load) and in two further full API-suite runs. I could not reproduce or explain it; treat it as a possible timing flake.
- Log level was `warn`, so reconciliation activity is not visible in the run logs.
- The checker does not verify waitlist fairness or notification delivery.
- `infra/k6` scripts were each run once (k6 v0.54.0, thresholds passed; see infra/k6/README.md) but are a smaller, one-off check than the simulator, and the invariants were not checked after them. Docker and GitHub Actions are unverified.
- The mock gateway is mine; a real provider's failure modes differ. Chaos is seeded for the traffic and gateway decisions, but process timing is not deterministic, so a failing run may not reproduce exactly.
