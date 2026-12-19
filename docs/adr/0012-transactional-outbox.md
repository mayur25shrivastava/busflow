# ADR 0012: Transactional outbox for domain events

- Status: accepted
- Date: 2026-11-29

## Context

A booking confirming must lead to a notification, a waitlist update and freed seats being offered. Doing
"update MongoDB, then enqueue a job" is a dual write: a crash between the two loses the follow-up forever, and
enqueueing first can announce something that then rolls back.

## Decision

State changes write an **outbox row in the same MongoDB transaction** (`booking.confirmed`, `booking.cancelled`,
`booking.expired`, `booking.refunded`, `inventory.freed`, `trip.cancelled`). A relay polls `PENDING` rows oldest
first, enqueues each with dedupe key `outbox:<id>`, and only then marks it `PUBLISHED`.

- Crash after enqueue, before marking: the row is published again; the dedupe key makes that a no-op (7-day TTL).
- Several relays can run at once for the same reason.
- If the queue is down, rows stay `PENDING` with `attempts` and `lastError` recorded and go out later.
- Consumers are **idempotent** and re-read current state rather than trust the event snapshot: notifications
  are unique on `key`, waitlist transitions are compare-and-set, `expireIfDue` checks the booking, the promoter
  uses a deterministic booking id per waitlist entry. Replaying an event any number of times is harmless.
- Delivery order is not guaranteed and not needed.

## Alternatives

Enqueue inside the request (dual write); MongoDB change streams (needs a resume-token store and does not remove
the idempotency requirement); two-phase commit (not available across Mongo and Redis).

## Consequences

Latency of one relay poll (500 ms default) between commit and job. The `outboxes` collection grows; pruning
`PUBLISHED` rows is a Phase 7 item. Rows are not partitioned, so one slow relay pass serialises publishing.
