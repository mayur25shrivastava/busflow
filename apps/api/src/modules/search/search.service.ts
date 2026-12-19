import { ERROR_CODES, type SearchTripsQuery } from "@busflow/shared";
import { countFreeSeats, segMask, segmentPrice, seatState, type HeldMasks } from "@busflow/inventory";
import { BusModel, RouteModel, SeatInventoryModel, StopModel, TripModel, UserModel } from "../../db/models";
import { AppError, badRequest, notFound } from "../../errors";
import { addDays, serviceDateOf } from "../../utils/dates";
import { toObjectId } from "../../utils/http";
import type { Logger } from "@busflow/observability";
import type { HoldStore } from "../bookings/hold.store";
import { MAX_BOARDING_LAG_DAYS, type CacheStatus, type SearchCache } from "./search.cache";

const MAX_RESULTS = 100;

export interface StopRef {
  stopId: string;
  index: number;
  name: string | null;
  city: string | null;
}

export interface SearchResult {
  tripId: string;
  routeId: string;
  routeName: string;
  operator: { id: string; companyName: string | null };
  bus: { id: string; regNo: string | null; name: string | null };
  from: StopRef;
  to: StopRef;
  /** When the bus is at the boarding stop. */
  boardingAt: string;
  /** When the bus is at the destination stop. */
  arrivalAt: string;
  durationMinutes: number;
  /** Fare for this segment range in paise (sum of the per-segment prices). */
  price: number;
  seatsAvailable: number;
  totalSeats: number;
}

interface RouteStopLean {
  stopId: unknown;
  index: number;
  minutesFromStart: number;
}

const stopAt = (stops: RouteStopLean[], stopId: string) => stops.find((s) => String(s.stopId) === stopId);

export class SearchService {
  /** `holds` is optional so scripts/tests can build a SearchService without Redis holds. */
  constructor(
    private readonly cache: SearchCache,
    private readonly holds?: HoldStore,
    private readonly log?: Logger,
  ) {}

  /**
   * Seats temporarily held in Redis for a trip. Advisory data: if Redis is unavailable we show
   * committed availability only (a held seat then looks free and the hold attempt says no).
   */
  private async heldFor(tripId: string, seatIndexes: number[]): Promise<HeldMasks | undefined> {
    if (!this.holds) return undefined;
    try {
      return await this.holds.heldMasks(tripId, seatIndexes);
    } catch (err) {
      this.log?.warn({ err: (err as Error).message }, "held-seat overlay unavailable");
      return undefined;
    }
  }

  /**
   * Trips a passenger can board at `from` on `date` and ride to `to`.
   *
   * A trip qualifies when ALL of these hold:
   *  1. its route visits both stops with `from` BEFORE `to` (direction matters),
   *  2. it is SCHEDULED (DRAFT trips are still being created; CANCELLED ones are gone),
   *  3. the bus is at `from` on `date` (in the application timezone) and has not left yet,
   *  4. at least one seat is free for every segment between the two stops
   *     (unless `includeSoldOut` is set, which the waitlist in Phase 4 uses).
   */
  async searchTrips(q: SearchTripsQuery): Promise<{ results: SearchResult[]; cache: CacheStatus }> {
    const { value, status } = await this.cache.getOrCompute(
      { from: q.from, to: q.to, date: q.date, includeSoldOut: q.includeSoldOut },
      () => this.computeSearch(q),
    );
    return { results: value, cache: status };
  }

  private async computeSearch(q: SearchTripsQuery): Promise<SearchResult[]> {
    const fromOid = toObjectId(q.from, "from");
    const toOid = toObjectId(q.to, "to");

    // 1. Routes through both stops, in the right order. Two equality clauses over the multikey
    //    index on stops.stopId find candidates; the ORDER check needs the positions, so it is done
    //    here. (`{$all: [a, b]}` means the same, but some MongoDB-compatible servers return no
    //    rows for $all on a path inside an array of sub-documents; two equalities are portable.)
    const routes = await RouteModel.find({ $and: [{ "stops.stopId": fromOid }, { "stops.stopId": toOid }] }).lean();
    const usable = new Map<string, { fromIdx: number; toIdx: number; route: (typeof routes)[number] }>();
    for (const route of routes) {
      const f = stopAt(route.stops, q.from);
      const t = stopAt(route.stops, q.to);
      if (f && t && f.index < t.index) usable.set(String(route._id), { fromIdx: f.index, toIdx: t.index, route });
    }
    if (usable.size === 0) return [];

    // 2. Candidate trips. `date` is the BOARDING date, but trips are indexed by the date the
    //    bus leaves its first stop, which can be several days earlier on a long route, so look
    //    back MAX_BOARDING_LAG_DAYS and then filter exactly on the boarding time below.
    const trips = await TripModel.find({
      routeId: { $in: [...usable.keys()].map((id) => toObjectId(id)) },
      status: "SCHEDULED",
      serviceDate: { $gte: addDays(q.date, -MAX_BOARDING_LAG_DAYS), $lte: q.date },
    }).lean();

    const now = Date.now();
    const boardable = trips
      .map((trip) => {
        const r = usable.get(String(trip.routeId))!;
        const fromStop = r.route.stops[r.fromIdx]!;
        const toStop = r.route.stops[r.toIdx]!;
        const boardingAt = new Date(trip.departureAt.getTime() + fromStop.minutesFromStart * 60_000);
        const arrivalAt = new Date(trip.departureAt.getTime() + toStop.minutesFromStart * 60_000);
        return { trip, ...r, boardingAt, arrivalAt };
      })
      .filter((c) => serviceDateOf(c.boardingAt) === q.date && c.boardingAt.getTime() > now)
      .sort((a, b) => a.boardingAt.getTime() - b.boardingAt.getTime())
      .slice(0, MAX_RESULTS);
    if (boardable.length === 0) return [];

    // 3. Seat availability for the requested segment range, one query for all trips.
    const inventory = await SeatInventoryModel.find({ tripId: { $in: boardable.map((c) => c.trip._id) } }).lean();
    const byTrip = new Map<string, { seatIndex: number; mask: number }[]>();
    for (const row of inventory) {
      const list = byTrip.get(String(row.tripId)) ?? [];
      list.push({ seatIndex: row.seatIndex, mask: row.mask });
      byTrip.set(String(row.tripId), list);
    }

    // 4. Display data (operator, bus, stop names), each fetched once for all results.
    const [operators, buses, stops] = await Promise.all([
      UserModel.find({ _id: { $in: [...new Set(boardable.map((c) => String(c.trip.operatorId)))] } }, "companyName").lean(),
      BusModel.find({ _id: { $in: [...new Set(boardable.map((c) => String(c.trip.busId)))] } }, "regNo name").lean(),
      StopModel.find({ _id: { $in: [fromOid, toOid] } }, "name city").lean(),
    ]);
    const operatorById = new Map(operators.map((o) => [String(o._id), o]));
    const busById = new Map(buses.map((b) => [String(b._id), b]));
    const stopById = new Map(stops.map((s) => [String(s._id), s]));
    const ref = (stopId: string, index: number): StopRef => ({
      stopId,
      index,
      name: stopById.get(stopId)?.name ?? null,
      city: stopById.get(stopId)?.city ?? null,
    });

    // Held-seat overlays for all trips at once. They used to be fetched one trip at a time (one Redis
    // round trip each: about 24 ms of a 55 ms search at 100 trips); fired together they share one wait.
    const heldByTrip = await Promise.all(
      boardable.map((c) => this.heldFor(String(c.trip._id), (byTrip.get(String(c.trip._id)) ?? []).map((s) => s.seatIndex))),
    );

    const results: SearchResult[] = [];
    for (const [i, c] of boardable.entries()) {
      const seg = segMask(c.fromIdx, c.toIdx, c.trip.segmentCount);
      const seats = byTrip.get(String(c.trip._id)) ?? [];
      const held = heldByTrip[i];
      const seatsAvailable = countFreeSeats(seats, seg, held);
      if (seatsAvailable === 0 && !q.includeSoldOut) continue;
      const bus = busById.get(String(c.trip.busId));
      results.push({
        tripId: String(c.trip._id),
        routeId: String(c.trip.routeId),
        routeName: c.route.name,
        operator: { id: String(c.trip.operatorId), companyName: operatorById.get(String(c.trip.operatorId))?.companyName ?? null },
        bus: { id: String(c.trip.busId), regNo: bus?.regNo ?? null, name: bus?.name ?? null },
        from: ref(q.from, c.fromIdx),
        to: ref(q.to, c.toIdx),
        boardingAt: c.boardingAt.toISOString(),
        arrivalAt: c.arrivalAt.toISOString(),
        durationMinutes: Math.round((c.arrivalAt.getTime() - c.boardingAt.getTime()) / 60_000),
        price: segmentPrice(c.trip.segmentPrices, c.fromIdx, c.toIdx),
        seatsAvailable,
        totalSeats: c.trip.seatCount,
      });
    }
    return results;
  }

  /**
   * The seat map of one trip for one segment range. Never cached: it is a single trip's data
   * and the passenger is about to choose a seat, so it should be as fresh as the database.
   * A seat is "booked" if it is sold for ANY segment in the range, so the same physical seat
   * can be booked for A->C and free for C->E on the same trip.
   */
  async seatMap(tripId: string, q: { from: string; to: string }) {
    const trip = await TripModel.findById(toObjectId(tripId, "trip id")).lean();
    // Drafts and cancelled trips look exactly like trips that do not exist.
    if (!trip || trip.status !== "SCHEDULED") throw notFound("Trip");

    const [route, bus] = await Promise.all([RouteModel.findById(trip.routeId).lean(), BusModel.findById(trip.busId).lean()]);
    if (!route || !bus) throw notFound("Trip");

    const f = stopAt(route.stops, q.from);
    const t = stopAt(route.stops, q.to);
    if (!f || !t) throw badRequest("Both stops must be on this trip's route");
    if (f.index >= t.index) throw badRequest("The destination must come after the boarding stop on this trip's route");

    const boardingAt = new Date(trip.departureAt.getTime() + f.minutesFromStart * 60_000);
    if (boardingAt.getTime() <= Date.now()) {
      throw new AppError(409, ERROR_CODES.TRIP_DEPARTED, "This bus has already left the boarding stop");
    }
    const arrivalAt = new Date(trip.departureAt.getTime() + t.minutesFromStart * 60_000);

    const seg = segMask(f.index, t.index, trip.segmentCount);
    const inventory = await SeatInventoryModel.find({ tripId: trip._id }).lean();
    const maskBySeat = new Map(inventory.map((i) => [i.seatIndex, i.mask]));
    const held = await this.heldFor(String(trip._id), inventory.map((i) => i.seatIndex));

    const seats = bus.seats
      .slice()
      .sort((a, b) => a.seatIndex - b.seatIndex)
      .map((s) => ({
        seatIndex: s.seatIndex,
        label: s.label,
        row: s.row,
        col: s.col,
        state: seatState(maskBySeat.get(s.seatIndex) ?? 0, held?.get(s.seatIndex) ?? 0, seg),
      }));

    return {
      tripId: String(trip._id),
      from: { stopId: q.from, index: f.index },
      to: { stopId: q.to, index: t.index },
      boardingAt: boardingAt.toISOString(),
      arrivalAt: arrivalAt.toISOString(),
      price: segmentPrice(trip.segmentPrices, f.index, t.index),
      layout: { rows: bus.rows, cols: bus.cols },
      /** True when new holds on this trip require admission from the waiting room. */
      waitingRoom: trip.waitingRoom?.enabled === true,
      seats,
      summary: {
        total: seats.length,
        free: seats.filter((s) => s.state === "free").length,
        held: seats.filter((s) => s.state === "held").length,
        booked: seats.filter((s) => s.state === "booked").length,
      },
    };
  }
}
