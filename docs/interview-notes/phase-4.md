# Phase 4 interview notes and resume bullets

## Five likely questions

### 1. "Why build your own queue? Walk me through how a job survives a worker crash."

Because the point of the module is to show I understand what a queue guarantees. Jobs live in Redis sorted sets: `wait`
(score = due time), `active` (score = visibility deadline) and `dead`. A worker's claim is one Lua script that moves due
jobs from `wait` to `active` with a deadline and bumps the job's `attempts`. A worker heartbeats to push the deadline out.
If it dies, nothing heartbeats, the deadline passes, and the *next claim call by any worker* moves the job back to `wait`
(or to `dead` if attempts are used up). There is no reaper process. `attempts` is also a **fencing token**: ack/fail/extend
must present the attempt they were given, so a worker that was merely paused cannot complete a job someone else now owns.

*Proof:* a test spawns child worker processes and `kill -9`s them at random while 300 jobs run; every job still completes.
Separate tests: 200 jobs across 8 workers run exactly once, and a delayed job fires once with 10 competing workers.

*Trade-offs:* at-least-once, not exactly-once (a crash after the work, before the ack, re-runs the job); no ordering; polling
instead of push; lost on a Redis restart without persistence (the outbox and sweeper cover that). *Alternative:* BullMQ.

### 2. "What is the outbox for? Why not just enqueue after the database write?"

That is a dual write: crash between the two and the follow-up (notification, waitlist promotion, refund fan-out) is lost
forever; enqueue first and you may announce something that then rolls back. So the event row is written **in the same Mongo
transaction** as the state change, and a relay publishes it with the dedupe key `outbox:<id>` and marks it published only after
the enqueue succeeds. A crash in between publishes it twice; the dedupe key absorbs that, and the consumers are idempotent anyway.

*Proof:* tests simulate the crash window (enqueued but not marked) and a Redis outage (rows stay `PENDING` with the error
recorded, then everything is delivered); six relays at once publish each event exactly once.

*Trade-offs:* up to one poll interval of latency; the table needs pruning (not done yet); ordering is not preserved, so consumers
re-read current state instead of trusting the event. *Alternative:* change streams (still needs idempotent consumers and a resume token).

### 3. "Two people cancel at once and ten people are waiting. How do you avoid double-promotion?"

The promoter walks entries in strict `seq` order and tries to hold seats for each. An offer is a normal `HELD` booking whose id is
derived from the waitlist entry id, so two promoters racing for the same entry write the *same* booking row; the unique id picks one
winner, the loser releases the extra seats it grabbed, and the entry moves `WAITING -> OFFERED` by compare-and-set. The seats
themselves are protected by the same Lua hold script as any booking. No lock, no leader.

*Proof:* 4 holders cancel simultaneously, 12 extra promoter calls run concurrently, 7 people are waiting: exactly 4 are offered (the first 4
in line), the offered seats are exactly {0,1,2,3} once each, Redis holds agree, and the committed inventory is consistent.

*Trade-offs:* a party that does not fit is skipped rather than blocking the line (better seat use, but a big party can wait longer than a small
one behind it); offers are not instant (event -> relay -> job).

### 4. "Your jobs can run twice. How do you know it is still correct?"

Every handler is written to be safe to repeat: notifications have a unique `key`; waitlist transitions are compare-and-set on the
current state; `expireIfDue` re-reads the booking; the refund uses the idempotency key from Phase 3; fan-out cancel skips bookings already
cancelled. Rather than argue it, I test it: a chaos test wraps the real handlers so that 30% of runs throw before the work and 30% throw after it
(work done, ack "lost"), with a seeded generator so a failure is replayable. The end state is still four offers in order, no dead jobs, and every
notification exactly once.

*Limit to be honest about:* this injects failures at the handler boundary in one process; real process kills are tested at the queue level only.

### 5. "What happens when the operator cancels a trip with 200 bookings?"

Cancelling writes the status change and a `trip.cancelled` outbox row in one transaction, so a crash cannot leave a cancelled trip with live tickets.
A job then cancels every `HELD`, `PAYMENT_PENDING` and `CONFIRMED` booking through the same CAS-guarded paths, refunds confirmed ones 100% (the
passenger tiers do not apply when the operator is at fault), and closes the waitlist. If any booking fails, the job fails and is retried; finished
bookings are skipped. A payment that arrives after the cancellation is refunded too.

*Trade-offs:* sequential fan-out in one job is simple but slow for very large trips (the next step would be one job per booking); not measured.

## What I would say about limits

At-least-once, unordered queue; email is a stub; workers are a second entry point of the API, not a separate service; no metrics export yet;
outbox rows are not pruned; not verified with Docker/GitHub Actions; no performance numbers measured.

## Resume bullets (fill the placeholders only with numbers you have measured)

- Built a Redis-backed job queue from scratch (sorted sets + Lua: delayed jobs, visibility timeouts with fencing tokens, jittered backoff, DLQ); verified
  with kill -9 chaos tests that [N] jobs across [M] crashing workers all completed with no loss.
- Implemented a transactional outbox with an idempotent relay, giving at-least-once event delivery with zero lost follow-ups in crash/restart tests;
  sustained [X] events/s on [hardware] with p95 publish latency of [Y] ms.
- Designed a fair waitlist auto-promotion engine (strict ordering, deterministic offer ids) that never double-offers a seat under [N] concurrent cancellations.
- Automated trip-cancellation fan-out with full refunds and idempotent notifications; [N] bookings processed in [T] s.

## Manual verification list (things I could not check in my environment)

1. `docker compose up --build --scale worker=2` starts, and `GET /admin/queue` (admin token) shows stats.
2. Create a trip, fill it with held seats, join the waitlist as another user, cancel one hold: the waiter gets a `waitlist.offered` notification within ~1 s.
3. Stop the worker container mid-run (`docker kill`), restart it: the queued jobs complete.
4. Let an offer lapse (`OFFER_TTL_SECONDS=30`): the entry turns `EXPIRED` and the next person is offered the seats.
5. Run the full suite against `mongo:7` in Docker with `TEST_MONGO_ATOMIC=1`, and confirm GitHub Actions is green.
