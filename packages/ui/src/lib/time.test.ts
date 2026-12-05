import { describe, expect, it } from "vitest";
import {
  absoluteTime,
  breadcrumbTime,
  bucketLabel,
  instantOfZonedInput,
  isoTime,
  parseTimeFormat,
  parseTimeZone,
  relativeTime,
  zonedInputValue,
} from "./time";

const now = Date.parse("2024-06-01T12:00:00.000Z");

describe("relativeTime", () => {
  it("formats past times in the largest fitting unit", () => {
    expect(relativeTime("2024-06-01T09:00:00.000Z", now)).toBe("3 hours ago");
    expect(relativeTime("2024-05-30T12:00:00.000Z", now)).toBe("2 days ago");
    expect(relativeTime("2024-06-01T11:59:30.000Z", now)).toBe(
      "30 seconds ago",
    );
  });
  it("renders missing or invalid values as a dash", () => {
    expect(relativeTime(null)).toBe("—");
    expect(relativeTime("nope")).toBe("—");
  });
});

describe("breadcrumbTime", () => {
  it("accepts epoch seconds, epoch milliseconds and ISO text", () => {
    expect(breadcrumbTime(1717243200)).toBe("2024-06-01T12:00:00.000Z");
    expect(breadcrumbTime(1717243200000)).toBe("2024-06-01T12:00:00.000Z");
    expect(breadcrumbTime("2024-06-01T12:00:00Z")).toBe(
      "2024-06-01T12:00:00.000Z",
    );
    expect(breadcrumbTime(undefined)).toBe("");
  });
});

describe("isoTime", () => {
  it("formats ISO 8601 in UTC to the second", () => {
    expect(isoTime("2024-06-01T12:00:00.123Z")).toBe("2024-06-01T12:00:00Z");
    expect(isoTime("2024-06-01T21:00:00+09:00")).toBe("2024-06-01T12:00:00Z");
  });
  it("renders missing or invalid values as a dash", () => {
    expect(isoTime(null)).toBe("—");
    expect(isoTime("nope")).toBe("—");
  });
});

describe("parseTimeFormat", () => {
  it("defaults to absolute", () => {
    expect(parseTimeFormat(null)).toBe("absolute");
    expect(parseTimeFormat("junk")).toBe("absolute");
    expect(parseTimeFormat("relative")).toBe("relative");
  });
});

describe("time zones", () => {
  const at = "2024-06-01T12:00:00.250Z";
  it("writes ISO 8601 with the zone's offset, Z at zero", () => {
    expect(isoTime(at, "Asia/Tokyo")).toBe("2024-06-01T21:00:00+09:00");
    expect(isoTime(at, "America/New_York")).toBe("2024-06-01T08:00:00-04:00");
    expect(isoTime(at, "Asia/Kolkata")).toBe("2024-06-01T17:30:00+05:30");
    expect(isoTime(at, "Europe/London")).toBe("2024-06-01T13:00:00+01:00");
    expect(isoTime("2024-01-01T00:00:00Z", "Europe/London")).toBe(
      "2024-01-01T00:00:00Z",
    );
    expect(isoTime("2024-06-01T15:00:00Z", "Asia/Tokyo")).toBe(
      "2024-06-02T00:00:00+09:00",
    );
  });
  it("keeps milliseconds for tooltips and breadcrumbs", () => {
    expect(absoluteTime(at, "Asia/Tokyo")).toBe(
      "2024-06-01T21:00:00.250+09:00",
    );
    expect(breadcrumbTime(1717243200.5, "Asia/Tokyo")).toBe(
      "2024-06-01T21:00:00.500+09:00",
    );
  });
  it("stores local unless the name is a real zone", () => {
    expect(parseTimeZone(null)).toBe("local");
    expect(parseTimeZone("Not/AZone")).toBe("local");
    expect(parseTimeZone("Asia/Tokyo")).toBe("Asia/Tokyo");
  });
});

describe("bucketLabel", () => {
  const noon = Date.parse("2024-06-01T12:00:00Z") / 1000;
  const midnight = Date.parse("2024-06-01T00:00:00Z") / 1000;
  it("labels hourly buckets to the minute and daily ones by date, in UTC", () => {
    expect(bucketLabel(noon, 3600)).toBe("2024-06-01T12:00Z");
    expect(bucketLabel(midnight, 86_400)).toBe("2024-06-01");
  });
  it("shows a UTC day's start with its offset in a zone where it is not midnight", () => {
    expect(bucketLabel(noon, 3600, "Asia/Tokyo")).toBe(
      "2024-06-01T21:00+09:00",
    );
    expect(bucketLabel(midnight, 86_400, "Asia/Tokyo")).toBe(
      "2024-06-01T09:00+09:00",
    );
  });
});

describe("datetime-local values in a zone", () => {
  it("round-trips a wall time in UTC, Tokyo and New York", () => {
    expect(instantOfZonedInput("2026-12-06T09:30", "UTC")).toBe(
      "2026-12-06T09:30:00.000Z",
    );
    expect(instantOfZonedInput("2026-12-06T09:30", "Asia/Tokyo")).toBe(
      "2026-12-06T00:30:00.000Z",
    );
    expect(instantOfZonedInput("2026-07-01T12:00:15", "America/New_York")).toBe(
      "2026-07-01T16:00:15.000Z",
    );
    expect(zonedInputValue("2026-12-06T00:30:00Z", "Asia/Tokyo")).toBe(
      "2026-12-06T09:30",
    );
    expect(zonedInputValue("2026-07-01T16:00:15Z", "America/New_York")).toBe(
      "2026-07-01T12:00",
    );
  });

  it("moves a time skipped by daylight saving past the gap", () => {
    // New York skipped 02:00 to 03:00 on 2026-03-08.
    expect(instantOfZonedInput("2026-03-08T02:30", "America/New_York")).toBe(
      "2026-03-08T07:30:00.000Z",
    );
    expect(zonedInputValue("2026-03-08T07:30:00Z", "America/New_York")).toBe(
      "2026-03-08T03:30",
    );
  });

  it("takes the first of a repeated hour", () => {
    // New York repeated 01:00 to 02:00 on 2026-11-01 (EDT first, then EST).
    expect(instantOfZonedInput("2026-11-01T01:30", "America/New_York")).toBe(
      "2026-11-01T05:30:00.000Z",
    );
  });

  it("refuses what is not a calendar time", () => {
    for (const value of [
      "",
      "2026-02-30T10:00",
      "2026-12-06",
      "2026-12-06T24:00",
      "2026-12-06 10:00",
    ])
      expect(instantOfZonedInput(value, "UTC"), value).toBeUndefined();
    expect(zonedInputValue("nope", "UTC")).toBe("");
  });
});
