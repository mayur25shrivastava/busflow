export const ROLES = ["passenger", "operator", "admin"] as const;
export type Role = (typeof ROLES)[number];

/**
 * A route with N stops has N-1 segments. Per-seat occupancy is stored as a bitmask with one
 * bit per segment (Phase 2), so the number of segments is capped at 30: bitwise ops in
 * JavaScript and in Redis Lua work on 32-bit signed integers, and bit 31 is the sign bit.
 * See docs/adr/0001-segment-bitmask.md.
 */
export const MAX_SEGMENTS = 30;
export const MAX_STOPS_PER_ROUTE = MAX_SEGMENTS + 1;

export const MAX_SEATS_PER_BUS = 60;

/** Most seats one booking may hold (prevents one user hoarding a bus). */
export const MAX_SEATS_PER_BOOKING = 6;
/** A user may be waiting for at most this many (trip, segment) combinations at once. */
export const MAX_ACTIVE_WAITLIST_ENTRIES = 5;

/** Timezone used to derive a trip's calendar "service date" from its departure instant. */
export const APP_TIMEZONE = "Asia/Kolkata";

export const TRIP_STATUSES = ["DRAFT", "SCHEDULED", "CANCELLED"] as const;
export type TripStatus = (typeof TRIP_STATUSES)[number];

export const ERROR_CODES = {
  VALIDATION_ERROR: "VALIDATION_ERROR",
  UNAUTHENTICATED: "UNAUTHENTICATED",
  INVALID_CREDENTIALS: "INVALID_CREDENTIALS",
  TOKEN_EXPIRED: "TOKEN_EXPIRED",
  REFRESH_TOKEN_INVALID: "REFRESH_TOKEN_INVALID",
  FORBIDDEN: "FORBIDDEN",
  NOT_FOUND: "NOT_FOUND",
  CONFLICT: "CONFLICT",
  EMAIL_TAKEN: "EMAIL_TAKEN",
  ROUTE_IN_USE: "ROUTE_IN_USE",
  BUS_IN_USE: "BUS_IN_USE",
  STOP_IN_USE: "STOP_IN_USE",
  BUS_SCHEDULE_CONFLICT: "BUS_SCHEDULE_CONFLICT",
  TRIP_NOT_EDITABLE: "TRIP_NOT_EDITABLE",
  TRIP_DEPARTED: "TRIP_DEPARTED",
  SEATS_UNAVAILABLE: "SEATS_UNAVAILABLE",
  HOLD_LOST: "HOLD_LOST",
  BOOKING_STATE_INVALID: "BOOKING_STATE_INVALID",
  WAITLIST_NOT_NEEDED: "WAITLIST_NOT_NEEDED",
  ALREADY_ON_WAITLIST: "ALREADY_ON_WAITLIST",
  WAITLIST_LIMIT: "WAITLIST_LIMIT",
  IDEMPOTENCY_KEY_REUSED: "IDEMPOTENCY_KEY_REUSED",
  IDEMPOTENCY_IN_PROGRESS: "IDEMPOTENCY_IN_PROGRESS",
  WEBHOOK_SIGNATURE_INVALID: "WEBHOOK_SIGNATURE_INVALID",
  RATE_LIMITED: "RATE_LIMITED",
  WAITING_ROOM_REQUIRED: "WAITING_ROOM_REQUIRED",
  SERVICE_UNAVAILABLE: "SERVICE_UNAVAILABLE",
  INTERNAL_ERROR: "INTERNAL_ERROR",
} as const;
export type ErrorCode = (typeof ERROR_CODES)[keyof typeof ERROR_CODES];
