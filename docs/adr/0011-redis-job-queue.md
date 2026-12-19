# ADR 0011: A job queue built on Redis sorted sets and Lua (`packages/queue`)

- Status: accepted
- Date: 2026-11-29

## Context

Phase 4 needs delayed jobs (hold expiry), retries with backoff, a dead-letter queue and crash recovery. The
queue is also the part of the project meant to show systems depth, so it is built, not bought.

## Decision

Three sorted sets per queue (`wait`, `active`, `dead`) plus a hash per job, all under the key prefix
`q:{name}:` (the `{name}` hash tag keeps every key in one cluster slot). Every state change is one Lua script,
so it is atomic: enqueue (with optional dedupe key), claim, ack, fail, extend, release, retry-dead.

- **`wait` score = due time** (ms). Immediate and delayed jobs are the same thing, so "a delayed job fires once
  with N competing workers" is just the claim script's atomicity.
- **`active` score = visibility deadline.** A claim moves a job from `wait` to `active` with a deadline. Workers
  heartbeat (`extend`). The *claim script itself* first moves jobs whose deadline passed back to `wait` (or to
  `dead` if attempts are used up), so recovery needs no separate reaper process.
- **Time is Redis `TIME`**, read inside the script, so worker clock skew cannot matter.
- **`attempts` is a fencing token.** Each claim increments it; `ack`/`fail`/`extend` must present the attempt
  they were given. A worker that was presumed dead and wakes up later cannot ack or fail a job another worker
  now owns (`lostOwnership` metric).
- **At-least-once delivery.** A crash after the work but before the ack runs the job again. Handlers must be
  idempotent (ADR 0012). Exactly-once is not claimed.
- **Retries:** delay = random[0.5, 1) x min(cap, base x 2^(attempt-1)) (jitter so retries do not stampede).
  After `maxAttempts`, or a `NonRetryableError`, the job goes to the dead-letter set; an admin can retry it.
- **Dedupe keys** (`SET NX` with a TTL, kept after the job finishes) make "enqueue this once" safe to repeat.
- Graceful stop: stop claiming, wait for in-flight jobs up to a timeout, `release` the rest (attempt not charged).

## Alternatives

BullMQ (good, but then the project demonstrates using a library); a Mongo-backed queue (every poll hits the
primary; no cheap atomic claim of delayed jobs); SQS/RabbitMQ (extra infrastructure for a portfolio project);
Redis Streams with consumer groups (strong for ordered fan-out, but delayed jobs and per-job retry/backoff
need extra structures anyway).

## Consequences

No ordering guarantee between jobs. A Redis restart without persistence loses queued jobs: the outbox
(ADR 0012) and the sweeper (ADR 0014) exist so that this is a delay, not a loss. Jobs are polled (250 ms
default), not pushed; the poll cost is one cheap script call per worker per interval.
