import { isFree } from "./segments";

/** A seat as the passenger sees it for one chosen segment range. */
export type SeatState = "free" | "held" | "booked";

export interface SeatInventory {
  seatIndex: number;
  /** Committed (sold) segments: the durable truth stored in MongoDB. */
  mask: number;
}

/**
 * Temporary holds, keyed by seatIndex, as the union of the segments currently held on that
 * seat. Always empty in Phase 2 (no holds exist yet); Phase 3 fills it from Redis. The API
 * is built for it now so search and the seat map need no change then.
 */
export type HeldMasks = ReadonlyMap<number, number>;

/**
 * State of one seat for a booking `seg`:
 *  - "booked": a committed sale overlaps. Takes precedence over a hold.
 *  - "held":   someone's unexpired hold overlaps, so it may become free again.
 *  - "free":   neither overlaps.
 */
export function seatState(committed: number, held: number, seg: number): SeatState {
  if (!isFree(committed, seg)) return "booked";
  if (!isFree(held, seg)) return "held";
  return "free";
}

/** Seat indexes that are completely free for `seg` (neither sold nor held). */
export function freeSeatIndexes(seats: readonly SeatInventory[], seg: number, held?: HeldMasks): number[] {
  const out: number[] = [];
  for (const s of seats) {
    if (seatState(s.mask, held?.get(s.seatIndex) ?? 0, seg) === "free") out.push(s.seatIndex);
  }
  return out;
}

export function countFreeSeats(seats: readonly SeatInventory[], seg: number, held?: HeldMasks): number {
  return freeSeatIndexes(seats, seg, held).length;
}
