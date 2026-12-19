import mongoose, { type Types } from "mongoose";
import { ERROR_CODES, type CreateTripInput } from "@busflow/shared";
import type { Logger } from "@busflow/observability";
import { BusModel, OutboxModel, RouteModel, SeatInventoryModel, TripModel } from "../../db/models";
import { EVENTS } from "../outbox/events";
import { badRequest, conflict, notFound } from "../../errors";
import type { AuthUser } from "../../middleware/auth";
import { serviceDateOf } from "../../utils/dates";
import { toObjectId } from "../../utils/http";
import { assertOwner, resolveOperatorId } from "../ownership";

export interface TripLean {
  _id: unknown;
  operatorId: unknown;
  routeId: unknown;
  busId: unknown;
  departureAt: Date;
  arrivalAt: Date;
  serviceDate: string;
  segmentPrices: number[];
  seatCount: number;
  segmentCount: number;
  status: string;
  waitingRoom?: { enabled: boolean; maxActive: number } | null;
  version: number;
}

export const serializeTrip = (t: TripLean) => ({
  id: String(t._id),
  operatorId: String(t.operatorId),
  routeId: String(t.routeId),
  busId: String(t.busId),
  departureAt: t.departureAt.toISOString(),
  arrivalAt: t.arrivalAt.toISOString(),
  serviceDate: t.serviceDate,
  segmentPrices: t.segmentPrices,
  seatCount: t.seatCount,
  segmentCount: t.segmentCount,
  status: t.status,
  waitingRoom: t.waitingRoom ? { enabled: t.waitingRoom.enabled, maxActive: t.waitingRoom.maxActive } : { enabled: false, maxActive: 0 },
  version: t.version,
});

/** A bus cannot run two trips whose [departure, arrival] windows overlap. */
async function assertBusFree(busId: Types.ObjectId, departureAt: Date, arrivalAt: Date, excludeTripId?: Types.ObjectId) {
  const clash = await TripModel.exists({
    busId,
    status: { $in: ["DRAFT", "SCHEDULED"] },
    departureAt: { $lt: arrivalAt },
    arrivalAt: { $gt: departureAt },
    ...(excludeTripId ? { _id: { $ne: excludeTripId } } : {}),
  });
  if (clash) throw conflict(ERROR_CODES.BUS_SCHEDULE_CONFLICT, "This bus already has a trip overlapping that time");
}

/** Anything that wants to know when a trip's searchable data changes (the search cache). */
export interface TripChangeListener {
  bumpForServiceDate(serviceDate: string): Promise<void>;
}

export class TripsService {
  /**
   * `listener` is told after every committed change that could alter search results. It is
   * optional so scripts (the seed) can use the service without a cache.
   */
  constructor(
    private readonly log: Logger,
    private readonly listener?: TripChangeListener,
  ) {}

  /**
   * Create a trip and one SeatInventory document per seat, without a multi-document transaction.
   *
   * Sequence: (1) insert the trip as DRAFT, (2) idempotently upsert all inventory rows,
   * (3) flip the trip to SCHEDULED. Only SCHEDULED trips are bookable (Phase 2 search filters
   * on it). If the process dies between steps, a DRAFT trip is left behind; completeDraftTrip is
   * idempotent, so recoverDraftTrips() (run at startup) finishes the job. This keeps Phase 1
   * independent of a replica set while remaining crash-safe. Trade-off: for a few milliseconds
   * the trip exists but is not yet visible/bookable, which is the behaviour we want anyway.
   */
  async createTrip(user: AuthUser, input: CreateTripInput) {
    const operatorId = await resolveOperatorId(user, input.operatorId);
    const [route, bus] = await Promise.all([
      RouteModel.findById(toObjectId(input.routeId, "routeId")).lean(),
      BusModel.findById(toObjectId(input.busId, "busId")).lean(),
    ]);
    if (!route) throw notFound("Route");
    if (!bus) throw notFound("Bus");
    // The route and bus must belong to the operator the trip is created for.
    if (route.operatorId.toString() !== operatorId.toString()) throw notFound("Route");
    if (bus.operatorId.toString() !== operatorId.toString()) throw notFound("Bus");

    const segmentCount = route.stops.length - 1;
    if (input.segmentPrices.length !== segmentCount) {
      throw badRequest(`segmentPrices must have exactly ${segmentCount} entries (one per route segment)`);
    }
    if (input.departureAt.getTime() <= Date.now()) throw badRequest("departureAt must be in the future");

    const lastStop = route.stops[route.stops.length - 1];
    if (!lastStop) throw badRequest("Route has no stops");
    const arrivalAt = new Date(input.departureAt.getTime() + lastStop.minutesFromStart * 60_000);
    await assertBusFree(bus._id, input.departureAt, arrivalAt);

    const trip = await TripModel.create({
      operatorId,
      routeId: route._id,
      busId: bus._id,
      departureAt: input.departureAt,
      arrivalAt,
      serviceDate: serviceDateOf(input.departureAt),
      segmentPrices: input.segmentPrices,
      seatCount: bus.seatCount,
      segmentCount,
      status: "DRAFT",
    });

    try {
      await this.completeDraftTrip(trip._id, bus.seatCount);
    } catch (err) {
      // Best effort: leave the DRAFT for the recovery sweep rather than risk a half-deleted trip.
      this.log.error({ err, tripId: trip.id }, "trip inventory creation failed; trip left in DRAFT for recovery");
      throw err;
    }
    const fresh = await TripModel.findById(trip._id).lean();
    if (!fresh) throw notFound("Trip");
    return serializeTrip(fresh);
  }

  /** Idempotently ensure inventory exists for every seat, then mark the trip SCHEDULED. */
  async completeDraftTrip(tripId: Types.ObjectId, seatCount: number): Promise<void> {
    await SeatInventoryModel.bulkWrite(
      Array.from({ length: seatCount }, (_, seatIndex) => ({
        updateOne: {
          filter: { tripId, seatIndex },
          // $setOnInsert: never reset the mask of a row that already exists (it may be sold).
          update: { $setOnInsert: { mask: 0, version: 0 } },
          upsert: true,
        },
      })),
      { ordered: false },
    );
    const flipped = await TripModel.findOneAndUpdate(
      { _id: tripId, status: "DRAFT" },
      { $set: { status: "SCHEDULED" }, $inc: { version: 1 } },
      { new: true },
    ).lean();
    // The trip just became searchable. Invalidate AFTER the write is committed (see search.cache.ts).
    if (flipped) await this.listener?.bumpForServiceDate(flipped.serviceDate);
  }

  /** Finish trips left in DRAFT by a crash. Safe to run on every startup and from several instances. */
  async recoverDraftTrips(olderThanMs = 60_000): Promise<number> {
    const stale = await TripModel.find({ status: "DRAFT", createdAt: { $lt: new Date(Date.now() - olderThanMs) } }).lean();
    for (const trip of stale) {
      await this.completeDraftTrip(trip._id, trip.seatCount);
      this.log.warn({ tripId: String(trip._id) }, "recovered trip left in DRAFT");
    }
    return stale.length;
  }

  async getTripForUser(user: AuthUser, id: string) {
    const trip = await TripModel.findById(toObjectId(id)).lean();
    if (!trip) throw notFound("Trip");
    assertOwner(user, trip.operatorId, "Trip");
    return trip;
  }

  /**
   * Edit departure time and/or prices of a SCHEDULED trip.
   * Phase 3 will additionally refuse edits that would affect existing bookings.
   */
  async updateTrip(user: AuthUser, id: string, patch: { departureAt?: Date | undefined; segmentPrices?: number[] | undefined }) {
    const trip = await this.getTripForUser(user, id);
    if (trip.status !== "SCHEDULED") throw conflict(ERROR_CODES.TRIP_NOT_EDITABLE, `A ${trip.status} trip cannot be edited`);

    const $set: Record<string, unknown> = {};
    if (patch.segmentPrices) {
      if (patch.segmentPrices.length !== trip.segmentCount) {
        throw badRequest(`segmentPrices must have exactly ${trip.segmentCount} entries`);
      }
      $set.segmentPrices = patch.segmentPrices;
    }
    if (patch.departureAt) {
      if (patch.departureAt.getTime() <= Date.now()) throw badRequest("departureAt must be in the future");
      const durationMs = trip.arrivalAt.getTime() - trip.departureAt.getTime();
      const arrivalAt = new Date(patch.departureAt.getTime() + durationMs);
      await assertBusFree(toObjectId(String(trip.busId)), patch.departureAt, arrivalAt, trip._id as Types.ObjectId);
      Object.assign($set, { departureAt: patch.departureAt, arrivalAt, serviceDate: serviceDateOf(patch.departureAt) });
    }

    // Compare-and-set on `version`: if another edit or a cancellation landed after we read
    // the trip, modifiedCount is 0 and we report a conflict instead of overwriting it.
    const updated = await TripModel.findOneAndUpdate(
      { _id: trip._id, version: trip.version, status: "SCHEDULED" },
      { $set, $inc: { version: 1 } },
      { new: true },
    ).lean();
    if (!updated) throw conflict(ERROR_CODES.CONFLICT, "The trip was modified concurrently; reload and retry");
    // A moved departure can change which dates the trip is searchable on: invalidate both.
    await this.listener?.bumpForServiceDate(trip.serviceDate);
    if (updated.serviceDate !== trip.serviceDate) await this.listener?.bumpForServiceDate(updated.serviceDate);
    return serializeTrip(updated);
  }

  /** Turn the waiting room (admission control) on or off for a trip. Takes effect for new holds immediately. */
  async setWaitingRoom(user: AuthUser, id: string, cfg: { enabled: boolean; maxActive: number }) {
    const trip = await this.getTripForUser(user, id);
    const updated = await TripModel.findByIdAndUpdate(trip._id, { $set: { waitingRoom: cfg }, $inc: { version: 1 } }, { new: true }).lean<TripLean>();
    if (!updated) throw notFound("Trip");
    return serializeTrip(updated);
  }

  /** Cancel a trip. Idempotent. Phase 3 extends this to cancel and refund its bookings. */
  async cancelTrip(user: AuthUser, id: string) {
    const trip = await this.getTripForUser(user, id);
    if (trip.status === "CANCELLED") return serializeTrip(trip);
    // The status change and the "trip.cancelled" outbox event commit together: a worker later cancels and
    // refunds every booking of the trip. Without the outbox row a crash here would cancel the trip but
    // leave its passengers holding tickets for a bus that is not running.
    const out: { trip: TripLean | null } = { trip: null }; // assigned inside the transaction callback
    const session = await mongoose.startSession();
    try {
      await session.withTransaction(async () => {
        out.trip = await TripModel.findOneAndUpdate(
          { _id: trip._id, status: { $in: ["DRAFT", "SCHEDULED"] } },
          { $set: { status: "CANCELLED" }, $inc: { version: 1 } },
          { new: true, session },
        ).lean<TripLean>();
        if (out.trip) {
          await OutboxModel.create([{ type: EVENTS.tripCancelled, aggregateId: String(trip._id), payload: { tripId: String(trip._id) } }], { session });
        }
      });
    } finally {
      await session.endSession();
    }
    const updated = out.trip;
    if (!updated) {
      const current = await TripModel.findById(trip._id).lean();
      if (current) return serializeTrip(current);
      throw notFound("Trip");
    }
    await this.listener?.bumpForServiceDate(updated.serviceDate);
    return serializeTrip(updated);
  }
}
