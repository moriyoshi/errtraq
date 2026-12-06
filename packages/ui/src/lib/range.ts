/**
 * The logic of the date range picker, on `lib/calendar.ts` dates: which two days a pair of picks
 * make, which days fall inside, the months on show, and the summary line.
 */
import {
  addMonths,
  type CalendarDate,
  compareDates,
  dayName,
  formatDate,
  formatTime,
  sameDate,
  type TimeOfDay,
} from "./calendar";

/** The days picked so far: none, a start waiting for its end, or both (`end` never before `start`). */
export interface DayRange {
  start?: CalendarDate;
  end?: CalendarDate;
}

/** The two days in order; a second pick before the first makes the earlier one the start. */
export function normalizeRange(
  a: CalendarDate,
  b: CalendarDate,
): Required<DayRange> {
  return compareDates(a, b) <= 0 ? { start: a, end: b } : { start: b, end: a };
}

/**
 * The picks' state machine. The first click (or the first after a complete range) starts a new
 * range; the second ends it, and a second click before the start becomes the new start and still
 * waits for its end. Clicking the start day again makes a one-day range.
 */
export function pickDay(range: DayRange, day: CalendarDate): DayRange {
  if (!range.start || range.end) return { start: day };
  if (compareDates(day, range.start) < 0) return { start: day };
  return { start: range.start, end: day };
}

/** The span to tint while the end is still open: from the start to the day the pointer or keyboard is on. */
export function previewRange(
  range: DayRange,
  hover: CalendarDate | undefined,
): Required<DayRange> | undefined {
  if (range.end) return { start: range.start as CalendarDate, end: range.end };
  if (!range.start) return undefined;
  if (!hover || compareDates(hover, range.start) < 0) return undefined;
  return { start: range.start, end: hover };
}

export type RangeRole = "start" | "end" | "only" | "within";

/** Whether `day` is inside the span, inclusive. */
export function inRange(
  day: CalendarDate,
  span: DayRange | undefined,
): boolean {
  return (
    !!span?.start &&
    !!span.end &&
    compareDates(day, span.start) >= 0 &&
    compareDates(day, span.end) <= 0
  );
}

/** A day's part in the span: an end (`only` when both are the same day), strictly inside, or none. */
export function rangeRole(
  day: CalendarDate,
  span: DayRange | undefined,
): RangeRole | undefined {
  if (!span?.start) return undefined;
  const isStart = sameDate(day, span.start);
  const isEnd = sameDate(day, span.end);
  if (isStart && (isEnd || !span.end)) return "only";
  if (isStart) return "start";
  if (isEnd) return "end";
  return inRange(day, span) ? "within" : undefined;
}

/** A day's name for assistive technology, with its part in the chosen range ("start of the range"). */
export function rangeDayName(
  day: CalendarDate,
  span: DayRange | undefined,
): string {
  const name = dayName(day);
  switch (rangeRole(day, span)) {
    case "only":
      return span?.end
        ? `${name}, start and end of the range`
        : `${name}, start of the range`;
    case "start":
      return `${name}, start of the range`;
    case "end":
      return `${name}, end of the range`;
    case "within":
      return `${name}, within the range`;
    default:
      return name;
  }
}

/** The month on the left of the view, and how many months it shows. */
export interface MonthView {
  year: number;
  month: number;
}

/** A month's place on the calendar's one line of months, so that months can be counted between. */
export function monthIndex(m: MonthView): number {
  return m.year * 12 + m.month - 1;
}

/** The month at `index` (the inverse of `monthIndex`). */
export function monthAt(index: number): MonthView {
  return {
    year: Math.floor(index / 12),
    month: (((index % 12) + 12) % 12) + 1,
  };
}

/** The months on show from `first`: one, or two side by side. */
export function visibleMonths(first: MonthView, count: 1 | 2): MonthView[] {
  const months = [first];
  if (count === 2) {
    const next = addMonths({ ...first, day: 1 }, 1);
    months.push({ year: next.year, month: next.month });
  }
  return months;
}

/**
 * The view that keeps `cursor` on show: unchanged when it already is; the cursor's month when it
 * is before the view; and when it is after, the cursor's month on the right (the left, when only
 * one month shows).
 */
export function viewFollowing(
  view: MonthView,
  cursor: CalendarDate,
  count: 1 | 2,
): MonthView {
  const index = (m: MonthView) => m.year * 12 + m.month - 1;
  const at = index(cursor) - index(view);
  if (at >= 0 && at < count) return view;
  const target = at < 0 ? cursor : addMonths({ ...cursor, day: 1 }, 1 - count);
  return { year: target.year, month: target.month };
}

/** `2026-12-01 00:00 → 2026-12-06 23:59`; a missing end reads as still to pick. */
export function rangeSummary(
  range: DayRange,
  startTime: TimeOfDay,
  endTime: TimeOfDay,
): string {
  if (!range.start) return "Pick the first day";
  const from = `${formatDate(range.start)} ${formatTime(startTime)}`;
  if (!range.end) return `${from} → pick the last day`;
  return `${from} → ${formatDate(range.end)} ${formatTime(endTime)}`;
}
