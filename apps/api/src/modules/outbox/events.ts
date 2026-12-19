/**
 * Domain events recorded in the outbox. Names are `<aggregate>.<what happened>`. Payloads carry
 * only ids and the few facts consumers need; consumers re-read current state and must tolerate
 * duplicates and reordering (the queue is at-least-once and unordered).
 */
export const EVENTS = {
  bookingConfirmed: "booking.confirmed",
  bookingCancelled: "booking.cancelled",
  bookingExpired: "booking.expired",
  bookingRefunded: "booking.refunded",
  inventoryFreed: "inventory.freed",
  tripCancelled: "trip.cancelled",
} as const;

export interface DomainEvent {
  type: string;
  aggregateId: string;
  payload?: Record<string, unknown>;
}
