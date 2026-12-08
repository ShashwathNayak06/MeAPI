/**
 * Timezone boundary tests (requirement 8).
 *
 * The bug being guarded against: activity at 23:30 IST being filed under the
 * previous day because the code bucketed by UTC. In IST (+05:30) the UTC day
 * boundary falls at 18:30 local, so anything between 18:30 and 23:59 UTC is
 * already "tomorrow" locally. Every assertion below is pinned to that seam.
 */
import { describe, expect, test } from "bun:test";
import {
  addLocalDays,
  dbDateToLocalDate,
  diffLocalDays,
  eachLocalDate,
  isLocalDate,
  localDateToDbDate,
  localDayRangeUtc,
  localRangeToUtc,
  startOfLocalDayUtc,
  toLocalDate,
  todayLocalDate,
  zoneOffsetMs,
} from "../../src/lib/time.ts";

const IST = "Asia/Kolkata";

describe("zoneOffsetMs", () => {
  test("Asia/Kolkata is a constant +05:30", () => {
    const winter = zoneOffsetMs(new Date("2026-01-15T00:00:00Z"), IST);
    const summer = zoneOffsetMs(new Date("2026-07-15T00:00:00Z"), IST);
    expect(winter).toBe(5.5 * 3_600_000);
    // India has no DST; a non-constant offset here would mean the Intl lookup
    // is being applied incorrectly.
    expect(summer).toBe(winter);
  });

  test("UTC is zero", () => {
    expect(zoneOffsetMs(new Date("2026-06-01T12:00:00Z"), "UTC")).toBe(0);
  });
});

describe("toLocalDate at the IST/UTC day seam", () => {
  test("18:29:59Z is still the same local day", () => {
    expect(toLocalDate(new Date("2026-12-08T18:29:59Z"), IST)).toBe("2026-12-08");
  });

  test("18:30:00Z rolls over to the next local day", () => {
    expect(toLocalDate(new Date("2026-12-08T18:30:00Z"), IST)).toBe("2026-12-09");
  });

  test("the same instant is a different date in UTC than in IST", () => {
    const instant = new Date("2026-12-08T20:00:00Z");
    expect(toLocalDate(instant, "UTC")).toBe("2026-12-08");
    expect(toLocalDate(instant, IST)).toBe("2026-12-09");
  });

  test("midnight IST maps to the new local date, not the old one", () => {
    // 2026-12-08T18:30:00Z is exactly 2026-12-09T00:00:00+05:30.
    expect(toLocalDate(new Date("2026-12-08T18:30:00Z"), IST)).toBe("2026-12-09");
  });

  test("crosses a year boundary correctly", () => {
    // 31 Dec 19:00Z is already 1 Jan in IST.
    expect(toLocalDate(new Date("2026-12-31T19:00:00Z"), IST)).toBe("2027-01-01");
    expect(toLocalDate(new Date("2026-12-31T18:00:00Z"), IST)).toBe("2026-12-31");
  });
});

describe("startOfLocalDayUtc", () => {
  test("an IST day starts at 18:30Z the previous day", () => {
    expect(startOfLocalDayUtc("2026-12-09", IST).toISOString()).toBe(
      "2026-12-08T18:30:00.000Z",
    );
  });

  test("round-trips with toLocalDate", () => {
    for (const date of ["2026-01-01", "2026-06-15", "2026-12-31"]) {
      expect(toLocalDate(startOfLocalDayUtc(date, IST), IST)).toBe(date);
    }
  });

  test("rejects a calendar-invalid date", () => {
    expect(() => startOfLocalDayUtc("2026-02-30", IST)).toThrow();
  });
});

describe("startOfLocalDayUtc across a DST transition", () => {
  // Not needed for IST, but the two-pass offset solve exists for zones that do
  // shift. If this breaks, the generic implementation has regressed to a
  // single-pass guess.
  test("America/New_York spring-forward day still starts at local midnight", () => {
    const nyDst = "America/New_York";
    // 2026-03-08 is the US spring-forward date; local midnight is EST (-05:00).
    expect(startOfLocalDayUtc("2026-03-08", nyDst).toISOString()).toBe(
      "2026-03-08T05:00:00.000Z",
    );
    // The day after the switch starts at EDT (-04:00).
    expect(startOfLocalDayUtc("2026-03-09", nyDst).toISOString()).toBe(
      "2026-03-09T04:00:00.000Z",
    );
  });

  test("a DST-shortened day is 23 hours long, not 24", () => {
    const { startUtc, endUtc } = localDayRangeUtc("2026-03-08", "America/New_York");
    expect(endUtc.getTime() - startUtc.getTime()).toBe(23 * 3_600_000);
  });
});

describe("localDayRangeUtc", () => {
  test("is half-open so consecutive days neither overlap nor leave a gap", () => {
    const day1 = localDayRangeUtc("2026-12-08", IST);
    const day2 = localDayRangeUtc("2026-12-09", IST);
    expect(day1.endUtc.getTime()).toBe(day2.startUtc.getTime());
  });

  test("an IST day is exactly 24 hours", () => {
    const { startUtc, endUtc } = localDayRangeUtc("2026-12-08", IST);
    expect(endUtc.getTime() - startUtc.getTime()).toBe(86_400_000);
  });

  test("an instant at 18:30Z belongs to the next day's range, not this one", () => {
    const boundary = new Date("2026-12-08T18:30:00Z");
    const day8 = localDayRangeUtc("2026-12-08", IST);
    const day9 = localDayRangeUtc("2026-12-09", IST);
    expect(boundary.getTime() < day8.endUtc.getTime()).toBe(false);
    expect(boundary.getTime() >= day9.startUtc.getTime()).toBe(true);
    expect(boundary.getTime() < day9.endUtc.getTime()).toBe(true);
  });
});

describe("localRangeToUtc", () => {
  test("covers an inclusive span of local dates", () => {
    const { startUtc, endUtc } = localRangeToUtc("2026-12-01", "2026-12-07", IST);
    expect(startUtc.toISOString()).toBe("2026-11-30T18:30:00.000Z");
    // Inclusive of the 7th, so it ends at the start of the 8th.
    expect(endUtc.toISOString()).toBe("2026-12-07T18:30:00.000Z");
    expect(endUtc.getTime() - startUtc.getTime()).toBe(7 * 86_400_000);
  });
});

describe("local date arithmetic", () => {
  test("addLocalDays crosses months and years", () => {
    expect(addLocalDays("2026-01-31", 1)).toBe("2026-02-01");
    expect(addLocalDays("2026-12-31", 1)).toBe("2027-01-01");
    expect(addLocalDays("2026-01-01", -1)).toBe("2025-12-31");
  });

  test("handles a leap day", () => {
    expect(addLocalDays("2028-02-28", 1)).toBe("2028-02-29");
    expect(addLocalDays("2026-02-28", 1)).toBe("2026-03-01");
  });

  test("diffLocalDays is signed and inclusive-exclusive", () => {
    expect(diffLocalDays("2026-12-01", "2026-12-08")).toBe(7);
    expect(diffLocalDays("2026-12-08", "2026-12-01")).toBe(-7);
    expect(diffLocalDays("2026-12-08", "2026-12-08")).toBe(0);
  });

  test("eachLocalDate is inclusive at both ends", () => {
    expect(eachLocalDate("2026-12-06", "2026-12-08")).toEqual([
      "2026-12-06",
      "2026-12-07",
      "2026-12-08",
    ]);
  });

  test("eachLocalDate yields nothing for a reversed range", () => {
    expect(eachLocalDate("2026-12-08", "2026-12-06")).toEqual([]);
  });
});

describe("database date encoding", () => {
  test("a local date encodes to UTC midnight and back unchanged", () => {
    const encoded = localDateToDbDate("2026-12-08");
    expect(encoded.toISOString()).toBe("2026-12-08T00:00:00.000Z");
    expect(dbDateToLocalDate(encoded)).toBe("2026-12-08");
  });

  test("encoding never shifts the day, which is the classic date-column bug", () => {
    for (const date of ["2026-01-01", "2026-03-08", "2026-12-31"]) {
      expect(dbDateToLocalDate(localDateToDbDate(date))).toBe(date);
    }
  });
});

describe("isLocalDate", () => {
  test("accepts well-formed dates", () => {
    expect(isLocalDate("2026-12-08")).toBe(true);
  });

  test("rejects malformed and calendar-invalid values", () => {
    for (const bad of ["2026-13-01", "2026-02-30", "26-12-08", "2026-12-8", "", "today"]) {
      expect(isLocalDate(bad)).toBe(false);
    }
  });
});

describe("todayLocalDate", () => {
  test("uses the supplied clock rather than the host timezone", () => {
    // Host TZ is irrelevant: the result must depend only on the zone argument.
    const instant = new Date("2026-12-08T19:00:00Z");
    expect(todayLocalDate(IST, instant)).toBe("2026-12-09");
    expect(todayLocalDate("UTC", instant)).toBe("2026-12-08");
  });
});
