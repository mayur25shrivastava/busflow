import { z } from "zod";
import { MAX_SEATS_PER_BOOKING, MAX_SEATS_PER_BUS, MAX_STOPS_PER_ROUTE } from "./constants";

/* ---------- common ---------- */

export const objectIdSchema = z.string().regex(/^[a-f0-9]{24}$/i, "must be a 24-character hex id");

export const paginationQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});

/* ---------- auth ---------- */

// bcrypt only uses the first 72 bytes, so longer passwords add no security.
const passwordSchema = z.string().min(8).max(72);
const emailSchema = z.string().trim().toLowerCase().email().max(254);
const nameSchema = z.string().trim().min(1).max(100);

export const registerSchema = z.object({
  email: emailSchema,
  password: passwordSchema,
  name: nameSchema,
});

export const loginSchema = z.object({
  email: emailSchema,
  password: z.string().min(1).max(72),
});

export const refreshSchema = z.object({
  refreshToken: z.string().min(20).max(256),
});

export const createOperatorSchema = registerSchema.extend({
  companyName: z.string().trim().min(1).max(120),
});

/* ---------- stops ---------- */

export const createStopSchema = z.object({
  name: z.string().trim().min(1).max(100),
  city: z.string().trim().min(1).max(100),
  location: z
    .object({ lat: z.number().min(-90).max(90), lng: z.number().min(-180).max(180) })
    .optional(),
});
export const updateStopSchema = createStopSchema.partial();

export const listStopsQuerySchema = paginationQuerySchema.extend({
  city: z.string().trim().min(1).max(100).optional(),
  q: z.string().trim().min(1).max(100).optional(),
});

/* ---------- routes ---------- */

const routeStopSchema = z.object({
  stopId: objectIdSchema,
  distanceKm: z.number().min(0).max(5000),
  minutesFromStart: z.number().int().min(0).max(60 * 72),
});

/**
 * Stops are listed in travel order. The first stop is the origin (0 km, 0 min) and both
 * distance and time must strictly increase, so every segment has positive length and
 * duration. A stop may appear only once (no loop routes).
 */
const routeStopsSchema = z
  .array(routeStopSchema)
  .min(2, "a route needs at least two stops")
  .max(MAX_STOPS_PER_ROUTE, `a route can have at most ${MAX_STOPS_PER_ROUTE} stops`)
  .superRefine((stops, ctx) => {
    const first = stops[0];
    if (first && (first.distanceKm !== 0 || first.minutesFromStart !== 0)) {
      ctx.addIssue({ code: "custom", message: "first stop must have distanceKm 0 and minutesFromStart 0" });
    }
    const seen = new Set<string>();
    stops.forEach((s, i) => {
      const id = s.stopId.toLowerCase();
      if (seen.has(id)) ctx.addIssue({ code: "custom", path: [i, "stopId"], message: "duplicate stop in route" });
      seen.add(id);
      const prev = stops[i - 1];
      if (prev && s.distanceKm <= prev.distanceKm) {
        ctx.addIssue({ code: "custom", path: [i, "distanceKm"], message: "distanceKm must strictly increase" });
      }
      if (prev && s.minutesFromStart <= prev.minutesFromStart) {
        ctx.addIssue({ code: "custom", path: [i, "minutesFromStart"], message: "minutesFromStart must strictly increase" });
      }
    });
  });

export const createRouteSchema = z.object({
  name: z.string().trim().min(1).max(120),
  stops: routeStopsSchema,
  /** Admins must say which operator the route belongs to; operators may omit it. */
  operatorId: objectIdSchema.optional(),
});
export const updateRouteSchema = z.object({
  name: z.string().trim().min(1).max(120).optional(),
  stops: routeStopsSchema.optional(),
});

export const listRoutesQuerySchema = paginationQuerySchema.extend({
  operatorId: objectIdSchema.optional(),
  stopId: objectIdSchema.optional(),
});

/* ---------- buses ---------- */

export const createBusSchema = z
  .object({
    regNo: z
      .string()
      .trim()
      .toUpperCase()
      .regex(/^[A-Z0-9 -]{4,20}$/, "registration number must be 4-20 letters, digits, spaces or dashes"),
    name: z.string().trim().min(1).max(100).optional(),
    rows: z.number().int().min(1).max(20),
    cols: z.number().int().min(1).max(6),
    operatorId: objectIdSchema.optional(),
  })
  .refine((b) => b.rows * b.cols <= MAX_SEATS_PER_BUS, {
    message: `a bus can have at most ${MAX_SEATS_PER_BUS} seats`,
    path: ["rows"],
  });
export const updateBusSchema = z.object({ name: z.string().trim().min(1).max(100).optional() });

export const listBusesQuerySchema = paginationQuerySchema.extend({
  operatorId: objectIdSchema.optional(),
});

/* ---------- trips ---------- */

/** Prices are integers in minor units (paise) to avoid floating-point money. */
const segmentPricesSchema = z.array(z.number().int().min(1).max(10_000_000)).min(1).max(MAX_STOPS_PER_ROUTE - 1);

export const createTripSchema = z.object({
  routeId: objectIdSchema,
  busId: objectIdSchema,
  departureAt: z.coerce.date(),
  segmentPrices: segmentPricesSchema,
  operatorId: objectIdSchema.optional(),
});
export const updateTripSchema = z
  .object({
    departureAt: z.coerce.date().optional(),
    segmentPrices: segmentPricesSchema.optional(),
  })
  .refine((v) => v.departureAt !== undefined || v.segmentPrices !== undefined, {
    message: "provide departureAt and/or segmentPrices",
  });

/** Operator toggle for a trip's waiting room: at most `maxActive` people may be inside the booking funnel at once. */
export const waitingRoomConfigSchema = z.object({
  enabled: z.boolean(),
  maxActive: z.number().int().min(1).max(10_000).default(50),
});
export type WaitingRoomConfigInput = z.infer<typeof waitingRoomConfigSchema>;

export const listTripsQuerySchema = paginationQuerySchema.extend({
  operatorId: objectIdSchema.optional(),
  routeId: objectIdSchema.optional(),
  busId: objectIdSchema.optional(),
  /** Calendar date (YYYY-MM-DD) in the application timezone. */
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  status: z.enum(["DRAFT", "SCHEDULED", "CANCELLED"]).optional(),
});

/* ---------- search ---------- */

/** YYYY-MM-DD that is also a real calendar date (rejects 2031-02-30, which `new Date` would roll over). */
const calendarDateSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "date must be YYYY-MM-DD")
  .refine((s) => {
    const d = new Date(`${s}T00:00:00Z`);
    return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
  }, "not a real calendar date");

export const searchTripsQuerySchema = z
  .object({
    from: objectIdSchema,
    to: objectIdSchema,
    /** The date the passenger BOARDS (at the `from` stop), in the application timezone. */
    date: calendarDateSchema,
    /** Also list trips with no free seat for this segment (the waitlist in Phase 4 needs them). */
    includeSoldOut: z.enum(["true", "false"]).default("false").transform((v) => v === "true"),
  })
  .refine((q) => q.from.toLowerCase() !== q.to.toLowerCase(), { message: "from and to must be different stops", path: ["to"] });

export const seatMapQuerySchema = z
  .object({ from: objectIdSchema, to: objectIdSchema })
  .refine((q) => q.from.toLowerCase() !== q.to.toLowerCase(), { message: "from and to must be different stops", path: ["to"] });

export type SearchTripsQuery = z.infer<typeof searchTripsQuerySchema>;

/* ---------- bookings ---------- */

/** Header value chosen by the client, one per logical operation; retries reuse it. */
export const idempotencyKeySchema = z
  .string()
  .regex(/^[A-Za-z0-9._:-]{8,128}$/, "Idempotency-Key must be 8-128 characters: letters, digits, . _ : -");

export const holdBookingSchema = z
  .object({
    tripId: objectIdSchema,
    from: objectIdSchema,
    to: objectIdSchema,
    seatIndexes: z
      .array(z.number().int().min(0).max(MAX_SEATS_PER_BUS - 1))
      .min(1)
      .max(MAX_SEATS_PER_BOOKING, `at most ${MAX_SEATS_PER_BOOKING} seats per booking`),
  })
  .refine((b) => b.from.toLowerCase() !== b.to.toLowerCase(), { message: "from and to must be different stops", path: ["to"] })
  .refine((b) => new Set(b.seatIndexes).size === b.seatIndexes.length, { message: "seatIndexes must be unique", path: ["seatIndexes"] });

export const listBookingsQuerySchema = paginationQuerySchema.extend({
  state: z.enum(["HELD", "PAYMENT_PENDING", "CONFIRMED", "EXPIRED", "CANCELLED", "REFUNDED"]).optional(),
});

/** Body of a payment-gateway webhook (the mock gateway sends exactly this shape). */
export const paymentWebhookSchema = z.object({
  id: z.string().min(8).max(128),
  type: z.enum(["payment.captured", "payment.failed"]),
  createdAt: z.string().datetime(),
  data: z.object({
    orderId: z.string().min(1).max(128),
    paymentId: z.string().min(1).max(128),
    amount: z.number().int().min(0),
    currency: z.string().length(3),
  }),
});
export type PaymentWebhook = z.infer<typeof paymentWebhookSchema>;

export type HoldBookingInput = z.infer<typeof holdBookingSchema>;

export const joinWaitlistSchema = z.object({
  tripId: objectIdSchema,
  from: objectIdSchema,
  to: objectIdSchema,
  seatCount: z.number().int().min(1).max(MAX_SEATS_PER_BOOKING),
});
export type JoinWaitlistInput = z.infer<typeof joinWaitlistSchema>;

export const listNotificationsQuerySchema = paginationQuerySchema.extend({
  unreadOnly: z
    .enum(["true", "false"])
    .optional()
    .transform((v) => v === "true"),
});

export type RegisterInput = z.infer<typeof registerSchema>;
export type CreateRouteInput = z.infer<typeof createRouteSchema>;
export type CreateBusInput = z.infer<typeof createBusSchema>;
export type CreateTripInput = z.infer<typeof createTripSchema>;
