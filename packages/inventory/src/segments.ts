import { MAX_SEGMENTS } from "@busflow/shared";

/**
 * SEGMENT BITMASK MODEL
 *
 * A route with N stops has N-1 segments; segment i is the hop from stop i to stop i+1.
 * A booking from stop `from` to stop `to` (from < to) occupies segments from .. to-1.
 *
 * Each seat on a trip has one integer, `occupied`, where bit i is 1 when the seat is sold for
 * segment i. A booking is described by the same kind of integer, its segment mask. Then:
 *
 *   conflict      <=>  (occupied & booking) != 0
 *   sell          :    occupied | booking
 *   cancel        :    occupied & ~booking
 *
 * All values stay within 30 bits (MAX_SEGMENTS). JavaScript bitwise operators convert their
 * operands to 32-bit signed integers; with at most 30 bits in use the sign bit (bit 31) is
 * never set, so every mask is a small non-negative integer, and the same maths runs unchanged
 * in a Redis Lua script (Phase 3), where `bit.*` is also 32-bit. See ADR 0001.
 *
 * Everything here is pure (no I/O) so it can be tested exhaustively against a naive
 * implementation, see test/oracle.test.ts.
 */

export class InventoryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InventoryError";
  }
}

function assertSegmentCount(segmentCount: number): void {
  if (!Number.isInteger(segmentCount) || segmentCount < 1 || segmentCount > MAX_SEGMENTS) {
    throw new InventoryError(`segmentCount must be an integer between 1 and ${MAX_SEGMENTS}, got ${segmentCount}`);
  }
}

/**
 * Mask of the segments covered by a booking from stop index `fromIdx` to `toIdx`.
 *
 *   segMask(f, t) = ((1 << (t - f)) - 1) << f
 *
 * `(1 << n) - 1` is n ones; shifting left by f moves them to start at bit f.
 * Example (5 stops, 4 segments): A(0) -> C(2) covers segments 0,1 -> 0b0011.
 */
export function segMask(fromIdx: number, toIdx: number, segmentCount: number): number {
  assertSegmentCount(segmentCount);
  if (!Number.isInteger(fromIdx) || !Number.isInteger(toIdx)) {
    throw new InventoryError("stop indexes must be integers");
  }
  // Stop indexes run 0..segmentCount (there is one more stop than segments).
  if (fromIdx < 0 || toIdx > segmentCount || fromIdx >= toIdx) {
    throw new InventoryError(`invalid stop range ${fromIdx}->${toIdx} for ${segmentCount} segments`);
  }
  return ((1 << (toIdx - fromIdx)) - 1) << fromIdx;
}

/** Mask with every segment of the route set (a seat sold end to end). */
export function fullMask(segmentCount: number): number {
  assertSegmentCount(segmentCount);
  return (1 << segmentCount) - 1;
}

/** Do two segment masks share a segment? */
export function overlaps(a: number, b: number): boolean {
  return (a & b) !== 0;
}

/** Is the seat free for every segment in `booking`? */
export function isFree(occupied: number, booking: number): boolean {
  return (occupied & booking) === 0;
}

/** Sell `booking` on a seat. Throws if any of its segments is already sold. */
export function occupy(occupied: number, booking: number): number {
  if (!isFree(occupied, booking)) throw new InventoryError("seat already sold for an overlapping segment");
  return occupied | booking;
}

/** Cancel `booking`. Throws unless every one of its segments is currently sold. */
export function release(occupied: number, booking: number): number {
  if ((occupied & booking) !== booking) throw new InventoryError("segments to release are not all occupied");
  return occupied & ~booking;
}

/** Segment indexes set in a mask, ascending. For diagnostics and tests. */
export function segmentsOf(mask: number, segmentCount: number): number[] {
  assertSegmentCount(segmentCount);
  const out: number[] = [];
  for (let i = 0; i < segmentCount; i++) if (mask & (1 << i)) out.push(i);
  return out;
}

/**
 * Price of travelling from stop `fromIdx` to stop `toIdx`: the sum of the per-segment prices
 * (integer paise) of every segment travelled.
 */
export function segmentPrice(segmentPrices: readonly number[], fromIdx: number, toIdx: number): number {
  // Reuses segMask's validation of the range against the number of segments.
  segMask(fromIdx, toIdx, segmentPrices.length);
  let total = 0;
  for (let i = fromIdx; i < toIdx; i++) total += segmentPrices[i] as number;
  return total;
}
