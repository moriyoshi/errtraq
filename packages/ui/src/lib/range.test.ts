import { describe, expect, it } from "vitest";
import { dayName, gridKeyTarget } from "./calendar";
import {
  inRange,
  monthAt,
  monthIndex,
  normalizeRange,
  pickDay,
  previewRange,
  rangeDayName,
  rangeRole,
  rangeSummary,
  viewFollowing,
  visibleMonths,
} from "./range";

const d = (year: number, month: number, day: number) => ({ year, month, day });

describe("normalizeRange", () => {
  it("keeps picks that are in order and swaps those that are not", () => {
    expect(normalizeRange(d(2026, 12, 1), d(2026, 12, 6))).toEqual({
      start: d(2026, 12, 1),
      end: d(2026, 12, 6),
    });
    expect(normalizeRange(d(2026, 12, 6), d(2026, 11, 28))).toEqual({
      start: d(2026, 11, 28),
      end: d(2026, 12, 6),
    });
  });
  it("allows a one-day range", () => {
    expect(normalizeRange(d(2026, 12, 6), d(2026, 12, 6))).toEqual({
      start: d(2026, 12, 6),
      end: d(2026, 12, 6),
    });
  });
});

describe("pickDay", () => {
  it("starts, then ends, then starts over", () => {
    const first = pickDay({}, d(2026, 11, 29));
    expect(first).toEqual({ start: d(2026, 11, 29) });
    const second = pickDay(first, d(2026, 12, 3));
    expect(second).toEqual({ start: d(2026, 11, 29), end: d(2026, 12, 3) });
    expect(pickDay(second, d(2026, 12, 9))).toEqual({ start: d(2026, 12, 9) });
  });
  it("makes a second pick before the first the new start", () => {
    expect(pickDay({ start: d(2026, 12, 5) }, d(2026, 12, 2))).toEqual({
      start: d(2026, 12, 2),
    });
  });
  it("makes the same day twice a one-day range", () => {
    expect(pickDay({ start: d(2026, 12, 5) }, d(2026, 12, 5))).toEqual({
      start: d(2026, 12, 5),
      end: d(2026, 12, 5),
    });
  });
});

describe("previewRange", () => {
  it("follows the pointer while the end is open, and never runs backwards", () => {
    const open = { start: d(2026, 12, 5) };
    expect(previewRange(open, d(2026, 12, 8))).toEqual({
      start: d(2026, 12, 5),
      end: d(2026, 12, 8),
    });
    expect(previewRange(open, d(2026, 12, 2))).toBeUndefined();
    expect(previewRange(open, undefined)).toBeUndefined();
    expect(previewRange({}, d(2026, 12, 2))).toBeUndefined();
  });
  it("shows the chosen range as it is once complete", () => {
    const full = { start: d(2026, 12, 1), end: d(2026, 12, 3) };
    expect(previewRange(full, d(2026, 12, 20))).toEqual(full);
  });
});

describe("inRange and rangeRole", () => {
  const span = { start: d(2026, 11, 30), end: d(2026, 12, 2) };
  it("is inclusive at both ends and across a month boundary", () => {
    expect(inRange(d(2026, 11, 29), span)).toBe(false);
    expect(inRange(d(2026, 11, 30), span)).toBe(true);
    expect(inRange(d(2026, 12, 1), span)).toBe(true);
    expect(inRange(d(2026, 12, 2), span)).toBe(true);
    expect(inRange(d(2026, 12, 3), span)).toBe(false);
    expect(inRange(d(2026, 12, 1), { start: d(2026, 12, 1) })).toBe(false);
    expect(inRange(d(2026, 12, 1), undefined)).toBe(false);
  });
  it("names the part a day plays", () => {
    expect(rangeRole(d(2026, 11, 30), span)).toBe("start");
    expect(rangeRole(d(2026, 12, 1), span)).toBe("within");
    expect(rangeRole(d(2026, 12, 2), span)).toBe("end");
    expect(rangeRole(d(2026, 12, 4), span)).toBeUndefined();
    expect(rangeRole(d(2026, 12, 4), { start: d(2026, 12, 4) })).toBe("only");
    expect(
      rangeRole(d(2026, 12, 4), { start: d(2026, 12, 4), end: d(2026, 12, 4) }),
    ).toBe("only");
  });
  it("words it for assistive technology", () => {
    expect(rangeDayName(d(2026, 11, 30), span)).toBe(
      "Monday, 30 November 2026, start of the range",
    );
    expect(rangeDayName(d(2026, 12, 1), span)).toBe(
      "Tuesday, 1 December 2026, within the range",
    );
    expect(rangeDayName(d(2026, 12, 2), span)).toBe(
      "Wednesday, 2 December 2026, end of the range",
    );
    expect(rangeDayName(d(2026, 12, 9), span)).toBe(dayName(d(2026, 12, 9)));
    expect(
      rangeDayName(d(2026, 12, 4), {
        start: d(2026, 12, 4),
        end: d(2026, 12, 4),
      }),
    ).toBe("Friday, 4 December 2026, start and end of the range");
  });
});

describe("the two-month layout", () => {
  it("shows the month and the next, across a year end", () => {
    expect(visibleMonths({ year: 2026, month: 12 }, 2)).toEqual([
      { year: 2026, month: 12 },
      { year: 2027, month: 1 },
    ]);
    expect(visibleMonths({ year: 2026, month: 12 }, 1)).toEqual([
      { year: 2026, month: 12 },
    ]);
  });
  it("leaves the view alone while the cursor is on show", () => {
    const view = { year: 2026, month: 11 };
    expect(viewFollowing(view, d(2026, 11, 3), 2)).toBe(view);
    expect(viewFollowing(view, d(2026, 12, 31), 2)).toBe(view);
  });
  it("scrolls by one month at a time at the edges, and by the cursor when it jumps", () => {
    const view = { year: 2026, month: 11 };
    expect(viewFollowing(view, d(2027, 1, 1), 2)).toEqual({
      year: 2026,
      month: 12,
    });
    expect(viewFollowing(view, d(2026, 10, 31), 2)).toEqual({
      year: 2026,
      month: 10,
    });
    expect(viewFollowing(view, d(2030, 3, 1), 2)).toEqual({
      year: 2030,
      month: 2,
    });
    expect(viewFollowing(view, d(2026, 12, 1), 1)).toEqual({
      year: 2026,
      month: 12,
    });
  });
});

describe("rangeSummary", () => {
  const t0 = { hour: 0, minute: 0 };
  const t1 = { hour: 23, minute: 59 };
  it("reads in ISO", () => {
    expect(
      rangeSummary({ start: d(2026, 12, 1), end: d(2026, 12, 6) }, t0, t1),
    ).toBe("2026-12-01 00:00 → 2026-12-06 23:59");
  });
  it("says what is left to pick", () => {
    expect(rangeSummary({}, t0, t1)).toBe("Pick the first day");
    expect(rangeSummary({ start: d(2026, 12, 1) }, t0, t1)).toBe(
      "2026-12-01 00:00 → pick the last day",
    );
  });
});

describe("gridKeyTarget", () => {
  it("moves as the date picker pattern says", () => {
    expect(gridKeyTarget("ArrowRight", false, d(2026, 12, 31), 1)).toEqual(
      d(2027, 1, 1),
    );
    expect(gridKeyTarget("ArrowUp", false, d(2026, 12, 3), 1)).toEqual(
      d(2026, 11, 26),
    );
    expect(gridKeyTarget("Home", false, d(2026, 12, 6), 1)).toEqual(
      d(2026, 11, 30),
    );
    expect(gridKeyTarget("End", false, d(2026, 12, 6), 1)).toEqual(
      d(2026, 12, 6),
    );
    expect(gridKeyTarget("PageDown", false, d(2026, 1, 31), 1)).toEqual(
      d(2026, 2, 28),
    );
    expect(gridKeyTarget("PageUp", true, d(2026, 12, 6), 1)).toEqual(
      d(2025, 12, 6),
    );
    expect(gridKeyTarget("a", false, d(2026, 12, 6), 1)).toBeUndefined();
  });
});

describe("monthIndex and monthAt", () => {
  it("count months across years and back", () => {
    expect(
      monthIndex({ year: 2027, month: 1 }) -
        monthIndex({ year: 2026, month: 12 }),
    ).toBe(1);
    for (const m of [
      { year: 2026, month: 12 },
      { year: 2027, month: 1 },
      { year: 1999, month: 7 },
    ])
      expect(monthAt(monthIndex(m))).toEqual(m);
  });
});
