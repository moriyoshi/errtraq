const UNITS: [Intl.RelativeTimeFormatUnit, number][] = [
  ["year", 365 * 24 * 3600],
  ["month", 30 * 24 * 3600],
  ["week", 7 * 24 * 3600],
  ["day", 24 * 3600],
  ["hour", 3600],
  ["minute", 60],
  ["second", 1],
];

const formatter = new Intl.RelativeTimeFormat("en", { numeric: "auto" });

/** "3 hours ago" style text; an unparsable or missing timestamp renders as an em dash. */
export function relativeTime(
  iso: string | null | undefined,
  now: number = Date.now(),
): string {
  if (!iso) return "—";
  const then = Date.parse(iso);
  if (Number.isNaN(then)) return "—";
  const seconds = Math.round((then - now) / 1000);
  for (const [unit, size] of UNITS)
    if (Math.abs(seconds) >= size || unit === "second")
      return formatter.format(Math.trunc(seconds / size), unit);
  return "—";
}

/** A time zone choice: the browser's own (the default), or an IANA name such as `UTC`. */
export type TimeZoneChoice = "local" | (string & {});
export const TIME_ZONE_KEY = "errtraq.timeZone";

/** The browser's IANA time zone. */
export function localTimeZone(): string {
  return new Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
}

export function isTimeZone(name: string): boolean {
  try {
    new Intl.DateTimeFormat("en", { timeZone: name });
    return true;
  } catch {
    return false;
  }
}

/** A stored choice; `local` when nothing usable is stored. */
export function parseTimeZone(value: unknown): TimeZoneChoice {
  return typeof value === "string" && value !== "local" && isTimeZone(value)
    ? value
    : "local";
}

/** The IANA name a choice stands for. */
export function resolveTimeZone(choice: TimeZoneChoice): string {
  return choice === "local" ? localTimeZone() : choice;
}

/** Every IANA zone the browser knows, for the picker; just UTC where it cannot list them. */
export function timeZoneNames(): string[] {
  const intl = Intl as { supportedValuesOf?: (key: "timeZone") => string[] };
  return intl.supportedValuesOf?.("timeZone") ?? ["UTC"];
}

const zoneFormats = new Map<string, Intl.DateTimeFormat>();

/** A timestamp's wall-clock fields in a zone, with its ISO offset (`Z` at zero). */
function zoned(ms: number, zone: string) {
  let format = zoneFormats.get(zone);
  if (!format) {
    format = new Intl.DateTimeFormat("en-US", {
      timeZone: zone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
      timeZoneName: "longOffset",
    });
    zoneFormats.set(zone, format);
  }
  const part: Record<string, string> = {};
  for (const { type, value } of format.formatToParts(ms)) part[type] = value;
  // `longOffset` reads "GMT+09:00"; a zero offset is "GMT" or "GMT+00:00" depending on the engine.
  const offset = (part.timeZoneName ?? "GMT").slice(3);
  return {
    date: `${part.year}-${part.month}-${part.day}`,
    hour: part.hour ?? "00",
    minute: part.minute ?? "00",
    second: part.second ?? "00",
    offset: offset === "" || /^[+-]00:00$/.test(offset) ? "Z" : offset,
  };
}

/** The zone's offset from UTC at an instant, in ms (east positive). */
function offsetMs(ms: number, zone: string): number {
  const z = zoned(ms, zone);
  const wall = Date.parse(`${z.date}T${z.hour}:${z.minute}:${z.second}Z`);
  return wall - (ms - (((ms % 1000) + 1000) % 1000));
}

/** A timestamp as a `datetime-local` value (`2024-06-01T21:00`) in a zone; empty when unparsable. */
export function zonedInputValue(
  iso: string | null | undefined,
  zone = "UTC",
): string {
  const ms = iso ? Date.parse(iso) : Number.NaN;
  if (Number.isNaN(ms)) return "";
  const z = zoned(ms, zone);
  return `${z.date}T${z.hour}:${z.minute}`;
}

/**
 * The instant a `datetime-local` value (`YYYY-MM-DDTHH:mm`, seconds optional) names in a zone, as
 * ISO 8601 UTC; undefined when it does not parse. A wall time skipped by a daylight-saving jump
 * resolves to the instant after the gap; a repeated one to its first occurrence.
 */
export function instantOfZonedInput(
  value: string,
  zone = "UTC",
): string | undefined {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(
    value,
  );
  if (!match) return undefined;
  const [y, mo, d, h, mi, se] = match
    .slice(1)
    .map((part) => (part === undefined ? 0 : Number(part))) as [
    number,
    number,
    number,
    number,
    number,
    number,
  ];
  const wall = Date.UTC(y, mo - 1, d, h, mi, se);
  // The calendar must not roll over (`2024-02-30` is not 1 March).
  const check = new Date(wall);
  if (
    Number.isNaN(wall) ||
    check.getUTCMonth() !== mo - 1 ||
    check.getUTCDate() !== d ||
    check.getUTCHours() !== h
  )
    return undefined;
  // The offsets half a day either side bracket any daylight-saving change near this wall time.
  // A candidate is right when the zone shows it as this wall time; with two (a repeated hour)
  // the earlier wins, with none (a skipped hour) the offset from before the change moves the
  // time forward past the gap.
  const before = wall - offsetMs(wall - 12 * 3600_000, zone);
  const after = wall - offsetMs(wall + 12 * 3600_000, zone);
  const right = [before, after].filter((t) => t + offsetMs(t, zone) === wall);
  return new Date(right.length ? Math.min(...right) : before).toISOString();
}

function formatIso(ms: number, zone: string, millis: boolean): string {
  const z = zoned(ms, zone);
  const fraction = millis
    ? `.${String(((ms % 1000) + 1000) % 1000).padStart(3, "0")}`
    : "";
  return `${z.date}T${z.hour}:${z.minute}:${z.second}${fraction}${z.offset}`;
}

/** ISO 8601 with milliseconds in a zone; the input as it is when it does not parse. */
export function absoluteTime(
  iso: string | null | undefined,
  zone = "UTC",
): string {
  if (!iso) return "";
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? iso : formatIso(ms, zone, true);
}

/** Breadcrumb timestamps are ISO strings or epoch seconds depending on the SDK. */
export function breadcrumbTime(
  value: string | number | null | undefined,
  zone = "UTC",
): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "number")
    return formatIso(value < 1e11 ? value * 1000 : value, zone, true);
  return absoluteTime(value, zone);
}

/** How `<Time>` shows a timestamp: ISO 8601 (the default) or "3 hours ago". */
export type TimeFormat = "absolute" | "relative";
export const TIME_FORMAT_KEY = "errtraq.timeFormat";
export const TIME_FORMATS: readonly TimeFormat[] = ["absolute", "relative"];

export function parseTimeFormat(value: unknown): TimeFormat {
  return value === "relative" ? "relative" : "absolute";
}

/** ISO 8601 to the second in a zone (`2024-06-01T21:00:00+09:00`); a dash when missing or unparsable. */
export function isoTime(iso: string | null | undefined, zone = "UTC"): string {
  if (!iso) return "—";
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? "—" : formatIso(ms, zone, false);
}

/**
 * ISO 8601 label of a chart bucket's start in a zone: the calendar date when a daily bucket
 * starts at that zone's midnight (`2024-06-01`), else the minute with its offset
 * (`2024-06-01T09:00+09:00` for a UTC day seen from Tokyo, or any hourly bucket).
 */
export function bucketLabel(
  seconds: number,
  step: number,
  zone = "UTC",
): string {
  const z = zoned(seconds * 1000, zone);
  if (step >= 86_400 && z.hour === "00" && z.minute === "00") return z.date;
  return `${z.date}T${z.hour}:${z.minute}${z.offset}`;
}
