# k6 scripts

The Node simulator (`pnpm sim run`, see docs/simulator.md) is the main tool: it drives chaos and checks invariants. These
k6 scripts are the **industry-standard counterpart**: portable, scriptable in CI, and they make the same open-model
point (`constant-arrival-rate`, ADR 0018). They only generate load; to verify the database afterwards run
`pnpm sim check --mongo ... --redis ... --gateway ...`.

| Script | What it shows |
|---|---|
| `booking-flow.js` | the full funnel at a fixed arrival rate; thresholds on p95/p99, errors and dropped iterations |
| `hold-contention.js` | N users race for the same seats; never a 5xx and never more winners than seats |
| `search-read-path.js` | the cached read path alone |

Run against a stack with `RATE_LIMIT_ENABLED=false` (otherwise you measure the limiter), e.g. after
`pnpm sim:gateway` and an API started with `PAYMENT_PROVIDER=http GATEWAY_URL=http://127.0.0.1:4200`, or with the default
mock provider (the scripts then pay through `/dev/mock-gateway/pay`, which exists outside production only).

    k6 run -e BASE_URL=http://localhost:4000/api/v1 -e ADMIN_EMAIL=... -e ADMIN_PASSWORD=... infra/k6/booking-flow.js

Status: executed once with k6 v0.54.0 against a local API (mock provider, rate limiting off, workers in the API process, everything on one 2-vCPU
machine); all three exited 0, meaning their thresholds passed:

| Script | Result |
|---|---|
| `search-read-path.js` | 100 req/s for 60 s, 0 failures of 12,052 requests, p95 7.9 ms, 0 dropped iterations |
| `hold-contention.js` | 200 VUs racing for the same seats: 10,506 iterations, no 5xx, 8 winners (the 409 losers show as "failed" in k6's own http_req_failed, which counts any non-2xx) |
| `booking-flow.js` | 20 sessions/s for 2 min: 0 failures of 11,555 requests, 0 dropped iterations, hold p95 35 ms, search p95 67 ms |

Small single run, not a benchmark. The invariants were not checked after these runs (use `pnpm sim check`).
