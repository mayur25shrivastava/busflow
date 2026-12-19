# ADR 0003: Create trips with an idempotent DRAFT → SCHEDULED sequence, not a transaction

- Status: accepted
- Date: 2026-11-25

## Context

A trip needs one `seatinventories` document per seat (up to 60). Creating the trip and all
rows must not leave a bookable trip with missing inventory.

## Options

1. **Multi-document transaction** around trip + inventory inserts. Atomic, but requires a replica
   set, holds locks for the whole batch, and ties Phase 1 to infrastructure not yet needed.
2. **Insert trip as DRAFT → idempotent inventory upsert → flip to SCHEDULED.** Not atomic, but
   every step is safe to repeat and only SCHEDULED trips are bookable.
3. Create inventory lazily on first booking. Complicates the hot booking path and hides
   missing-inventory bugs.

## Decision

Option 2. Inventory rows are written with `bulkWrite` upserts using `$setOnInsert`, so re-running
never resets the `mask` of a row that already exists (it may already be sold). The status flip
filters on `status: "DRAFT"`. `recoverDraftTrips()` runs on startup and completes any DRAFT
older than a minute, so a crash between steps heals itself; it is safe on several instances at once.

## Consequences

- A crash leaves a DRAFT (invisible to search/booking), never a SCHEDULED trip with holes.
- For milliseconds the trip exists but is not bookable: the desired behaviour anyway.
- Phase 3 does use transactions where several documents must change together (booking commit),
  where atomicity is the point; this ADR is about *not* paying for them where idempotency is enough.
- Tested: the recovery test builds a DRAFT with partial, partly-sold inventory and proves the
  sold mask survives recovery.
