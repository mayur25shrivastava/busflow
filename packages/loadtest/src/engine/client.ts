import type { Metrics, Outcome } from "./metrics";

// Response bodies are untyped JSON from the system under test; callers narrow what they read.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export interface CallResult<T = Record<string, any>> {
  status: number;
  /** The API's error code (e.g. SEATS_UNAVAILABLE) when the response was an error body. */
  code: string | undefined;
  json: T;
  ms: number;
}

export interface CallOptions {
  op: string;
  method?: string;
  path: string;
  token?: string | undefined;
  body?: unknown;
  headers?: Record<string, string>;
  /**
   * When the request SHOULD have started. Latency is measured from here, not from when the
   * generator got round to sending it. This is the coordinated-omission fix: a generator that
   * measures from the moment it actually sends hides every stall it causes itself (see ADR 0018).
   */
  intendedStartMs?: number;
  /** Where to send it; defaults to the API. */
  baseUrl?: string;
  /** Record the call in the metrics (default true; setup calls pass false). */
  measure?: boolean;
}

/** 4xx responses the scenarios provoke on purpose: they show the system defending itself. */
function classify(status: number, code: string | undefined): Outcome {
  if (status >= 200 && status < 400) return "ok";
  if (status === 409 || status === 429) return "expected";
  if (status === 403 && code === "WAITING_ROOM_REQUIRED") return "expected";
  return "error";
}

export class Api {
  constructor(
    readonly baseUrl: string,
    private readonly metrics: Metrics,
    private readonly timeoutMs = 20_000,
  ) {}

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  async call<T = Record<string, any>>(o: CallOptions): Promise<CallResult<T>> {
    const started = performance.now();
    // Time already "owed" because the generator was late: counts as latency.
    const owed = o.intendedStartMs !== undefined ? Math.max(0, Date.now() - o.intendedStartMs) : 0;
    if (owed > 0) this.metrics.recordLag(owed);
    let status = 0;
    let json: unknown = {};
    try {
      const res = await fetch(`${o.baseUrl ?? this.baseUrl}${o.path}`, {
        method: o.method ?? (o.body !== undefined ? "POST" : "GET"),
        headers: {
          ...(o.body !== undefined ? { "content-type": "application/json" } : {}),
          ...(o.token ? { authorization: `Bearer ${o.token}` } : {}),
          ...(o.headers ?? {}),
        },
        ...(o.body !== undefined ? { body: JSON.stringify(o.body) } : {}),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      status = res.status;
      const text = await res.text();
      try {
        json = text ? JSON.parse(text) : {};
      } catch {
        json = {};
      }
    } catch {
      status = 0; // connection refused / reset / timeout: counted with the time it took, never dropped
    }
    const ms = performance.now() - started + owed;
    const code = (json as { error?: { code?: string } })?.error?.code;
    if (o.measure !== false) this.metrics.record(o.op, classify(status, code), status, ms);
    return { status, code, json: json as T, ms };
  }
}
