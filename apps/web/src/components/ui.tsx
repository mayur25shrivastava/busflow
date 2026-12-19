import { useEffect, useState, type ReactNode } from "react";
import { ApiError } from "../api";

export function ErrorNote({ error }: { error: unknown }) {
  if (!error) return null;
  const msg = error instanceof ApiError ? error.message : error instanceof Error ? error.message : String(error);
  return (
    <div className="note error" role="alert">
      {msg}
    </div>
  );
}

export function Empty({ children }: { children: ReactNode }) {
  return <p className="empty">{children}</p>;
}

export function Badge({ tone, children }: { tone: "ok" | "warn" | "bad" | "info" | "muted"; children: ReactNode }) {
  return <span className={`pill ${tone}`}>{children}</span>;
}

/** Label + control (used by the sign-in and operator forms). */
export function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <label className="field">
      {label}
      {children}
    </label>
  );
}

/** Trip/booking/waitlist state as a small chip (class names are styled in styles.css). */
export function StateChip({ state }: { state: string }) {
  return <span className={`chip chip-${state.toLowerCase()}`}>{state.replace("_", " ").toLowerCase()}</span>;
}

const BOOKING_TONE = { HELD: "warn", PAYMENT_PENDING: "warn", CONFIRMED: "ok", EXPIRED: "muted", CANCELLED: "bad", REFUNDED: "info" } as const;
export const bookingTone = (s: keyof typeof BOOKING_TONE) => BOOKING_TONE[s];

/** Run an async action with loading + error state. */
export function useAction<A extends unknown[], R>(fn: (...a: A) => Promise<R>) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const run = async (...a: A): Promise<R | undefined> => {
    setBusy(true);
    setError(null);
    try {
      return await fn(...a);
    } catch (e) {
      setError(e);
      return undefined;
    } finally {
      setBusy(false);
    }
  };
  return { run, busy, error, clear: () => setError(null) };
}

/** Load once and on demand: tiny stand-in for a data-fetching library. */
export function useLoad<T>(load: () => Promise<T>, deps: unknown[] = [], pollMs?: number) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [loading, setLoading] = useState(true);
  const [tick, setTick] = useState(0);
  useEffect(() => {
    let alive = true;
    load().then(
      (d) => alive && (setData(d), setError(null), setLoading(false)),
      (e) => alive && (setError(e), setLoading(false)),
    );
    const t = pollMs ? setInterval(() => setTick((n) => n + 1), pollMs) : undefined;
    return () => {
      alive = false;
      if (t) clearInterval(t);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [...deps, tick]);
  return { data, error, loading, reload: () => setTick((n) => n + 1) };
}
