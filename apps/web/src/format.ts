/** Money is integer paise everywhere in the API; only the UI turns it into rupees. */
export const rupees = (paise: number): string =>
  new Intl.NumberFormat("en-IN", { style: "currency", currency: "INR", maximumFractionDigits: paise % 100 === 0 ? 0 : 2 }).format(paise / 100);

const IST = "Asia/Kolkata";
export const dateTime = (iso: string): string =>
  new Intl.DateTimeFormat("en-IN", { timeZone: IST, day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }).format(new Date(iso));
export const timeOnly = (iso: string): string =>
  new Intl.DateTimeFormat("en-IN", { timeZone: IST, hour: "2-digit", minute: "2-digit" }).format(new Date(iso));

/** YYYY-MM-DD for "today + n days" in IST (the API's search date is the IST boarding date). */
export function istDate(offsetDays = 0, now = Date.now()): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: IST }).format(new Date(now + offsetDays * 86_400_000));
}

export const duration = (minutes: number): string => `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, "0")}m`;

/** mm:ss, never negative. */
export function clock(msLeft: number): string {
  const s = Math.max(0, Math.ceil(msLeft / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

/** Idempotency keys must be 8-128 chars of A-Za-z0-9._:- */
export const newKey = (): string => `web-${crypto.randomUUID()}`;
