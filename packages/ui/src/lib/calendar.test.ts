import { describe, expect, it } from "vitest";
import {
  addDays,
  addMonths,
  addYears,
  type CalendarDate,
  compareDates,
  daysInMonth,
  displayValue,
  endOfWeek,
  formatDate,
  formatTime,
  isLeapYear,
  isValidDate,
  joinValue,
  MAX_YEAR,
  MIN_YEAR,
  monthGrid,
  parseDate,
  parseTime,
  parseTyped,
  parseTypedTime,
  sameDate,
  splitValue,
  startOfWeek,
  type TimeOfDay,
  type Weekday,
  weekdayOf,
  weekdayOrder,
} from "./calendar";

const d = (year: number, month: number, day: number): CalendarDate => ({
  year,
  month,
  day,
});

describe("calendar facts", () => {
  it("knows leap years", () => {
    expect([2024, 2000, 2400].every(isLeapYear)).toBe(true);
    expect([2023, 1900, 2100].some(isLeapYear)).toBe(false);
  });

  it("knows month lengths", () => {
    expect(daysInMonth(2024, 2)).toBe(29);
    expect(daysInMonth(2023, 2)).toBe(28);
    expect(daysInMonth(2026, 4)).toBe(30);
    expect(daysInMonth(2026, 12)).toBe(31);
  });

  it("validates dates", () => {
    expect(isValidDate(d(2024, 2, 29))).toBe(true);
    expect(isValidDate(d(2023, 2, 29))).toBe(false);
    expect(isValidDate(d(2026, 13, 1))).toBe(false);
    expect(isValidDate(d(2026, 0, 1))).toBe(false);
    expect(isValidDate(d(2026, 4, 31))).toBe(false);
    expect(isValidDate(d(999, 1, 1))).toBe(false);
    expect(isValidDate(d(10000, 1, 1))).toBe(false);
    expect(isValidDate(d(2026, 1.5, 1))).toBe(false);
  });

  it("finds weekdays (0 is Sunday)", () => {
    expect(weekdayOf(d(1970, 1, 1))).toBe(4);
    expect(weekdayOf(d(2026, 12, 6))).toBe(0);
    expect(weekdayOf(d(2024, 2, 29))).toBe(4);
    expect(weekdayOf(d(1999, 12, 31))).toBe(5);
    expect(weekdayOf(d(1600 + 400, 1, 1))).toBe(6);
  });

  it("compares dates", () => {
    expect(compareDates(d(2026, 1, 1), d(2025, 12, 31))).toBe(1);
    expect(compareDates(d(2026, 1, 1), d(2026, 1, 1))).toBe(0);
    expect(sameDate(d(2026, 1, 1), d(2026, 1, 1))).toBe(true);
    expect(sameDate(d(2026, 1, 1), undefined)).toBe(false);
  });
});

describe("monthGrid", () => {
  it("is six weeks of seven, starting on the first weekday", () => {
    for (const first of [0, 1, 6] as Weekday[]) {
      const grid = monthGrid(2026, 12, first);
      expect(grid).toHaveLength(6);
      for (const week of grid) expect(week).toHaveLength(7);
      expect(weekdayOf(grid[0]?.[0] as CalendarDate)).toBe(first);
    }
  });

  it("starts the week on Monday: December 2026", () => {
    const grid = monthGrid(2026, 12, 1);
    // 1 December 2026 is a Tuesday: one day of November leads.
    expect(formatDate(grid[0]?.[0] as CalendarDate)).toBe("2026-11-30");
    expect(grid[0]?.[0]?.outside).toBe(true);
    expect(formatDate(grid[0]?.[1] as CalendarDate)).toBe("2026-12-01");
    expect(grid[0]?.[1]?.outside).toBe(false);
    expect(formatDate(grid[5]?.[6] as CalendarDate)).toBe("2027-01-10");
    expect(grid.flat().filter((day) => !day.outside)).toHaveLength(31);
  });

  it("starts the week on Sunday and on Saturday", () => {
    const sunday = monthGrid(2026, 12, 0);
    expect(formatDate(sunday[0]?.[0] as CalendarDate)).toBe("2026-11-29");
    const saturday = monthGrid(2026, 12, 6);
    expect(formatDate(saturday[0]?.[0] as CalendarDate)).toBe("2026-11-28");
  });

  it("has no leading days when the month starts on the first weekday", () => {
    // 1 February 2027 is a Monday.
    const grid = monthGrid(2027, 2, 1);
    expect(formatDate(grid[0]?.[0] as CalendarDate)).toBe("2027-02-01");
    expect(grid[0]?.[0]?.outside).toBe(false);
    expect(grid.flat().filter((day) => !day.outside)).toHaveLength(28);
  });

  it("holds February 29 in a leap year only", () => {
    const leap = monthGrid(2024, 2, 1).flat();
    expect(leap.filter((day) => !day.outside)).toHaveLength(29);
    expect(leap.some((day) => !day.outside && day.day === 29)).toBe(true);
    const plain = monthGrid(2023, 2, 1).flat();
    expect(plain.filter((day) => !day.outside)).toHaveLength(28);
  });

  it("is contiguous across the year boundary", () => {
    const flat = monthGrid(2026, 1, 1).flat();
    expect(flat[0]?.year).toBe(2025);
    for (let i = 1; i < flat.length; i++)
      expect(
        compareDates(flat[i] as CalendarDate, flat[i - 1] as CalendarDate),
      ).toBe(1);
  });

  it("orders weekday headers from the first weekday", () => {
    expect(weekdayOrder(1)).toEqual([1, 2, 3, 4, 5, 6, 0]);
    expect(weekdayOrder(0)).toEqual([0, 1, 2, 3, 4, 5, 6]);
    expect(weekdayOrder(6)).toEqual([6, 0, 1, 2, 3, 4, 5]);
  });
});

describe("date moves", () => {
  it("moves by days across month, year and leap days", () => {
    expect(addDays(d(2026, 12, 31), 1)).toEqual(d(2027, 1, 1));
    expect(addDays(d(2026, 1, 1), -1)).toEqual(d(2025, 12, 31));
    expect(addDays(d(2024, 2, 28), 1)).toEqual(d(2024, 2, 29));
    expect(addDays(d(2023, 2, 28), 1)).toEqual(d(2023, 3, 1));
    expect(addDays(d(2026, 12, 6), 7)).toEqual(d(2026, 12, 13));
    expect(addDays(d(2026, 12, 6), -7)).toEqual(d(2026, 11, 29));
    expect(addDays(d(2026, 12, 6), 0)).toEqual(d(2026, 12, 6));
  });

  it("moves by months and clamps the day", () => {
    expect(addMonths(d(2026, 1, 31), 1)).toEqual(d(2026, 2, 28));
    expect(addMonths(d(2024, 1, 31), 1)).toEqual(d(2024, 2, 29));
    expect(addMonths(d(2026, 3, 31), -1)).toEqual(d(2026, 2, 28));
    expect(addMonths(d(2026, 12, 15), 1)).toEqual(d(2027, 1, 15));
    expect(addMonths(d(2026, 1, 15), -1)).toEqual(d(2025, 12, 15));
    expect(addMonths(d(2026, 5, 31), 13)).toEqual(d(2027, 6, 30));
  });

  it("moves by years and clamps February 29", () => {
    expect(addYears(d(2024, 2, 29), 1)).toEqual(d(2025, 2, 28));
    expect(addYears(d(2024, 2, 29), 4)).toEqual(d(2028, 2, 29));
    expect(addYears(d(2026, 6, 15), -1)).toEqual(d(2025, 6, 15));
  });

  it("stays inside the supported years", () => {
    expect(addDays(d(MIN_YEAR, 1, 1), -1)).toEqual(d(MIN_YEAR, 1, 1));
    expect(addDays(d(MAX_YEAR, 12, 31), 1)).toEqual(d(MAX_YEAR, 12, 31));
    expect(addYears(d(MAX_YEAR, 6, 1), 1).year).toBe(MAX_YEAR);
    expect(addMonths(d(MIN_YEAR, 1, 1), -1).year).toBe(MIN_YEAR);
    expect(isValidDate(addMonths(d(MAX_YEAR, 12, 31), 1))).toBe(true);
    expect(isValidDate(addYears(d(MIN_YEAR, 1, 1), -5))).toBe(true);
  });

  it("finds the start and end of the week", () => {
    // Sunday 6 December 2026.
    expect(startOfWeek(d(2026, 12, 6), 1)).toEqual(d(2026, 11, 30));
    expect(endOfWeek(d(2026, 12, 6), 1)).toEqual(d(2026, 12, 6));
    expect(startOfWeek(d(2026, 12, 6), 0)).toEqual(d(2026, 12, 6));
    expect(endOfWeek(d(2026, 12, 6), 0)).toEqual(d(2026, 12, 12));
    // Wednesday 9 December.
    expect(startOfWeek(d(2026, 12, 9), 1)).toEqual(d(2026, 12, 7));
    expect(endOfWeek(d(2026, 12, 9), 1)).toEqual(d(2026, 12, 13));
    expect(startOfWeek(d(2026, 12, 9), 6)).toEqual(d(2026, 12, 5));
  });
});

describe("dates and times as text", () => {
  it("formats and parses a date, both ways", () => {
    expect(formatDate(d(2026, 1, 5))).toBe("2026-01-05");
    expect(parseDate("2026-01-05")).toEqual(d(2026, 1, 5));
    expect(parseDate(formatDate(d(2024, 2, 29)))).toEqual(d(2024, 2, 29));
  });

  it("rejects bad dates", () => {
    for (const bad of [
      "",
      "2026-1-5",
      "2026/01/05",
      "26-01-05",
      "2023-02-29",
      "2026-13-01",
      "2026-00-10",
      "2026-04-31",
      "0999-01-01",
      "2026-01-05T10:00",
    ])
      expect(parseDate(bad), bad).toBeUndefined();
  });

  it("formats and parses a time, both ways", () => {
    expect(formatTime({ hour: 9, minute: 5 })).toBe("09:05");
    expect(parseTime("09:05")).toEqual({ hour: 9, minute: 5 });
    expect(parseTime("9:05")).toEqual({ hour: 9, minute: 5 });
    expect(parseTime("23:59")).toEqual({ hour: 23, minute: 59 });
    expect(parseTime("00:00")).toEqual({ hour: 0, minute: 0 });
  });

  it("rejects bad times", () => {
    for (const bad of [
      "",
      "24:00",
      "12:60",
      "12:5",
      "1205",
      "12:00:00",
      "-1:00",
      "ab:cd",
    ])
      expect(parseTime(bad), bad).toBeUndefined();
  });

  it("parses the forms people type into a time box", () => {
    const table: [string, TimeOfDay | undefined][] = [
      ["15:30", { hour: 15, minute: 30 }],
      ["9:05", { hour: 9, minute: 5 }],
      ["1530", { hour: 15, minute: 30 }],
      ["930", { hour: 9, minute: 30 }],
      ["0930", { hour: 9, minute: 30 }],
      ["0", { hour: 0, minute: 0 }],
      ["9", { hour: 9, minute: 0 }],
      ["15", { hour: 15, minute: 0 }],
      [" 15 ", { hour: 15, minute: 0 }],
      ["3pm", { hour: 15, minute: 0 }],
      ["3 PM", { hour: 15, minute: 0 }],
      ["3:30pm", { hour: 15, minute: 30 }],
      ["3:30 p.m.", { hour: 15, minute: 30 }],
      ["930pm", { hour: 21, minute: 30 }],
      ["12am", { hour: 0, minute: 0 }],
      ["12:15 am", { hour: 0, minute: 15 }],
      ["12pm", { hour: 12, minute: 0 }],
      ["", undefined],
      ["24", undefined],
      ["24:00", undefined],
      ["2400", undefined],
      ["9:5", undefined],
      ["960", undefined],
      ["12:60", undefined],
      ["13pm", undefined],
      ["0am", undefined],
      ["12:00:00", undefined],
      ["-1", undefined],
      ["123456", undefined],
      ["noon", undefined],
      ["pm", undefined],
    ];
    for (const [text, want] of table)
      expect(parseTypedTime(text), text).toEqual(want);
  });

  it("joins and splits the field value", () => {
    const value = joinValue(d(2026, 12, 7), { hour: 23, minute: 59 });
    expect(value).toBe("2026-12-07T23:59");
    expect(splitValue(value)).toEqual({
      date: d(2026, 12, 7),
      time: { hour: 23, minute: 59 },
    });
  });

  it("splits only complete, valid values", () => {
    for (const bad of [
      "",
      "2026-12-07",
      "2026-12-07T",
      "T10:00",
      "2026-02-30T10:00",
      "2026-12-07T25:00",
      "nonsense",
    ])
      expect(splitValue(bad), bad).toBeUndefined();
  });

  it("shows a value for the text field", () => {
    expect(displayValue("2026-12-07T09:05")).toBe("2026-12-07 09:05");
    expect(displayValue("")).toBe("");
    expect(displayValue("junk")).toBe("junk");
  });

  it("parses what is typed", () => {
    expect(parseTyped("2026-12-07 09:05")).toBe("2026-12-07T09:05");
    expect(parseTyped("  2026-12-07 09:05  ")).toBe("2026-12-07T09:05");
    expect(parseTyped("2026-12-07T09:05")).toBe("2026-12-07T09:05");
    expect(parseTyped("2026-12-07  9:05")).toBe("2026-12-07T09:05");
  });

  it("reads month-name dates and 12-hour times, converting them to the ISO value", () => {
    for (const [typed, value] of [
      ["Dec 6, 2026 15:30", "2026-12-06T15:30"],
      ["6 Dec, 2026 15:30", "2026-12-06T15:30"],
      ["6 Dec 2026, 3:30 pm", "2026-12-06T15:30"],
      ["December 6 2026 at 9:05", "2026-12-06T09:05"],
      ["dec. 6, 2026 12:00 AM", "2026-12-06T00:00"],
      ["Sept 6th, 2026 12:15 p.m.", "2026-09-06T12:15"],
      ["6th september, 2026 11:59PM", "2026-09-06T23:59"],
      ["Feb 29, 2024 10:00", "2024-02-29T10:00"],
    ])
      expect(parseTyped(typed as string), typed).toBe(value);
  });

  it("gives a date alone the default time, when there is one", () => {
    const end = { hour: 23, minute: 59 };
    expect(parseTyped("Dec 6, 2026", { time: end })).toBe("2026-12-06T23:59");
    expect(parseTyped("6 Dec 2026", { time: end })).toBe("2026-12-06T23:59");
    expect(parseTyped("2026-12-06", { time: { hour: 0, minute: 0 } })).toBe(
      "2026-12-06T00:00",
    );
    expect(parseTyped("Dec 6, 2026")).toBeUndefined();
  });

  it("takes the latest year that is not ahead of today when it is left out", () => {
    const today = d(2026, 1, 10);
    const at = (text: string) => parseTyped(text, { today });
    expect(at("Jan 10 10:00")).toBe("2026-01-10T10:00");
    expect(at("Jan 5 10:00")).toBe("2026-01-05T10:00");
    expect(at("Jan 11 10:00")).toBe("2025-01-11T10:00");
    expect(at("Dec 6 3:30 pm")).toBe("2025-12-06T15:30");
    expect(at("6th December, 9:05")).toBe("2025-12-06T09:05");
    expect(at("Jun 30 10:00")).toBe("2025-06-30T10:00");
    expect(parseTyped("Dec 6", { today, time: { hour: 23, minute: 59 } })).toBe(
      "2025-12-06T23:59",
    );
    // February 29 is the last leap day that has passed.
    expect(parseTyped("Feb 29 10:00", { today: d(2028, 3, 1) })).toBe(
      "2028-02-29T10:00",
    );
    expect(parseTyped("Feb 29 10:00", { today: d(2028, 2, 28) })).toBe(
      "2024-02-29T10:00",
    );
    // Month and day in numbers, month first.
    expect(at("12-06 10:00")).toBe("2025-12-06T10:00");
    expect(at("12/6 3:00PM")).toBe("2025-12-06T15:00");
    expect(at("1/5, 9:30 am")).toBe("2026-01-05T09:30");
    expect(parseTyped("1/5", { today, time: { hour: 0, minute: 0 } })).toBe(
      "2026-01-05T00:00",
    );
    for (const bad of [
      "13/1 10:00",
      "2/30 10:00",
      "0/5 10:00",
      "12-6-26 10:00",
    ])
      expect(at(bad), bad).toBeUndefined();
    // Without today a year is required.
    expect(parseTyped("Dec 6 10:00")).toBeUndefined();
    expect(parseTyped("12/6 10:00")).toBeUndefined();
  });

  it("rejects month names and times it cannot read", () => {
    const end = { hour: 23, minute: 59 };
    for (const bad of [
      "De 6, 2026",
      "Decx 6, 2026",
      "Feb 30, 2026",
      "Feb 29, 2026",
      "6 Dec 26",
      "Dec 6, 2026 13:00 pm",
      "Dec 6, 2026 0:30 am",
      "Dec 6, 2026 3",
      "6/12/2026",
    ])
      expect(parseTyped(bad, { time: end }), bad).toBeUndefined();
  });

  it("rejects incomplete or invalid entries", () => {
    for (const bad of [
      "",
      "2026-12-07",
      "2026-12-07 ",
      "2026-12-0",
      "2026-12-07 9",
      "2026-02-30 10:00",
      "2026-12-07 24:00",
      "07/12/2026 10:00",
    ])
      expect(parseTyped(bad), bad).toBeUndefined();
  });

  it("round-trips every value through display and typing", () => {
    for (const value of [
      "2024-02-29T00:00",
      "2026-12-31T23:59",
      "1000-01-01T12:30",
    ])
      expect(parseTyped(displayValue(value))).toBe(value);
  });
});
