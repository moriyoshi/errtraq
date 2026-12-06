/**
 * Calendar arithmetic for the date-time picker, on plain wall-clock dates: no time zone and no
 * `Date` in the way (years under 100 and daylight-saving jumps never matter). A date is integer
 * year / month (1 to 12) / day; the day count since 1970-01-01 does the arithmetic. Which zone the
 * wall time belongs to is the caller's business (`lib/time.ts` converts values to instants).
 */

export interface CalendarDate {
  year: number;
  /** 1 to 12. */
  month: number;
  day: number;
}

/** The years the picker handles; moves past either end stay on the boundary. */
export const MIN_YEAR = 1000;
export const MAX_YEAR = 9999;

/** 0 is Sunday, as `Date#getDay`. */
export type Weekday = 0 | 1 | 2 | 3 | 4 | 5 | 6;

export function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

export function daysInMonth(year: number, month: number): number {
  if (month === 2) return isLeapYear(year) ? 29 : 28;
  return [4, 6, 9, 11].includes(month) ? 30 : 31;
}

export function isValidDate(date: CalendarDate): boolean {
  return (
    Number.isInteger(date.year) &&
    Number.isInteger(date.month) &&
    Number.isInteger(date.day) &&
    date.year >= MIN_YEAR &&
    date.year <= MAX_YEAR &&
    date.month >= 1 &&
    date.month <= 12 &&
    date.day >= 1 &&
    date.day <= daysInMonth(date.year, date.month)
  );
}

/** Days since 1970-01-01 (proleptic Gregorian; Howard Hinnant's `days_from_civil`). */
function toDays({ year, month, day }: CalendarDate): number {
  const y = month <= 2 ? year - 1 : year;
  const era = Math.floor(y / 400);
  const yoe = y - era * 400;
  const doy =
    Math.floor((153 * (month + (month > 2 ? -3 : 9)) + 2) / 5) + day - 1;
  const doe = yoe * 365 + Math.floor(yoe / 4) - Math.floor(yoe / 100) + doy;
  return era * 146097 + doe - 719468;
}

function fromDays(days: number): CalendarDate {
  const z = days + 719468;
  const era = Math.floor(z / 146097);
  const doe = z - era * 146097;
  const yoe = Math.floor(
    (doe -
      Math.floor(doe / 1460) +
      Math.floor(doe / 36524) -
      Math.floor(doe / 146096)) /
      365,
  );
  const doy = doe - (365 * yoe + Math.floor(yoe / 4) - Math.floor(yoe / 100));
  const mp = Math.floor((5 * doy + 2) / 153);
  const day = doy - Math.floor((153 * mp + 2) / 5) + 1;
  const month = mp < 10 ? mp + 3 : mp - 9;
  return { year: yoe + era * 400 + (month <= 2 ? 1 : 0), month, day };
}

const FIRST: CalendarDate = { year: MIN_YEAR, month: 1, day: 1 };
const LAST: CalendarDate = { year: MAX_YEAR, month: 12, day: 31 };

/** Orders dates: negative when `a` is before `b`. */
export function compareDates(a: CalendarDate, b: CalendarDate): number {
  return toDays(a) - toDays(b);
}

export function sameDate(
  a: CalendarDate | undefined,
  b: CalendarDate | undefined,
): boolean {
  return (
    !!a && !!b && a.year === b.year && a.month === b.month && a.day === b.day
  );
}

function clampDate(date: CalendarDate): CalendarDate {
  if (compareDates(date, FIRST) < 0) return FIRST;
  if (compareDates(date, LAST) > 0) return LAST;
  return date;
}

export function weekdayOf(date: CalendarDate): Weekday {
  // 1970-01-01 was a Thursday.
  return ((((toDays(date) + 4) % 7) + 7) % 7) as Weekday;
}

export function addDays(date: CalendarDate, days: number): CalendarDate {
  return clampDate(fromDays(toDays(date) + days));
}

/** Whole months on, keeping the day of the month where the target month has it, else its last day. */
export function addMonths(date: CalendarDate, months: number): CalendarDate {
  const index = date.year * 12 + (date.month - 1) + months;
  const year = Math.floor(index / 12);
  const month = (index % 12) + 1;
  if (year < MIN_YEAR)
    return { year: MIN_YEAR, month: 1, day: Math.min(date.day, 31) };
  if (year > MAX_YEAR)
    return { year: MAX_YEAR, month: 12, day: Math.min(date.day, 31) };
  return { year, month, day: Math.min(date.day, daysInMonth(year, month)) };
}

export function addYears(date: CalendarDate, years: number): CalendarDate {
  return addMonths(date, years * 12);
}

/** The first day of the week the date falls in. */
export function startOfWeek(
  date: CalendarDate,
  firstWeekday: Weekday,
): CalendarDate {
  return addDays(date, -((weekdayOf(date) - firstWeekday + 7) % 7));
}

export function endOfWeek(
  date: CalendarDate,
  firstWeekday: Weekday,
): CalendarDate {
  return addDays(startOfWeek(date, firstWeekday), 6);
}

export interface GridDay extends CalendarDate {
  /** Belongs to the previous or next month, shown only to fill the weeks. */
  outside: boolean;
}

/** Weekdays in display order, starting at `firstWeekday`. */
export function weekdayOrder(firstWeekday: Weekday): Weekday[] {
  return Array.from(
    { length: 7 },
    (_, i) => ((firstWeekday + i) % 7) as Weekday,
  );
}

/** The month as six weeks of seven days (always six, so the popover keeps its height). */
export function monthGrid(
  year: number,
  month: number,
  firstWeekday: Weekday,
): GridDay[][] {
  const first: CalendarDate = { year, month, day: 1 };
  const start = toDays(first) - ((weekdayOf(first) - firstWeekday + 7) % 7);
  return Array.from({ length: 6 }, (_, week) =>
    Array.from({ length: 7 }, (_, i) => {
      const date = fromDays(start + week * 7 + i);
      return { ...date, outside: date.month !== month || date.year !== year };
    }),
  );
}

const two = (n: number) => String(n).padStart(2, "0");

/** `2026-12-07`. */
export function formatDate(date: CalendarDate): string {
  return `${String(date.year).padStart(4, "0")}-${two(date.month)}-${two(date.day)}`;
}

/** A `YYYY-MM-DD` date; undefined when it is malformed or names a day that does not exist. */
export function parseDate(text: string): CalendarDate | undefined {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text.trim());
  if (!match) return undefined;
  const date = {
    year: Number(match[1]),
    month: Number(match[2]),
    day: Number(match[3]),
  };
  return isValidDate(date) ? date : undefined;
}

export interface TimeOfDay {
  /** 0 to 23. */
  hour: number;
  /** 0 to 59. */
  minute: number;
}

/** `09:05` (24 hours). */
export function formatTime(time: TimeOfDay): string {
  return `${two(time.hour)}:${two(time.minute)}`;
}

/** An `HH:mm` time, 24 hours (`H:mm` is accepted too); undefined when out of range. */
export function parseTime(text: string): TimeOfDay | undefined {
  const match = /^(\d{1,2}):(\d{2})$/.exec(text.trim());
  if (!match) return undefined;
  const time = { hour: Number(match[1]), minute: Number(match[2]) };
  return time.hour <= 23 && time.minute <= 59 ? time : undefined;
}

/** Joins into the `YYYY-MM-DDTHH:mm` value the form fields use. */
export function joinValue(date: CalendarDate, time: TimeOfDay): string {
  return `${formatDate(date)}T${formatTime(time)}`;
}

/** Splits a `YYYY-MM-DDTHH:mm` value; undefined unless both halves are valid. */
export function splitValue(
  value: string,
): { date: CalendarDate; time: TimeOfDay } | undefined {
  const at = value.indexOf("T");
  if (at < 0) return undefined;
  const date = parseDate(value.slice(0, at));
  const time = parseTime(value.slice(at + 1));
  return date && time ? { date, time } : undefined;
}

/** What the text field shows for a value: `2026-12-07 09:05`; anything unparsable as it is. */
export function displayValue(value: string): string {
  const parts = splitValue(value);
  return parts ? `${formatDate(parts.date)} ${formatTime(parts.time)}` : value;
}

/**
 * A typed entry as a value: `YYYY-MM-DD HH:mm` (a `T` for the space is fine too); undefined when
 * it is incomplete or invalid.
 */
export function parseTyped(text: string): string | undefined {
  const match = /^(\S+)[ T]\s*(\S+)$/.exec(text.trim());
  if (!match) return undefined;
  const date = parseDate(match[1] as string);
  const time = parseTime(match[2] as string);
  return date && time ? joinValue(date, time) : undefined;
}
