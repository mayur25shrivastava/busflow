import { describe, expect, it } from "vitest";
import { REFUND_TIERS, refundAmount, refundPercent } from "../src/modules/bookings/refund-policy";

const H = 3_600_000;

describe("refundPercent", () => {
  it.each([
    [100 * H, 90],
    [48 * H, 90], // boundary belongs to the more generous tier
    [48 * H - 1, 75],
    [24 * H, 75],
    [24 * H - 1, 50],
    [12 * H, 50],
    [12 * H - 1, 25],
    [2 * H, 25],
    [2 * H - 1, 0],
    [1, 0],
    [0, 0],
    [-5 * H, 0], // after departure: never a negative or a refund
  ])("%i ms before boarding -> %i%%", (ms, percent) => {
    expect(refundPercent(ms)).toBe(percent);
  });

  it("never increases as the departure gets closer", () => {
    let last = 100;
    for (let h = 200; h >= -10; h -= 0.5) {
      const p = refundPercent(h * H);
      expect(p).toBeLessThanOrEqual(last);
      last = p;
    }
  });

  it("has tiers ordered from most to least generous", () => {
    const hours = REFUND_TIERS.map((t) => t.minHours);
    expect(hours).toEqual([...hours].sort((a, b) => b - a));
    expect(REFUND_TIERS.at(-1)).toEqual({ minHours: 0, percent: 0 });
  });
});

describe("refundAmount", () => {
  it("applies the percentage to the paid amount in whole paise", () => {
    expect(refundAmount(100_000, 60 * H)).toBe(90_000);
    expect(refundAmount(100_000, 30 * H)).toBe(75_000);
    expect(refundAmount(100_000, 5 * H)).toBe(25_000);
    expect(refundAmount(100_000, 1 * H)).toBe(0);
  });

  it("rounds down so the refund can never exceed the policy", () => {
    expect(refundAmount(999, 60 * H)).toBe(899); // 899.1
    expect(refundAmount(1, 60 * H)).toBe(0); // 0.9
    for (const amount of [1, 7, 99, 101, 12_345, 987_654]) {
      for (const h of [100, 30, 13, 5, 1]) {
        const r = refundAmount(amount, h * H);
        expect(Number.isInteger(r)).toBe(true);
        expect(r).toBeLessThanOrEqual((amount * refundPercent(h * H)) / 100);
        expect(r).toBeLessThanOrEqual(amount);
      }
    }
  });
});
