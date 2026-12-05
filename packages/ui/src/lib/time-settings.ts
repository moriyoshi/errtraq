import { createMemo, createRoot, createSignal } from "solid-js";
import { loadPreference, savePreference } from "./storage";
import {
  parseTimeFormat,
  parseTimeZone,
  resolveTimeZone,
  TIME_FORMAT_KEY,
  TIME_ZONE_KEY,
  type TimeFormat,
  type TimeZoneChoice,
} from "./time";

// One setting for the whole page, so every timestamp switches together; remembered per browser.
const settings = createRoot(() => {
  const [format, setFormat] = createSignal<TimeFormat>(
    parseTimeFormat(loadPreference(TIME_FORMAT_KEY)),
  );
  const [zone, setZone] = createSignal<TimeZoneChoice>(
    parseTimeZone(loadPreference(TIME_ZONE_KEY)),
  );
  const resolved = createMemo(() => resolveTimeZone(zone()));
  return { format, setFormat, zone, setZone, resolved };
});

/** ISO 8601 (the default) or relative. */
export const timeFormat = settings.format;

export function setTimeFormat(next: TimeFormat): void {
  settings.setFormat(next);
  savePreference(TIME_FORMAT_KEY, next);
}

/** The chosen zone: `local` (the default) or an IANA name. */
export const timeZoneChoice = settings.zone;

/** The IANA name timestamps are shown in. */
export const timeZone = settings.resolved;

export function setTimeZone(next: TimeZoneChoice): void {
  settings.setZone(next);
  savePreference(TIME_ZONE_KEY, next);
}
