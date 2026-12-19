# ADR 0020: Chaos controls, and the three bugs they found

- Status: accepted
- Date: 2026-12-03

## Context

"We handle failures" is a claim; killing processes while money is moving is evidence. The system's own
promises (at-least-once jobs, idempotent webhooks, a sweeper that heals Redis from MongoDB) only count if they hold
under crash, restart, loss and duplication together.

## Decision

`packages/loadtest` runs the system as **real OS processes** (API, N workers, a standalone mock payment gateway) so
chaos can be a real `SIGKILL`. A plan scheduled against the load timeline (`presetPlan`, or buttons on the dashboard):

- **kill a worker / all workers** (SIGKILL, restart after a delay): claimed jobs come back after the visibility timeout;
- **kill the API** (in-flight requests die; clients see connection errors and retry);
- **Redis restart** with its data (`persist`) or **wiped** (`wipe`): holds, queue, rate-limit and waiting-room state vanish;
- **webhook storm** on the mock gateway: delayed (some beyond the payment window), duplicated (up to 4 copies), lost on
  the wire, out of order (a flaky payment sends `failed` then `captured` with independent delays), a customer paying
  twice, forged/tampered events, refunds failing before **and after** they take effect, order creation failing.

The goal is not "no errors" (requests during an outage must fail) but "the invariants of ADR 0019 hold afterwards".
Decisions are seeded (`--seed`) so a failing run can be replayed.

## What the full runs found

### Bug 1: a webhook is not a guarantee (fixed by provider reconciliation)

The 10,000-passenger run with all chaos on **failed I2**: the gateway had captured money for 8 payments that
BusFlow had no record of. Cause: webhooks are at-least-once only while the sender keeps trying. The mock gateway (like
any provider) gives up after a bounded number of attempts; with the machine saturated and the API killed once, all
copies of those 8 events were abandoned. The customer was charged and got no ticket and no refund. Nothing in the
system could ever notice.

#### Fix: provider reconciliation (`BookingService.reconcilePayments`)

`PaymentGateway.fetchOrderPayments(orderId)` asks the provider what it holds for an order. The sweeper (the same
safety-net job that expires holds and retries refunds) looks at every order still unpaid on our side after
`PAYMENT_RECONCILE_AFTER_SECONDS`, and feeds any capture it finds through **the same `applyCapture` the webhook uses**
(confirm if pending; confirm if expired and the seats are free; refund in full if the seats were taken). Because that
code is already idempotent, a webhook and a reconciliation racing, or running twice, cannot double-apply.
Each order is checked on a backing-off schedule (after, 2x, 4x, ... at most 8 looks) so abandoned checkouts do not
become permanent load; provider errors leave the payment due for the next sweep.
The mock gateway keeps its bounded retry on purpose, so every chaos run exercises this path.

### Bug 2: a double payment processed twice at once lost the second payment (fixed in `refundOwn`)

With reconciliation in place, the next 10,000-passenger run failed I2 again, differently: 2 captured payments with no
record at all (the gateway acknowledged every webhook, none abandoned). Cause: the "customer paid twice" chaos plus two
webhooks processed at the same instant. Both read the order's payment as unpaid; one confirmed the booking; the other
found its seats gone and took the "refund my own payment" path, whose write was conditional on the payment still being
unpaid. That write matched nothing, nothing noticed, and the handler still answered `refunded:seats_taken` and
acknowledged the webhook. The second payment was never recorded or refunded. Fix: `refundOwn` checks whether its
write applied; if another payment of the order won, this one is recorded and refunded as a stray (`duplicate_payment`).
Regression tests: a deterministic one (stale view of the payment) and a stress test (15 orders, two captures fired
together); both fail on the old code (verified by disabling the fix) and pass on the new.

### Gap 3: reconciliation only watched *unpaid* orders (found by a targeted run, fixed)

The reconciler first looked only at payments still `CREATED`/`FAILED`. A customer who pays twice leaves an order that is
already `CAPTURED` on our side; if the webhook for the second payment is abandoned, nothing ever looked at that order
again. This did not appear in the 10,000-passenger run (it needs the abandoned webhook to be the *second* payment); I
found it by running a smaller scenario that makes the gateway give up on webhooks at once
(`--gateway-env '{"MAX_ATTEMPTS":"1"}'`): I2 failed with one uncaptured payment (30000 paise) and a matching
conservation gap. I identified the cause by reading the code and checking the DB (no unresolved payment rows remained),
not by observing the lost payment's order, because the gateway ledger was gone by then; so the "paid twice, second webhook
lost" diagnosis is an inference. What I did verify: a new test reproduces exactly that scenario, **fails without the
fix and passes with it**, and the same targeted run passes with it (60 abandoned deliveries, all invariants hold).
Fix: settled payments are re-checked on the same backoff schedule; any extra capture goes through `applyCapture`, which
refunds it as a stray. Cost: roughly one more provider call per payment, spread by the backoff.

The lesson in the first two: a *conditional write that matches nothing* is a result, not a success. The old code and its
tests were green because no test ever put two captures of one order in flight together.

## Alternatives

- Make the sender retry forever (not ours to control with a real provider; Stripe and Razorpay stop after hours or days).
- Poll the provider for *every* pending booking immediately (provider rate limits, wasted calls: webhooks are the fast path).
- Reconcile from the provider's settlement report once a day (the right *accounting* control, far too slow for a customer
  staring at "payment pending"; a complement, not a replacement).

## Consequences

- A paid-but-unconfirmed booking is now repaired within about `PAYMENT_RECONCILE_AFTER_SECONDS` plus a sweep interval.
- Cost: one provider call per stale unpaid order, with exponential backoff and a hard cap on looks.
- Settled payments are looked at up to 8 times too, not just unpaid ones.
- Orders older than the final look are not examined again (documented limit; the daily settlement comparison is the net below that).
