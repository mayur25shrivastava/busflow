import { describe, expect, it } from "vitest";
import { countFreeSeats, freeSeatIndexes, segMask, seatState } from "../src";

const AC = segMask(0, 2, 4);
const CE = segMask(2, 4, 4);
const BD = segMask(1, 3, 4);

describe("seatState", () => {
  it("is free when nothing overlaps", () => {
    expect(seatState(0, 0, AC)).toBe("free");
    expect(seatState(CE, 0, AC)).toBe("free"); // sold C->E does not block A->C
  });
  it("is booked when a committed sale overlaps", () => {
    expect(seatState(AC, 0, BD)).toBe("booked");
  });
  it("is held when only a hold overlaps", () => {
    expect(seatState(0, AC, BD)).toBe("held");
  });
  it("prefers booked over held when both overlap", () => {
    expect(seatState(AC, AC, AC)).toBe("booked");
  });
});

describe("free seat selection", () => {
  const seats = [
    { seatIndex: 0, mask: AC }, // A->C sold
    { seatIndex: 1, mask: CE }, // C->E sold
    { seatIndex: 2, mask: 0 }, // empty
    { seatIndex: 3, mask: 0b1111 }, // sold end to end
  ];

  it("returns different free seats for different segments of the same trip", () => {
    expect(freeSeatIndexes(seats, AC)).toEqual([1, 2]);
    expect(freeSeatIndexes(seats, CE)).toEqual([0, 2]);
    expect(freeSeatIndexes(seats, BD)).toEqual([2]);
    expect(freeSeatIndexes(seats, segMask(0, 4, 4))).toEqual([2]); // end to end: only the empty seat
  });

  it("treats held seats as unavailable, without marking them sold", () => {
    const held = new Map([[2, AC]]); // seat 2 is being held for A->C
    expect(freeSeatIndexes(seats, AC, held)).toEqual([1]);
    expect(freeSeatIndexes(seats, CE, held)).toEqual([0, 2]); // the hold does not touch C->E
    expect(countFreeSeats(seats, AC, held)).toBe(1);
  });

  it("returns an empty list for an empty trip", () => {
    expect(freeSeatIndexes([], AC)).toEqual([]);
  });
});
