import { describe, expect, it } from "vitest";
import { clock, duration, istDate, rupees } from "./format";

describe("format", () => {
  it("renders paise as rupees", () => {
    expect(rupees(40000)).toBe("₹400");
    expect(rupees(40050)).toBe("₹400.50");
  });
  it("clock never goes negative and rounds up so 0:00 means expired", () => {
    expect(clock(61_000)).toBe("1:01");
    expect(clock(400)).toBe("0:01");
    expect(clock(-5)).toBe("0:00");
  });
  it("formats durations", () => expect(duration(125)).toBe("2h 05m"));
  it("uses the IST calendar date: 20:00 UTC is already tomorrow in India", () => {
    const t = Date.UTC(2026, 0, 1, 20, 0);
    expect(istDate(0, t)).toBe("2026-01-02");
    expect(istDate(1, t)).toBe("2026-01-03");
  });
});
