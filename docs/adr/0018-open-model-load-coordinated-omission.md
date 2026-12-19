# ADR 0018: Open-model load generation (and why latency is measured from the intended start)

- Status: accepted
- Date: 2026-12-03

## Context

A load test is only as honest as its generator. The usual tool shape is a **closed model**: N virtual users loop
"send request, wait for the response, think, repeat". When the system slows down, those users send fewer requests,
so the offered load *falls exactly when the system is struggling* and the tail latencies it would have caused are
never observed. This is **coordinated omission**. It makes a saturated system look healthy.

Real users do not wait for each other. Arrivals are independent of how the server is doing.

## Decision

The simulator is **open-model**. `engine/scheduler.ts` draws session arrivals from a Poisson process at a configured
rate (a short linear ramp, then steady; or one spike for a flash sale). A new session starts at its scheduled time
whether or not earlier sessions have finished.

1. **Intended start.** Each arrival's time is computed up front. The first request of a session is measured from the
   *intended* time, so if the generator itself is late, the lateness is added to that request's latency instead of
   disappearing. Later requests in a session start when the user would plausibly send them (after a think time).
2. **Failures keep their time.** A timeout (20 s) or a connection error is recorded with the time it took, never dropped.
3. **The generator reports on itself.** An event-loop probe records how late a 10 ms timer fires; the report prints the
   maximum. If it grows into the hundreds of ms, the generator, not the system, is the bottleneck, and the run is not
   evidence of anything. A safety valve (`maxInflight`) drops new arrivals and **counts** them rather than letting the
   process fall over silently.
4. **Percentiles from a histogram, never averages.** `engine/histogram.ts` is a log-bucket histogram (≈1% error,
   constant memory). The dashboard and the report show p50/p95/p99/max per endpoint.
5. **4xx are classified, not lumped.** A 409 seat conflict or 429 is the system defending itself ("expected"); 5xx,
   timeouts and connection errors are "errors". The error rate counts only the latter.

## Alternatives

- **Closed model (k6 default VUs loop, JMeter threads).** Simpler and fine for "how many users can the system hold
  *concurrently*", but it hides overload (above). k6's `constant-arrival-rate` executor is open-model; the k6 scripts in
  `infra/k6` use it for that reason.
- **Correct closed-model numbers after the fact** (HdrHistogram's `recordValueWithExpectedInterval`). Possible, but it
  invents samples; generating arrivals on schedule is more direct.

## Consequences

- Throughput at overload is *not* flattering: past the knee, latency explodes and timeouts appear (see docs/simulator.md
  for the measured knee on the test machine). That is the point.
- A test machine that runs the generator, the system and the databases together (as ours does, on 2 vCPU) understates
  what the system could do on separate hosts, and the generator competes for CPU. The lag figure is how we notice.
