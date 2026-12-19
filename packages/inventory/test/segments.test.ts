import { describe, expect, it } from "vitest";
import { MAX_SEGMENTS } from "@busflow/shared";
import { InventoryError, fullMask, isFree, occupy, overlaps, release, segMask, segmentPrice, segmentsOf } from "../src";

const bin = (n: number, width = 4) => n.toString(2).padStart(width, "0");

describe("segMask: the worked example from the roadmap (stops A=0 .. E=4, 4 segments)", () => {
  it.each([
    ["A->C", 0, 2, "0011"],
    ["C->E", 2, 4, "1100"],
    ["B->D", 1, 3, "0110"],
    ["A->B", 0, 1, "0001"],
    ["A->E", 0, 4, "1111"],
    ["D->E", 3, 4, "1000"],
  ])("%s", (_name, f, t, expected) => {
    expect(bin(segMask(f, t, 4))).toBe(expected);
  });

  it("replays the sell / conflict / cancel sequence", () => {
    const AC = segMask(0, 2, 4);
    const CE = segMask(2, 4, 4);
    const BD = segMask(1, 3, 4);
    const AB = segMask(0, 1, 4);

    let seat = 0;
    seat = occupy(seat, AC); // A->C sold
    expect(bin(seat)).toBe("0011");
    seat = occupy(seat, CE); // C->E resold on the same seat
    expect(bin(seat)).toBe("1111");
    expect(isFree(seat, BD)).toBe(false);
    expect(() => occupy(seat, BD)).toThrow(InventoryError);

    seat = release(seat, AC); // A->C cancelled
    expect(bin(seat)).toBe("1100");
    expect(isFree(seat, BD)).toBe(false); // segment C->D (bit 2) is still sold
    expect(isFree(seat, AB)).toBe(true);
  });
});

describe("boundaries", () => {
  it("handles the maximum of 30 segments without touching the sign bit", () => {
    expect(MAX_SEGMENTS).toBe(30);
    expect(segMask(0, 30, 30)).toBe(2 ** 30 - 1);
    expect(fullMask(30)).toBe(2 ** 30 - 1);
    expect(segMask(29, 30, 30)).toBe(2 ** 29);
    expect(segMask(0, 1, 30)).toBe(1);
    // every mask is a non-negative int32, which is what Redis Lua's bit library needs
    for (let f = 0; f < 30; f++) for (let t = f + 1; t <= 30; t++) {
      const m = segMask(f, t, 30);
      expect(m).toBeGreaterThan(0);
      expect(m).toBeLessThanOrEqual(2 ** 30 - 1);
    }
  });

  it("works for a single-segment route", () => {
    expect(segMask(0, 1, 1)).toBe(1);
    expect(fullMask(1)).toBe(1);
  });

  it("rejects out-of-range or malformed input instead of returning a wrong mask", () => {
    const bad: [number, number, number][] = [
      [2, 2, 4], // empty range
      [3, 1, 4], // reversed
      [-1, 2, 4],
      [0, 5, 4], // past the last stop
      [0.5, 2, 4],
      [0, 2, 0], // no segments
      [0, 2, 31], // over the cap
      [0, 2, Number.NaN],
    ];
    for (const [f, t, n] of bad) expect(() => segMask(f, t, n), `${f}->${t}/${n}`).toThrow(InventoryError);
    expect(() => fullMask(31)).toThrow(InventoryError);
  });
});

describe("overlap rules", () => {
  it("adjacent bookings do not conflict (A->C then C->E share only a stop)", () => {
    expect(overlaps(segMask(0, 2, 4), segMask(2, 4, 4))).toBe(false);
  });
  it("any shared segment conflicts", () => {
    expect(overlaps(segMask(0, 3, 4), segMask(2, 4, 4))).toBe(true);
    expect(overlaps(segMask(1, 2, 4), segMask(0, 4, 4))).toBe(true); // contained
  });
  it("release refuses segments that were never sold, and partial overlaps", () => {
    const AC = segMask(0, 2, 4);
    expect(() => release(0, AC)).toThrow(InventoryError);
    expect(() => release(segMask(0, 1, 4), AC)).toThrow(InventoryError); // only half sold
  });
  it("occupy is atomic in effect: a failed occupy changes nothing", () => {
    const before = segMask(0, 2, 4);
    expect(() => occupy(before, segMask(1, 3, 4))).toThrow();
    expect(before).toBe(0b0011);
  });
});

describe("segmentsOf", () => {
  it("lists the segments in a mask", () => {
    expect(segmentsOf(0b0110, 4)).toEqual([1, 2]);
    expect(segmentsOf(0, 4)).toEqual([]);
    expect(segmentsOf(fullMask(30), 30)).toHaveLength(30);
  });
});

describe("segmentPrice", () => {
  const prices = [100, 250, 150, 1200]; // A-B, B-C, C-D, D-E
  it("sums the prices of the segments travelled", () => {
    expect(segmentPrice(prices, 0, 1)).toBe(100);
    expect(segmentPrice(prices, 0, 2)).toBe(350);
    expect(segmentPrice(prices, 1, 3)).toBe(400);
    expect(segmentPrice(prices, 0, 4)).toBe(1700);
  });
  it("splitting a journey never changes the total (A->C + C->E == A->E)", () => {
    expect(segmentPrice(prices, 0, 2) + segmentPrice(prices, 2, 4)).toBe(segmentPrice(prices, 0, 4));
  });
  it("rejects invalid ranges", () => {
    expect(() => segmentPrice(prices, 2, 2)).toThrow(InventoryError);
    expect(() => segmentPrice(prices, 0, 5)).toThrow(InventoryError);
  });
});
