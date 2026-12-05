import { createRoot, createSignal } from "solid-js";
import { loadPreference, savePreference } from "./storage";
import { parseTimeFormat, TIME_FORMAT_KEY, type TimeFormat } from "./time";

// One choice for the whole page, so every `<Time>` switches together; remembered per browser.
const [format, setFormat] = createRoot(() =>
  createSignal<TimeFormat>(parseTimeFormat(loadPreference(TIME_FORMAT_KEY))),
);

export const timeFormat = format;

export function setTimeFormat(next: TimeFormat): void {
  setFormat(next);
  savePreference(TIME_FORMAT_KEY, next);
}
