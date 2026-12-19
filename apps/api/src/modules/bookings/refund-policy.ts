/**
 * REFUND RULES for cancelling a CONFIRMED booking. Pure functions, so the policy can be tested
 * exhaustively and reused by the frontend to show "you will get back X" before the user confirms.
 *
 * The tier is chosen by how long before the bus reaches the passenger's BOARDING stop the
 * cancellation happens. Tiers are checked from the most generous down; the first whose
 * `minHours` is satisfied applies.
 */
export const REFUND_TIERS: readonly { minHours: number; percent: number }[] = [
  { minHours: 48, percent: 90 },
  { minHours: 24, percent: 75 },
  { minHours: 12, percent: 50 },
  { minHours: 2, percent: 25 },
  { minHours: 0, percent: 0 },
];

const MS_PER_HOUR = 3_600_000;

/** Percentage refunded when cancelling `msBeforeBoarding` before boarding. Never negative. */
export function refundPercent(msBeforeBoarding: number): number {
  const hours = msBeforeBoarding / MS_PER_HOUR;
  for (const tier of REFUND_TIERS) if (hours >= tier.minHours) return tier.percent;
  return 0;
}

/**
 * Refund in paise. Rounded DOWN to a whole paisa so we never refund more than the policy allows
 * (integer arithmetic only: no floating-point money).
 */
export function refundAmount(amountPaise: number, msBeforeBoarding: number): number {
  return Math.floor((amountPaise * refundPercent(msBeforeBoarding)) / 100);
}
