import { describe, expect, it } from "vitest";
import { addDays, serviceDateOf } from "../src/utils/dates";

describe("addDays", () => {
  it("moves across month, year and leap-day boundaries", () => {
    expect(addDays("2031-03-10", -4)).toBe("2031-03-06");
    expect(addDays("2031-03-01", -1)).toBe("2031-02-28");
    expect(addDays("2032-03-01", -1)).toBe("2032-02-29"); // 2032 is a leap year
    expect(addDays("2030-12-30", 3)).toBe("2031-01-02");
    expect(addDays("2031-01-01", 0)).toBe("2031-01-01");
  });
});

describe("serviceDateOf", () => {
  it("uses Indian Standard Time (UTC+05:30), not UTC", () => {
    expect(serviceDateOf(new Date("2031-03-10T18:29:59Z"))).toBe("2031-03-10"); // 23:59:59 IST
    expect(serviceDateOf(new Date("2031-03-10T18:30:00Z"))).toBe("2031-03-11"); // 00:00:00 IST
  });
});
