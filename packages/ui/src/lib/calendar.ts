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

const MONTH_NAMES = [
  "january",
  "february",
  "march",
  "april",
  "may",
  "june",
  "july",
  "august",
  "september",
  "october",
  "november",
  "december",
];

/** A month by English name: the full name, or its first three letters or more (`Sept`). */
function monthNamed(word: string): number | undefined {
  const w = word.toLowerCase();
  if (w.length < 3) return undefined;
  const index = MONTH_NAMES.findIndex((name) => name.startsWith(w));
  return index < 0 ? undefined : index + 1;
}

/**
 * The year a year-less day and month mean: the latest occurrence on or before `today`, since the
 * fields look back at what has happened (in January, "Dec 6" is last December; "Feb 29" is the
 * last leap day).
 */
function latestYear(
  month: number,
  day: number,
  today: CalendarDate,
): CalendarDate | undefined {
  // Eight years back always reaches a leap year's February 29.
  for (let year = today.year; year >= today.year - 8; year--) {
    const date = { year, month, day };
    if (isValidDate(date) && compareDates(date, today) <= 0) return date;
  }
  return undefined;
}

/**
 * A date as people write it: `YYYY-MM-DD`, or with the month named, either way round:
 * `Dec 6, 2026`, `December 6 2026`, `6 Dec, 2026`, `6th December 2026` (a dot after an
 * abbreviation and the comma are optional; case does not matter). Given `today`, the year may be
 * left out (`Dec 6`, `6th December`, or in numbers month first: `12-06`, `12/6`) and is the
 * latest one not after it (`latestYear`).
 */
export function parseLooseDate(
  text: string,
  today?: CalendarDate,
): CalendarDate | undefined {
  const t = text.trim();
  const iso = parseDate(t);
  if (iso) return iso;
  // Month and day in numbers, month first, without a year: `12-06`, `12/6`.
  const numeric = /^(\d{1,2})[-/](\d{1,2})$/.exec(t);
  if (numeric)
    return today
      ? latestYear(Number(numeric[1]), Number(numeric[2]), today)
      : undefined;
  const day = String.raw`(\d{1,2})(?:st|nd|rd|th)?`;
  const month = String.raw`([a-z]+)\.?`;
  const year = String.raw`(?:,?\s+(\d{4}))?`;
  const monthFirst = new RegExp(
    String.raw`^${month}\s+${day}${year}$`,
    "i",
  ).exec(t);
  const dayFirst = new RegExp(String.raw`^${day}\s+${month}${year}$`, "i").exec(
    t,
  );
  const parts = monthFirst
    ? { month: monthFirst[1], day: monthFirst[2], year: monthFirst[3] }
    : dayFirst
      ? { month: dayFirst[2], day: dayFirst[1], year: dayFirst[3] }
      : undefined;
  const m = parts && monthNamed(parts.month as string);
  if (!parts || !m) return undefined;
  if (parts.year === undefined)
    return today ? latestYear(m, Number(parts.day), today) : undefined;
  const date = { year: Number(parts.year), month: m, day: Number(parts.day) };
  return isValidDate(date) ? date : undefined;
}

/** `HH:mm` (24 hours), or `h:mm am` / `h:mm PM` (12 hours, `a.m.` too). */
export function parseLooseTime(text: string): TimeOfDay | undefined {
  const t = text.trim();
  const plain = parseTime(t);
  if (plain) return plain;
  const match = /^(\d{1,2}):(\d{2})\s*([ap])\.?m\.?$/i.exec(t);
  if (!match) return undefined;
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (hour < 1 || hour > 12 || minute > 59) return undefined;
  const pm = (match[3] as string).toLowerCase() === "p";
  return { hour: (hour % 12) + (pm ? 12 : 0), minute };
}

/**
 * A time as people type it into one box. Accepts everything `parseLooseTime` does, plus the compact
 * forms: `15` and `9` (hour alone, :00), `930` and `1530` (hour and two minute digits), `3pm`,
 * `3:30pm`, `930pm`, `12 a.m.`. Without am / pm the hour is 24-hour. A one-digit minute (`9:5`) is
 * refused as ambiguous (:05 or :50?), as are seconds, `24:00` and 12-hour hours outside 1 to 12.
 */
export function parseTypedTime(text: string): TimeOfDay | undefined {
  const t = text.trim().toLowerCase();
  const meridiem = /^(.*?)\s*([ap])\.?m\.?$/.exec(t);
  const body = meridiem ? (meridiem[1] as string) : t;
  let hour: number;
  let minute: number;
  const colon = /^(\d{1,2}):(\d{2})$/.exec(body);
  const compact = /^(\d{1,2})(\d{2})$/.exec(body);
  if (colon) {
    hour = Number(colon[1]);
    minute = Number(colon[2]);
  } else if (/^\d{1,2}$/.test(body)) {
    hour = Number(body);
    minute = 0;
  } else if (compact && body.length >= 3) {
    hour = Number(compact[1]);
    minute = Number(compact[2]);
  } else return undefined;
  if (minute > 59) return undefined;
  if (meridiem) {
    if (hour < 1 || hour > 12) return undefined;
    return { hour: (hour % 12) + (meridiem[2] === "p" ? 12 : 0), minute };
  }
  return hour <= 23 ? { hour, minute } : undefined;
}

/** What a typed entry may leave out: the time of a date alone, and the year (the latest not after `today`). */
export interface TypedDefaults {
  time?: TimeOfDay;
  today?: CalendarDate;
}

/**
 * A typed entry as a value (`YYYY-MM-DDTHH:mm`): a date (`parseLooseDate`) and a time
 * (`parseLooseTime`) separated by a space, a comma, ` at ` or, for an ISO date, `T`. A date alone
 * takes `defaults.time` and a missing year is the latest not after `defaults.today`, when given.
 * Undefined when it is incomplete or invalid.
 */
export function parseTyped(
  text: string,
  defaults: TypedDefaults = {},
): string | undefined {
  const t = text.trim();
  const iso = /^(\d{4}-\d{2}-\d{2})T(.+)$/.exec(t);
  const split =
    iso ??
    /^(.+?)(?:\s*,\s*|\s+at\s+|\s+)(\d{1,2}:\d{2}(?:\s*[ap]\.?m\.?)?)$/i.exec(
      t,
    );
  if (split) {
    const date = parseLooseDate(split[1] as string, defaults.today);
    const time = parseLooseTime(split[2] as string);
    if (date && time) return joinValue(date, time);
  }
  const alone = defaults.time && parseLooseDate(t, defaults.today);
  return alone && defaults.time ? joinValue(alone, defaults.time) : undefined;
}

export const MONTHS = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
];
export const WEEKDAYS = [
  "Sunday",
  "Monday",
  "Tuesday",
  "Wednesday",
  "Thursday",
  "Friday",
  "Saturday",
];

/** "Monday, 7 December 2026": a day's name for assistive technology. */
export function dayName(date: CalendarDate): string {
  return `${WEEKDAYS[weekdayOf(date)]}, ${date.day} ${MONTHS[date.month - 1]} ${date.year}`;
}

/**
 * Where a grid key moves the day the keyboard is on: arrows by a day or a week, Home and End to
 * the week's ends, PageUp and PageDown by a month (a year with Shift). Undefined for any other key.
 */
export function gridKeyTarget(
  key: string,
  shift: boolean,
  from: CalendarDate,
  firstWeekday: Weekday,
): CalendarDate | undefined {
  switch (key) {
    case "ArrowLeft":
      return addDays(from, -1);
    case "ArrowRight":
      return addDays(from, 1);
    case "ArrowUp":
      return addDays(from, -7);
    case "ArrowDown":
      return addDays(from, 7);
    case "Home":
      return startOfWeek(from, firstWeekday);
    case "End":
      return endOfWeek(from, firstWeekday);
    case "PageUp":
      return shift ? addYears(from, -1) : addMonths(from, -1);
    case "PageDown":
      return shift ? addYears(from, 1) : addMonths(from, 1);
    default:
      return undefined;
  }
}
