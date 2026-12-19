import { describe, expect, it } from "vitest";
import fc from "fast-check";
import { MAX_SEGMENTS } from "@busflow/shared";
import { InventoryError, isFree, occupy, overlaps, release, segMask, segmentPrice } from "../src";

/**
 * ORACLE TESTS
 *
 * The bitmask code is compact and easy to get subtly wrong (off-by-one in the shift, sign bit,
 * adjacent ranges). These tests compare it against an obviously-correct but slow model that
 * keeps one boolean per segment and loops, over a large number of random inputs. A mismatch
 * anywhere means the clever version is wrong, because the naive one is simple enough to
 * verify by reading it.
 */

/** Naive model: a seat is an array of booleans, one per segment. */
class NaiveSeat {
  readonly sold: boolean[];
  constructor(segmentCount: number) {
    this.sold = new Array<boolean>(segmentCount).fill(false);
  }
  isFree(from: number, to: number): boolean {
    for (let s = from; s < to; s++) if (this.sold[s]) return false;
    return true;
  }
  occupy(from: number, to: number): void {
    for (let s = from; s < to; s++) this.sold[s] = true;
  }
  release(from: number, to: number): void {
    for (let s = from; s < to; s++) this.sold[s] = false;
  }
  toMask(): number {
    let m = 0;
    this.sold.forEach((v, i) => {
      if (v) m += 2 ** i; // arithmetic, deliberately not bit operators
    });
    return m;
  }
}

/** A random valid stop range for a route with `n` segments (stops 0..n). */
const rangeArb = (n: number) =>
  fc.integer({ min: 0, max: n - 1 }).chain((from) => fc.integer({ min: from + 1, max: n }).map((to) => [from, to] as const));

const routeArb = fc.integer({ min: 1, max: MAX_SEGMENTS }).chain((n) =>
  fc.record({ n: fc.constant(n), a: rangeArb(n), b: rangeArb(n) }),
);

describe("oracle: pairwise overlap", () => {
  it("segMask overlap agrees with interval overlap on 100,000 random pairs", () => {
    fc.assert(
      fc.property(routeArb, ({ n, a, b }) => {
        const intervalsOverlap = a[0] < b[1] && b[0] < a[1]; // classic half-open interval test
        expect(overlaps(segMask(a[0], a[1], n), segMask(b[0], b[1], n))).toBe(intervalsOverlap);
      }),
      { numRuns: 100_000 },
    );
  });

  it("matches a per-segment loop for the mask value itself", () => {
    fc.assert(
      fc.property(routeArb, ({ n, a }) => {
        const naive = new NaiveSeat(n);
        naive.occupy(a[0], a[1]);
        expect(segMask(a[0], a[1], n)).toBe(naive.toMask());
      }),
      { numRuns: 50_000 },
    );
  });
});

describe("oracle: random sell/cancel sequences", () => {
  type Op = { kind: "sell" | "cancel"; pick: number; range: readonly [number, number] };

  it("keeps the bitmask seat identical to the naive seat through 10,000 random histories", () => {
    const scenario = fc.integer({ min: 1, max: MAX_SEGMENTS }).chain((n) =>
      fc.record({
        n: fc.constant(n),
        ops: fc.array(
          fc.record({ kind: fc.constantFrom("sell", "cancel"), pick: fc.nat(1000), range: rangeArb(n) }) as fc.Arbitrary<Op>,
          { minLength: 1, maxLength: 60 },
        ),
      }),
    );

    fc.assert(
      fc.property(scenario, ({ n, ops }) => {
        const naive = new NaiveSeat(n);
        let mask = 0;
        const active: (readonly [number, number])[] = []; // bookings currently sold

        for (const op of ops) {
          if (op.kind === "sell") {
            const [f, t] = op.range;
            const expectFree = naive.isFree(f, t);
            expect(isFree(mask, segMask(f, t, n))).toBe(expectFree);
            if (expectFree) {
              mask = occupy(mask, segMask(f, t, n));
              naive.occupy(f, t);
              active.push(op.range);
            } else {
              expect(() => occupy(mask, segMask(f, t, n))).toThrow(InventoryError);
            }
          } else if (active.length > 0) {
            const [f, t] = active.splice(op.pick % active.length, 1)[0]!;
            mask = release(mask, segMask(f, t, n));
            naive.release(f, t);
          }
          expect(mask).toBe(naive.toMask());
        }
        // Cancelling everything that is left must return the seat to empty.
        for (const [f, t] of active) mask = release(mask, segMask(f, t, n));
        expect(mask).toBe(0);
      }),
      { numRuns: 10_000 },
    );
  });
});

describe("oracle: capacity (no double-selling)", () => {
  it("never lets two bookings that share a segment both succeed, over 20,000 random trips", () => {
    // Offer many random bookings to one seat; whatever subset is accepted must be pairwise disjoint.
    const scenario = fc.integer({ min: 1, max: MAX_SEGMENTS }).chain((n) =>
      fc.record({ n: fc.constant(n), tries: fc.array(rangeArb(n), { minLength: 1, maxLength: 40 }) }),
    );
    fc.assert(
      fc.property(scenario, ({ n, tries }) => {
        let mask = 0;
        const accepted: (readonly [number, number])[] = [];
        for (const [f, t] of tries) {
          if (isFree(mask, segMask(f, t, n))) {
            mask = occupy(mask, segMask(f, t, n));
            accepted.push([f, t]);
          }
        }
        for (let i = 0; i < accepted.length; i++) {
          for (let j = i + 1; j < accepted.length; j++) {
            const [a, b] = [accepted[i]!, accepted[j]!];
            expect(a[0] < b[1] && b[0] < a[1]).toBe(false);
          }
        }
      }),
      { numRuns: 20_000 },
    );
  });
});

describe("oracle: pricing", () => {
  it("is additive over any split point, over 20,000 random routes", () => {
    const scenario = fc.integer({ min: 2, max: MAX_SEGMENTS }).chain((n) =>
      fc.record({
        prices: fc.array(fc.integer({ min: 1, max: 10_000_000 }), { minLength: n, maxLength: n }),
        from: fc.integer({ min: 0, max: n - 2 }),
      }).chain(({ prices, from }) =>
        fc.integer({ min: from + 2, max: n }).chain((to) =>
          fc.integer({ min: from + 1, max: to - 1 }).map((mid) => ({ prices, from, mid, to })),
        ),
      ),
    );
    fc.assert(
      fc.property(scenario, ({ prices, from, mid, to }) => {
        expect(segmentPrice(prices, from, mid) + segmentPrice(prices, mid, to)).toBe(segmentPrice(prices, from, to));
      }),
      { numRuns: 20_000 },
    );
  });
});
