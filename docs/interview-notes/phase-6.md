# Phase 6 interview notes: traffic simulator, chaos, invariant verification

## The 60-second story

I built a simulator that runs BusFlow as real processes, drives 10,000 passengers at it with a Poisson arrival rate while SIGKILLing
workers and the API, restarting (and wiping) Redis, and storming it with duplicate, delayed, dropped and forged payment webhooks,
then checks four invariants against MongoDB, Redis and the payment provider's own ledger. It found three real money bugs that the
unit and integration tests had not.

## Five likely questions

**1. Why an open-model load generator? What is coordinated omission?**
A closed loop (N users each waiting for their previous response) slows its own arrivals when the server stalls, so the stall
is under-recorded: few requests are measured during the bad period. Real users keep arriving. I generate Poisson arrivals at a
fixed rate and measure latency from the *intended* start time, so queueing in the load generator counts against the system. I also
track event-loop lag in the generator and a max-in-flight valve, and report dropped sessions, so I know when the generator, not the
system, is the bottleneck (worst lag 69 ms, 0 dropped in the acceptance run). Trade-off: open model can overwhelm a saturated
system and pile up requests; that is the honest picture (it is how I found the knee), but needs the valve. Alternative: k6 `constant-arrival-rate`, which I also wrote.

**2. How do you know the system is correct after chaos? Why not assert on expected outcomes?**
Under random failure there is no single expected outcome, but there are properties that must hold whatever happened: seat bits equal CONFIRMED
bookings (no double sale); captured money = tickets + refunds + retained fees, with every provider capture recorded and our refunds matching the
provider ledger; every booking followed a legal state-machine path; holds belong to live bookings. A pure checker verifies these over a snapshot, and
the checker has its own tests that feed it deliberately corrupted data and require the right violation, so "all green" cannot just mean "checker is blind".
Trade-off: invariants prove the absence of the bad states I thought of; they do not prove waitlist fairness or notification delivery (not checked), and I4 checked zero live holds after a clean drain, so its detection is proven by tests, not the big run.

**3. What did chaos actually find?**
(a) Webhooks are not a guarantee: a provider stops retrying after a bounded time, so under load plus an API kill, 8 payments were captured with no booking
record: customer charged, no ticket, no refund. Fix: reconciliation, where the sweeper asks the provider what it holds and feeds captures through the same idempotent
`applyCapture`, on exponential backoff. (b) A race: two captures of one order processed together; the loser's "refund my payment" write was conditional and matched
nothing, yet the handler reported success. Fix: check whether the conditional write applied. The lesson: a conditional write that matches nothing is a result, not a success.
(c) Reconciliation only watched unpaid orders, so a double payment whose second webhook was lost stayed invisible; found with a smaller run that makes the gateway give up on webhooks at once.
I should be candid that (c)'s diagnosis was inferred from code and database state, then confirmed by a test that fails without the fix and a run that passes with it.

**4. How is SIGKILL chaos different from a graceful shutdown test?**
A graceful stop lets the process finish jobs and release locks. SIGKILL leaves a claimed job in the active list, an outbox row half-relayed, a hold in Redis with no
owner process, an HTTP request cut mid-flight. That exercises the real recovery paths: job visibility timeout, outbox republish, hold reconciliation from MongoDB,
idempotency keys on the client retry. Redis `wipe` vs `persist` separates "Redis is down" from "Redis lost its data", which is the case where MongoDB must win. Trade-off: killing real
processes makes timing non-deterministic, so a failure may not replay exactly; I seed the traffic and gateway decisions but not OS scheduling.

**5. What are the capacity limits, and what would you do next?**
On one 2-vCPU box running everything (generator, API, 2 workers, gateway, MongoDB, Redis), the knee is between 25 and 40 sessions/s (about 60 to 100 requests/s); above it latency
blows up (p95 about 20 s at 40/s) with 6% errors, yet the invariants still held, which is the point: degrade, do not corrupt. Search is the slowest endpoint (p99 about 2 s in the chaos run), so I would profile it first (Phase 7), then
look at the Mongo query shape and cache hit rate. I would not quote these as production numbers: the box is tiny and shared.

## Trade-offs to be ready to defend

- Mock gateway as a separate HTTP service (realistic failure over the wire) vs in-process mock (fast tests); I kept both behind one `PaymentGateway` interface.
- Shortened timers and rate limiting off in the simulator: faster feedback, but it is not the production configuration.
- Reconciliation looks at most 8 times per order; beyond that is the provider's settlement report, which I did not build.
- Load generator on the same machine as the system under test contaminates results; fine for correctness testing, poor for capacity claims.

## Resume bullets (replace `[X]` with numbers you measure on your own hardware before using)

- Built a traffic simulator and chaos harness (open-model Poisson load, SIGKILL of workers/API, Redis restart/wipe, duplicate/delayed/forged payment webhooks) driving [X] virtual users and verifying four data invariants (inventory, money conservation, state-machine legality, holds) against MongoDB, Redis and the provider ledger.
- Used the harness to find and fix three money-correctness bugs (lost webhooks, a concurrent double-capture race, reconciliation blind spot), adding provider reconciliation with exponential backoff and regression tests verified to fail without the fix.
- Wrote an invariant checker with its own mutation-style tests (each planted corruption must be detected); ran a 10,000-passenger full-chaos scenario to completion with all invariants holding (measured on a single 2-vCPU machine; [X] on dedicated hardware).
- Measured latency without coordinated omission (intended-start timing, generator-lag monitoring); located the saturation knee and showed correctness held under overload; p95 [X] ms at [X] req/s on [X].

## Manual verification checklist

1. `pnpm sim run --users 200 --rate 10` exits 0 and prints ALL INVARIANTS HOLD; open http://localhost:4400 during it.
2. Run `--chaos full`, click "kill worker" on the dashboard, and confirm the run still passes.
3. Edit one number in a `report.json`-adjacent snapshot (or use the checker tests) and confirm the checker reports it.
4. `--gateway-env '{"MAX_ATTEMPTS":"1"}' --chaos webhooks` passes; temporarily restore the old status filter in `reconcilePayments` and watch I2 fail.
5. Run `infra/k6/*.js` against your own API (needs k6) and compare with the numbers in infra/k6/README.md.
6. Not verified by me: Docker builds, GitHub Actions, other browsers.

## Next phase preview

Phase 7: hardening (profile and fix search latency, metrics/Prometheus, production images, security pass) and the final resume kit.
