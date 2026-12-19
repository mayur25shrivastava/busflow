import { Histogram, type LatencySummary } from "./histogram";

/**
 * Everything the simulator measures. Two views of the same data:
 *   - cumulative (whole run): the numbers that go in the report and on a resume;
 *   - one-second ticks in a ring buffer: what the live dashboard draws.
 *
 * Request outcomes are classified, never lumped: "ok" (2xx/3xx), "expected" (a 4xx the scenario
 * provokes on purpose, e.g. 409 seat conflict, 429 rate limit), "error" (5xx, timeouts, connection
 * errors). The error rate on the dashboard counts only the last kind: a conflict is the system
 * working, a 500 is not.
 */
export type Outcome = "ok" | "expected" | "error";

export interface OpStats {
  ok: number;
  expected: number;
  error: number;
  latency: Histogram;
  /** The same latencies, but only those since the last tick. */
  window: Histogram;
  /** Status code (0 = network error / timeout) -> count. */
  codes: Record<string, number>;
}

export interface Tick {
  /** Seconds since the run started. */
  t: number;
  rps: number;
  okPerSec: number;
  errorsPerSec: number;
  expectedPerSec: number;
  p50: number;
  p95: number;
  p99: number;
  inflightSessions: number;
  /** How late the load generator ran behind its schedule: if this grows, the generator (not the system) is the bottleneck. */
  lagMs: number;
  counters: Record<string, number>;
  gauges: Record<string, number>;
}

export class Metrics {
  readonly startedAt = Date.now();
  readonly ops = new Map<string, OpStats>();
  readonly counters: Record<string, number> = {};
  readonly gauges: Record<string, number> = {};
  readonly series: Tick[] = [];
  readonly events: { t: number; kind: string; message: string }[] = [];
  readonly overall = new Histogram();
  /** Named latencies that are not single HTTP calls (e.g. "pay -> confirmed" end to end). */
  readonly timings = new Map<string, Histogram>();
  private window = new Histogram();
  private sinceTick = { requests: 0, ok: 0, error: 0, expected: 0 };
  private lastLagMs = 0;
  inflightSessions = 0;
  maxLagMs = 0;

  constructor(private readonly maxTicks = 3600) {}

  op(name: string): OpStats {
    let s = this.ops.get(name);
    if (!s) {
      s = { ok: 0, expected: 0, error: 0, latency: new Histogram(), window: new Histogram(), codes: {} };
      this.ops.set(name, s);
    }
    return s;
  }

  record(op: string, outcome: Outcome, status: number, ms: number): void {
    const s = this.op(op);
    s[outcome]++;
    s.codes[status] = (s.codes[status] ?? 0) + 1;
    s.latency.record(ms);
    s.window.record(ms);
    this.overall.record(ms);
    this.window.record(ms);
    this.sinceTick.requests++;
    this.sinceTick[outcome]++;
  }

  observe(name: string, ms: number): void {
    let h = this.timings.get(name);
    if (!h) this.timings.set(name, (h = new Histogram()));
    h.record(ms);
  }

  inc(name: string, by = 1): void {
    this.counters[name] = (this.counters[name] ?? 0) + by;
  }

  gauge(name: string, value: number): void {
    this.gauges[name] = value;
  }

  event(kind: string, message: string): void {
    this.events.push({ t: this.elapsedS(), kind, message });
    if (this.events.length > 500) this.events.shift();
  }

  recordLag(ms: number): void {
    this.lastLagMs = Math.max(this.lastLagMs, ms);
    if (ms > this.maxLagMs) this.maxLagMs = ms;
  }

  elapsedS(): number {
    return Math.round((Date.now() - this.startedAt) / 100) / 10;
  }

  /** Close the current one-second window and append it to the series. */
  tick(intervalS = 1): Tick {
    const w = this.sinceTick;
    const tick: Tick = {
      t: this.elapsedS(),
      rps: round1(w.requests / intervalS),
      okPerSec: round1(w.ok / intervalS),
      errorsPerSec: round1(w.error / intervalS),
      expectedPerSec: round1(w.expected / intervalS),
      p50: round1(this.window.percentile(50)),
      p95: round1(this.window.percentile(95)),
      p99: round1(this.window.percentile(99)),
      inflightSessions: this.inflightSessions,
      lagMs: Math.round(this.lastLagMs),
      counters: { ...this.counters },
      gauges: { ...this.gauges },
    };
    this.sinceTick = { requests: 0, ok: 0, error: 0, expected: 0 };
    this.window.reset();
    for (const s of this.ops.values()) s.window.reset();
    this.lastLagMs = 0;
    this.series.push(tick);
    if (this.series.length > this.maxTicks) this.series.shift();
    return tick;
  }

  /** Whole-run numbers for the report. */
  summary() {
    const ops: Record<string, { ok: number; expected: number; error: number; codes: Record<string, number>; latencyMs: LatencySummary }> = {};
    let total = 0;
    let errors = 0;
    for (const [name, s] of this.ops) {
      ops[name] = { ok: s.ok, expected: s.expected, error: s.error, codes: s.codes, latencyMs: s.latency.summary() };
      total += s.ok + s.expected + s.error;
      errors += s.error;
    }
    const seconds = Math.max(1, (Date.now() - this.startedAt) / 1000);
    return {
      durationS: Math.round(seconds * 10) / 10,
      requests: total,
      errors,
      errorRate: total === 0 ? 0 : errors / total,
      meanRps: Math.round((total / seconds) * 10) / 10,
      peakRps: Math.max(0, ...this.series.map((t) => t.rps)),
      latencyMs: this.overall.summary(),
      maxLoadgenLagMs: Math.round(this.maxLagMs),
      ops,
      timingsMs: Object.fromEntries([...this.timings].map(([k, h]) => [k, h.summary()])),
      counters: { ...this.counters },
    };
  }
}

const round1 = (n: number) => Math.round(n * 10) / 10;
