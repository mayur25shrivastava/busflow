/**
 * Thin fetch wrapper for the BusFlow API.
 *  - access token in memory + localStorage; one transparent refresh when the API says TOKEN_EXPIRED
 *    (concurrent requests share the same refresh call, so a rotating refresh token is never replayed)
 *  - every failure becomes an ApiError carrying the server's error code, so screens react to codes, not text
 */
export class ApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly details?: unknown,
    public readonly retryAfterSeconds?: number,
  ) {
    super(message);
  }
}

const KEY = "busflow.tokens";
export interface Tokens {
  accessToken: string;
  refreshToken: string;
}

function readTokens(): Tokens | null {
  try {
    const raw = localStorage.getItem(KEY);
    return raw ? (JSON.parse(raw) as Tokens) : null;
  } catch {
    return null;
  }
}
let tokens: Tokens | null = readTokens();
const listeners = new Set<() => void>();

export function setTokens(t: Tokens | null): void {
  tokens = t;
  try {
    if (t) localStorage.setItem(KEY, JSON.stringify(t));
    else localStorage.removeItem(KEY);
  } catch {
    /* storage unavailable: the session just will not survive a reload */
  }
  listeners.forEach((l) => l());
}
export const hasTokens = () => tokens !== null;
export const onTokensChange = (fn: () => void) => {
  listeners.add(fn);
  return () => void listeners.delete(fn);
};

let refreshing: Promise<boolean> | null = null;
async function refresh(): Promise<boolean> {
  if (!tokens) return false;
  refreshing ??= (async () => {
    try {
      const res = await fetch("/api/v1/auth/refresh", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ refreshToken: tokens!.refreshToken }),
      });
      if (!res.ok) return false;
      setTokens((await res.json()) as Tokens);
      return true;
    } catch {
      return false;
    } finally {
      setTimeout(() => (refreshing = null), 0);
    }
  })();
  return refreshing;
}

export interface RequestOptions {
  method?: string;
  body?: unknown;
  headers?: Record<string, string>;
  /** Skip the Authorization header (public endpoints). */
  anonymous?: boolean;
  signal?: AbortSignal;
}

export async function api<T>(path: string, opts: RequestOptions = {}, retried = false): Promise<T> {
  const headers: Record<string, string> = { ...(opts.headers ?? {}) };
  if (opts.body !== undefined) headers["Content-Type"] = "application/json";
  if (tokens && !opts.anonymous) headers.Authorization = `Bearer ${tokens.accessToken}`;
  let res: Response;
  try {
    res = await fetch(`/api/v1${path}`, {
      method: opts.method ?? (opts.body !== undefined ? "POST" : "GET"),
      headers,
      ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
      ...(opts.signal ? { signal: opts.signal } : {}),
    });
  } catch (err) {
    if ((err as Error).name === "AbortError") throw err;
    throw new ApiError(0, "NETWORK", "Cannot reach the server. Check your connection and try again.");
  }
  if (res.status === 204) return undefined as T;
  const text = await res.text();
  const data = text ? (JSON.parse(text) as unknown) : undefined;
  if (res.ok) return data as T;
  const e = (data as { error?: { code?: string; message?: string; details?: unknown } } | undefined)?.error;
  if (res.status === 401 && e?.code === "TOKEN_EXPIRED" && !retried && !opts.anonymous && (await refresh())) {
    return api<T>(path, opts, true);
  }
  const retryAfter = Number(res.headers.get("retry-after"));
  throw new ApiError(res.status, e?.code ?? "UNKNOWN", e?.message ?? `Request failed (${res.status})`, e?.details, retryAfter > 0 ? retryAfter : undefined);
}

/* ------------------------------ response types ------------------------------ */

export interface User {
  id: string;
  email: string;
  name: string;
  role: "passenger" | "operator" | "admin";
  companyName?: string;
}
export interface Stop {
  id: string;
  name: string;
  city: string;
}
export interface SearchItem {
  tripId: string;
  routeName: string;
  operator: { id: string; companyName: string };
  bus: { id: string; regNo: string; name?: string };
  from: { stopId: string; name: string; city: string };
  to: { stopId: string; name: string; city: string };
  boardingAt: string;
  arrivalAt: string;
  durationMinutes: number;
  price: number;
  seatsAvailable: number;
  totalSeats: number;
}
export type SeatState = "free" | "held" | "booked";
export interface SeatMap {
  tripId: string;
  boardingAt: string;
  arrivalAt: string;
  price: number;
  layout: { rows: number; cols: number };
  waitingRoom: boolean;
  seats: { seatIndex: number; label: string; row: number; col: number; state: SeatState }[];
  summary: { total: number; free: number; held: number; booked: number };
}
export type BookingState = "HELD" | "PAYMENT_PENDING" | "CONFIRMED" | "EXPIRED" | "CANCELLED" | "REFUNDED";
export interface Booking {
  id: string;
  tripId: string;
  fromStopId: string;
  toStopId: string;
  seatIndexes: number[];
  amount: number;
  state: BookingState;
  holdExpiresAt: string;
  boardingAt: string;
  refundAmount?: number;
  createdAt: string;
}
export type WaitlistState = "WAITING" | "OFFERED" | "CONVERTED" | "EXPIRED" | "CANCELLED";
export interface WaitlistEntry {
  id: string;
  tripId: string;
  fromStopId: string;
  toStopId: string;
  seatCount: number;
  state: WaitlistState;
  offeredBookingId: string | null;
  offerExpiresAt: string | null;
  position?: number;
}
export interface Notice {
  id: string;
  type: string;
  title: string;
  body: string;
  readAt: string | null;
  createdAt: string;
}
export type RoomStatus =
  | { state: "NOT_REQUIRED" }
  | { state: "ADMITTED"; expiresAt: string }
  | { state: "WAITING"; position: number; queueLength: number }
  | { state: "NOT_IN_ROOM" };
export interface Page<T> {
  items: T[];
  page: number;
  limit: number;
  total: number;
}
