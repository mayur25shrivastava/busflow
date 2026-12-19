# ADR 0022: Operational endpoints: Prometheus metrics, and nothing operational is public

- Status: accepted
- Date: 2026-12-04

## Decision

- `GET /metrics` (prom-client): HTTP latency histogram, search cache outcomes, queue depth by state (sampled at scrape time), open SSE connections, plus Node process metrics.
- **Cardinality**: the `route` label is the Express route pattern (`/bookings/:id/pay`), never the raw URL; unmatched requests share the label `unmatched`. Raw paths would make one time series per booking id, and let any scanner grow the metrics store.
- **Access**: with `METRICS_TOKEN` set, requests need `Authorization: Bearer <token>` (constant-time compare). In production with **no** token the endpoint answers 404 (not served), so a forgotten setting fails closed. In development it is open.
- `GET /stream/stats` (connection counts) was public since Phase 5; it now requires an admin.
- Empty environment values now count as unset: docker-compose's `${VAR:-}` passes `""`, which made optional settings (ADMIN_EMAIL...) fail validation. Found while reviewing the compose file; Docker itself has never been run in my environment.

## Not done / limits

- Worker processes have no HTTP port, so queue and reconciliation activity is visible only as queue gauges from the API. A worker metrics port or a push gateway is the next step.
- No Grafana dashboard JSON: I could not run Grafana here and would not ship an untested one. `infra/prometheus/prometheus.yml` is a minimal scrape config, also not run.

## Alternatives

- Separate metrics port: cleaner network isolation, but an extra listener to configure; the token plus fail-closed default covers the common mistake.
- OpenTelemetry: richer (traces), larger surface; Prometheus covers what the load tests needed.
