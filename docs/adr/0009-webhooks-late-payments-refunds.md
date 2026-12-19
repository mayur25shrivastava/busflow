# ADR 0009: Webhooks, late payments and refunds

- Status: accepted
- Date: 2026-11-27

## Context

The customer pays the gateway directly; we only learn the outcome from a webhook, delivered
at least once, possibly late, duplicated, reordered, or forged.

## Decisions

1. **Authenticate**: HMAC-SHA256 over the raw body (`X-Signature: sha256=<hex>`), constant-time compare;
   the raw bytes are captured by the JSON parser's `verify` hook, because re-serialised JSON would not match.
2. **Dedupe**: unique `gatewayEventId`. The event is marked processed only *after* its effects commit,
   so a crash or a deliberate 409 (capture before our own `HELD -> PAYMENT_PENDING` write) is retried.
   Effects are idempotent anyway (CAS, conditional seat update, refund idempotency keys), so two
   concurrent deliveries of one event are also safe.
3. **Money wins over expiry**: a capture for an `EXPIRED` booking is confirmed if the seats are still
   free (`EXPIRED -> CONFIRMED`, event `LATE_PAYMENT_CAPTURED`), after re-taking the Redis hold so nobody
   starts paying for them mid-commit. If the seats are gone it is refunded in full.
4. **Refunds are state, not a call**: a payment becomes `REFUND_PENDING` in the same transaction that
   needs the refund; `settleRefund` calls the gateway with key `refund:<paymentId>` and flips it to `REFUNDED`.
   A failed call leaves it pending; a sweep retries. The gateway's idempotency makes crash-after-call safe.
5. **Cancellation refunds** by tier of hours before boarding: 48h+ 90%, 24h+ 75%, 12h+ 50%, 2h+ 25%, else 0,
   rounded down in integer paise. A cancel after boarding is refused.
6. **Odd cases** each get a refund and an outcome label: amount/currency mismatch, a second different
   payment on a paid order, booking missing/cancelled.

## Alternatives

Dropping late payments (simpler, but takes money and gives nothing); confirming without a seat check
(double sale); calling the gateway inside the DB transaction (holds locks across a network call).

## Consequences

`PAYMENT_FAILED -> EXPIRED` means a failed attempt releases seats, so a successful retry on the same order is
handled as a late payment (tested). Refund percentages are policy placeholders to be set per operator later.
