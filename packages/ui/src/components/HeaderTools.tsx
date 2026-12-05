import { createSignal, For, onCleanup, Show } from "solid-js";
import { authMode } from "../auth/config";
import { token } from "../auth/session";
import { SHORTCUT_HELP } from "../lib/shortcuts";
import {
  applyTheme,
  choiceFor,
  loadTheme,
  resolveTheme,
  saveTheme,
  type ThemeChoice,
} from "../lib/theme";
import {
  localTimeZone,
  TIME_FORMATS,
  type TimeFormat,
  timeZoneNames,
} from "../lib/time";
import {
  setTimeFormat,
  setTimeZone,
  timeFormat,
  timeZoneChoice,
} from "../lib/time-settings";
import { useShortcuts } from "../lib/use-shortcuts";
import { Icon } from "./Icons";

// Applied when this module loads, before the first render, so a stored choice does not flash the
// system theme (the CSP forbids an inline script in index.html for the same purpose).
if (typeof document !== "undefined") applyTheme(loadTheme());

const THEME_OPTIONS = [
  { theme: "light", label: "Light theme", icon: "lightMode" },
  { theme: "dark", label: "Dark theme", icon: "darkMode" },
] as const;

/** Whether the system prefers dark, kept current as the system setting changes. */
function systemPrefersDark() {
  const query =
    typeof matchMedia === "undefined"
      ? undefined
      : matchMedia("(prefers-color-scheme: dark)");
  const [dark, setDark] = createSignal(query?.matches ?? false);
  if (query) {
    const update = (e: MediaQueryListEvent) => setDark(e.matches);
    query.addEventListener("change", update);
    onCleanup(() => query.removeEventListener("change", update));
  }
  return dark;
}

/**
 * Light and dark, as two icon buttons; the one in effect is pressed. With nothing stored the
 * theme follows the system, and picking the system's own theme goes back to following it.
 * Remembered in localStorage (best effort).
 */
export function ThemeToggle() {
  const [choice, setChoice] = createSignal<ThemeChoice>(loadTheme());
  const systemDark = systemPrefersDark();
  const shown = () => resolveTheme(choice(), systemDark());
  const pick = (picked: "light" | "dark") => {
    const next = choiceFor(picked, systemDark());
    setChoice(next);
    saveTheme(next);
    applyTheme(next);
  };
  return (
    <fieldset class="toggle theme-toggle">
      <legend class="sr-only">Colour theme</legend>
      <For each={THEME_OPTIONS}>
        {(option) => (
          <button
            type="button"
            class="icon-btn"
            aria-label={option.label}
            aria-pressed={shown() === option.theme}
            title={
              choice() === "system" && shown() === option.theme
                ? `${option.label} (following the system)`
                : option.label
            }
            onClick={() => pick(option.theme)}
          >
            <Icon name={option.icon} />
          </button>
        )}
      </For>
    </fieldset>
  );
}

const TIME_LABELS: Record<TimeFormat, string> = {
  absolute: "Absolute",
  relative: "Relative",
};

/** Timestamps as ISO 8601 (the default) or relative ("3 hours ago"), remembered per browser. */
export function TimeFormatToggle() {
  return (
    <fieldset class="toggle time-toggle">
      <legend class="sr-only">Timestamp format</legend>
      <For each={TIME_FORMATS}>
        {(option) => (
          <button
            type="button"
            aria-pressed={timeFormat() === option}
            title={
              option === "absolute"
                ? "ISO 8601, in the chosen time zone"
                : "Relative to now, such as 3 hours ago"
            }
            onClick={() => setTimeFormat(option)}
          >
            {TIME_LABELS[option]}
          </button>
        )}
      </For>
    </fieldset>
  );
}

/** The zone timestamps are shown in: the browser's own by default, UTC, or any IANA zone. */
export function TimeZoneSelect() {
  const zones = timeZoneNames().filter((z) => z !== "UTC");
  return (
    <select
      class="time-zone"
      aria-label="Time zone"
      title="Time zone"
      value={timeZoneChoice()}
      onChange={(e) => setTimeZone(e.currentTarget.value)}
    >
      <option value="local">Local ({localTimeZone()})</option>
      <option value="UTC">UTC</option>
      <For each={zones}>{(zone) => <option value={zone}>{zone}</option>}</For>
    </select>
  );
}

/** The `?` dialog. A native modal `<dialog>`: focus is trapped, Escape closes, focus returns. */
export function ShortcutHelp() {
  let dialog: HTMLDialogElement | undefined;
  const open = () => {
    if (dialog && !dialog.open) dialog.showModal();
  };
  useShortcuts((shortcut) => {
    if (shortcut !== "help") return false;
    open();
    return true;
  });
  return (
    <>
      <button
        type="button"
        class="link shortcuts-open"
        onClick={open}
        aria-haspopup="dialog"
      >
        Shortcuts
      </button>
      <dialog ref={dialog} class="help" aria-labelledby="shortcut-help-title">
        <h2 id="shortcut-help-title">Keyboard shortcuts</h2>
        <p class="muted small">
          Shortcuts are off while you type in a field and when Ctrl, Alt or Cmd
          is held.
        </p>
        <table class="table">
          <thead>
            <tr>
              <th scope="col">Keys</th>
              <th scope="col">Action</th>
              <th scope="col">Where</th>
            </tr>
          </thead>
          <tbody>
            <For each={SHORTCUT_HELP}>
              {(row) => (
                <tr>
                  <th scope="row">
                    <kbd>{row.keys}</kbd>
                  </th>
                  <td>{row.action}</td>
                  <td class="muted">{row.scope}</td>
                </tr>
              )}
            </For>
          </tbody>
        </table>
        <form method="dialog">
          <button type="submit" class="primary">
            Close
          </button>
        </form>
      </dialog>
    </>
  );
}

/**
 * What the header adds: shortcut help, the timestamp format and zone, and the theme toggle. The
 * timestamp controls show only when signed in, as the sign-in page has no timestamps.
 */
export function HeaderTools() {
  return (
    <div class="header-tools">
      <ShortcutHelp />
      <Show when={authMode === "proxy" || !!token()}>
        <TimeFormatToggle />
        <TimeZoneSelect />
      </Show>
      <ThemeToggle />
    </div>
  );
}
