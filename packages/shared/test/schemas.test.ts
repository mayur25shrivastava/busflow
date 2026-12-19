import { describe, expect, it } from "vitest";
import { createBusSchema, createRouteSchema, createTripSchema, MAX_SEGMENTS, MAX_STOPS_PER_ROUTE, searchTripsQuerySchema } from "../src";

const id = (n: number) => n.toString(16).padStart(24, "0");
const stop = (n: number, distanceKm: number, minutesFromStart: number) => ({ stopId: id(n), distanceKm, minutesFromStart });

describe("segment cap", () => {
  it("allows 30 segments (31 stops) and no more", () => {
    expect(MAX_SEGMENTS).toBe(30);
    expect(MAX_STOPS_PER_ROUTE).toBe(31);
    const stops = (count: number) => Array.from({ length: count }, (_, i) => stop(i + 1, i * 5, i * 5));
    expect(createRouteSchema.safeParse({ name: "ok", stops: stops(31) }).success).toBe(true);
    expect(createRouteSchema.safeParse({ name: "too long", stops: stops(32) }).success).toBe(false);
  });
});

describe("createRouteSchema", () => {
  it("accepts a valid route", () => {
    expect(createRouteSchema.safeParse({ name: "r", stops: [stop(1, 0, 0), stop(2, 50, 70)] }).success).toBe(true);
  });
  it("reports the index of the offending stop", () => {
    const r = createRouteSchema.safeParse({ name: "r", stops: [stop(1, 0, 0), stop(2, 50, 70), stop(3, 40, 90)] });
    expect(r.success).toBe(false);
    if (!r.success) expect(r.error.issues.some((i) => i.path.join(".") === "stops.2.distanceKm")).toBe(true);
  });
  it("treats stop ids case-insensitively when finding duplicates", () => {
    const upper = { ...stop(255, 20, 20), stopId: id(255).toUpperCase() };
    const r = createRouteSchema.safeParse({ name: "r", stops: [stop(255, 0, 0), upper] });
    expect(r.success).toBe(false);
  });
});

describe("createBusSchema", () => {
  it("uppercases and trims the registration number", () => {
    const r = createBusSchema.parse({ regNo: "  mp09ab1234 ", rows: 2, cols: 2 });
    expect(r.regNo).toBe("MP09AB1234");
  });
  it("caps total seats at 60", () => {
    expect(createBusSchema.safeParse({ regNo: "MP09AB1234", rows: 15, cols: 4 }).success).toBe(true);
    expect(createBusSchema.safeParse({ regNo: "MP09AB1234", rows: 16, cols: 4 }).success).toBe(false);
  });
});

describe("createTripSchema", () => {
  it("coerces ISO dates and demands integer minor-unit prices", () => {
    const ok = createTripSchema.parse({ routeId: id(1), busId: id(2), departureAt: "2030-01-01T00:00:00Z", segmentPrices: [100, 250] });
    expect(ok.departureAt).toBeInstanceOf(Date);
    expect(createTripSchema.safeParse({ routeId: id(1), busId: id(2), departureAt: "2030-01-01", segmentPrices: [99.5] }).success).toBe(false);
  });
});

describe("searchTripsQuerySchema", () => {
  const base = { from: id(1), to: id(2), date: "2031-03-10" };
  it("accepts a valid query and turns includeSoldOut into a boolean (default false)", () => {
    expect(searchTripsQuerySchema.parse(base).includeSoldOut).toBe(false);
    expect(searchTripsQuerySchema.parse({ ...base, includeSoldOut: "true" }).includeSoldOut).toBe(true);
    expect(searchTripsQuerySchema.safeParse({ ...base, includeSoldOut: "yes" }).success).toBe(false);
  });
  it("rejects dates that are malformed or not real (no silent rollover)", () => {
    for (const date of ["2031-02-30", "2031-13-01", "2031-1-1", "10-03-2031", "tomorrow", ""]) {
      expect(searchTripsQuerySchema.safeParse({ ...base, date }).success, date).toBe(false);
    }
    expect(searchTripsQuerySchema.safeParse({ ...base, date: "2032-02-29" }).success).toBe(true); // leap day
  });
  it("rejects identical from/to, case-insensitively", () => {
    expect(searchTripsQuerySchema.safeParse({ ...base, to: base.from }).success).toBe(false);
    expect(searchTripsQuerySchema.safeParse({ ...base, to: id(255).toUpperCase(), from: id(255) }).success).toBe(false);
  });
});
