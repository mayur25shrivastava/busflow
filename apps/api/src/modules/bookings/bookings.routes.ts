import { Router } from "express";
import { ERROR_CODES, holdBookingSchema, idempotencyKeySchema, listBookingsQuerySchema } from "@busflow/shared";
import { currentUser, requireAuth } from "../../middleware/auth";
import { AppError } from "../../errors";
import { pageOf } from "../../utils/http";
import { serializeBooking, type BookingService } from "./booking.service";

export function bookingsRoutes(bookings: BookingService, jwtSecret: string, holdTtlSeconds: number): Router {
  const r = Router();
  r.use("/bookings", requireAuth(jwtSecret));

  // Idempotency-Key is REQUIRED: a client that cannot retry safely must not be able to double-hold.
  r.post("/bookings/hold", async (req, res) => {
    const key = idempotencyKeySchema.safeParse(req.header("idempotency-key"));
    if (!key.success) {
      throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, "A valid Idempotency-Key header is required", key.error.issues);
    }
    const input = holdBookingSchema.parse(req.body);
    const { booking, replayed } = await bookings.hold(currentUser(req), key.data, input);
    if (replayed) res.setHeader("Idempotent-Replayed", "true");
    res.status(replayed ? 200 : 201).json({ booking: serializeBooking(booking), holdTtlSeconds });
  });

  r.post("/bookings/:id/pay", async (req, res) => {
    const { booking, payment } = await bookings.startPayment(currentUser(req), String(req.params.id));
    res.json({
      booking: serializeBooking(booking),
      payment: { orderId: payment.gatewayOrderId, amount: payment.amount, currency: payment.currency, provider: payment.provider },
    });
  });

  r.post("/bookings/:id/cancel", async (req, res) => {
    const { booking, refund } = await bookings.cancel(currentUser(req), String(req.params.id));
    res.json({ booking: serializeBooking(booking), refund });
  });

  r.get("/bookings", async (req, res) => {
    const { page, limit, state } = listBookingsQuerySchema.parse(req.query);
    const { items, total } = await bookings.list(currentUser(req), { page, limit, state });
    res.json(pageOf(items.map(serializeBooking), total, page, limit));
  });

  r.get("/bookings/:id", async (req, res) => {
    res.json({ booking: serializeBooking(await bookings.get(currentUser(req), String(req.params.id))) });
  });

  return r;
}
