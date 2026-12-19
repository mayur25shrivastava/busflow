import { APP_TIMEZONE } from "@busflow/shared";

/** Calendar date (YYYY-MM-DD) of an instant in the application timezone. */
export function serviceDateOf(instant: Date, timeZone: string = APP_TIMEZONE): string {
  // The en-CA locale formats dates as YYYY-MM-DD.
  return new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(instant);
}

/**
 * Shift a YYYY-MM-DD string by whole days. Pure calendar arithmetic done in UTC, so it is
 * unaffected by the server's timezone or daylight-saving rules.
 */
export function addDays(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}
