import { describe, expect, it } from "vitest";
import { Histogram } from "../src/engine/histogram";
import { Metrics } from "../src/engine/metrics";

describe("Histogram", () => {
  it("reports percentiles within ~2% of the exact value", () => {
    const h = new Histogram();
    const xs: number[] = [];
    let seed = 42;
    for (let i = 0; i < 50_000; i++) {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      const v = 1 + (seed / 2 ** 32) ** 3 * 2000; // heavy-tailed, 1..2001 ms
      xs.push(v);
      h.record(v);
    }
    xs.sort((a, b) => a - b);
    for (const p of [50, 90, 95, 99, 99.9]) {
      const exact = xs[Math.ceil((p / 100) * xs.length) - 1]!;
      expect(Math.abs(h.percentile(p) - exact) / exact).toBeLessThan(0.02);
    }
    expect(h.count).toBe(50_000);
  });

  it("handles empty, tiny and huge values, and merges", () => {
    const a = new Histogram();
    expect(a.percentile(99)).toBe(0);
    a.record(0);
    a.record(10_000_000); // clamped into the last bucket, max still exact
    expect(a.max).toBe(10_000_000);
    const b = new Histogram();
    b.record(5);
    b.merge(a);
    expect(b.count).toBe(3);
    expect(b.percentile(100)).toBe(10_000_000);
  });

  it("a tail that averages hide: 1% of requests at 2s moves p99 but barely the mean", () => {
    const h = new Histogram();
    for (let i = 0; i < 990; i++) h.record(10);
    for (let i = 0; i < 10; i++) h.record(2000);
    expect(h.mean()).toBeLessThan(35);
    expect(h.percentile(99.5)).toBeGreaterThan(1900);
    expect(h.percentile(50)).toBeLessThan(11);
  });
});

describe("Metrics", () => {
  it("separates ok / expected / error and builds one-second ticks", () => {
    const m = new Metrics();
    m.record("hold", "ok", 201, 20);
    m.record("hold", "expected", 409, 5);
    m.record("hold", "error", 500, 100);
    m.record("search", "ok", 200, 3);
    const t = m.tick();
    expect(t.rps).toBe(4);
    expect(t.errorsPerSec).toBe(1);
    expect(t.expectedPerSec).toBe(1);
    const s = m.summary();
    expect(s.requests).toBe(4);
    expect(s.errorRate).toBeCloseTo(0.25);
    expect(s.ops.hold!.codes).toEqual({ 201: 1, 409: 1, 500: 1 });
    expect(m.tick().rps).toBe(0); // the window was reset
  });
});
