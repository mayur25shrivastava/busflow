/**
 * Latency histogram with logarithmic buckets (a tiny HDR-style histogram): constant memory, O(1)
 * record, and every reported percentile is within ~1% of the true value. Averages hide tail
 * latency, so the simulator only ever reports percentiles from histograms like this one.
 *
 * Bucket i covers [GROWTH^i * MIN_MS, GROWTH^(i+1) * MIN_MS); a percentile reports the bucket's
 * geometric midpoint. Values below MIN_MS land in bucket 0; values above MAX_MS in the last one.
 */
const MIN_MS = 0.05;
const MAX_MS = 600_000;
const GROWTH = 1.02;
const BUCKETS = Math.ceil(Math.log(MAX_MS / MIN_MS) / Math.log(GROWTH)) + 1;
const LOG_GROWTH = Math.log(GROWTH);

export class Histogram {
  private counts = new Uint32Array(BUCKETS);
  count = 0;
  max = 0;
  private sum = 0;

  record(ms: number): void {
    const v = Math.max(0, ms);
    const i = v <= MIN_MS ? 0 : Math.min(BUCKETS - 1, Math.floor(Math.log(v / MIN_MS) / LOG_GROWTH));
    this.counts[i]!++;
    this.count++;
    this.sum += v;
    if (v > this.max) this.max = v;
  }

  /** The value below which `p` percent (0-100) of the samples fall. 0 when empty. */
  percentile(p: number): number {
    if (this.count === 0) return 0;
    if (p >= 100) return this.max;
    const target = Math.max(1, Math.ceil((p / 100) * this.count));
    let seen = 0;
    for (let i = 0; i < BUCKETS; i++) {
      seen += this.counts[i]!;
      if (seen >= target) {
        if (i === BUCKETS - 1) return this.max; // clamped overflow bucket: the exact max is the honest answer
        const lo = MIN_MS * GROWTH ** i;
        return Math.min(this.max, lo * Math.sqrt(GROWTH));
      }
    }
    return this.max;
  }

  mean(): number {
    return this.count === 0 ? 0 : this.sum / this.count;
  }

  merge(other: Histogram): void {
    for (let i = 0; i < BUCKETS; i++) this.counts[i]! += other.counts[i]!;
    this.count += other.count;
    this.sum += other.sum;
    this.max = Math.max(this.max, other.max);
  }

  reset(): void {
    this.counts.fill(0);
    this.count = 0;
    this.sum = 0;
    this.max = 0;
  }

  summary() {
    return { count: this.count, mean: round(this.mean()), p50: round(this.percentile(50)), p90: round(this.percentile(90)), p95: round(this.percentile(95)), p99: round(this.percentile(99)), max: round(this.max) };
  }
}

const round = (n: number) => Math.round(n * 100) / 100;
export type LatencySummary = ReturnType<Histogram["summary"]>;
