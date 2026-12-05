import {
  loadPreference,
  localStore,
  type StorageLike,
  savePreference,
} from "./storage";

export type ThemeChoice = "system" | "light" | "dark";
export const THEME_KEY = "errtraq.theme";
export function parseTheme(value: unknown): ThemeChoice {
  return value === "light" || value === "dark" ? value : "system";
}

/**
 * What to store when the user picks light or dark: the theme the system already uses means
 * "follow the system" again, so the two-button switch needs no third button for it.
 */
export function choiceFor(
  picked: "light" | "dark",
  systemDark: boolean,
): ThemeChoice {
  return picked === (systemDark ? "dark" : "light") ? "system" : picked;
}

/** The theme actually shown for a choice, given the system preference. */
export function resolveTheme(
  choice: ThemeChoice,
  systemDark: boolean,
): "light" | "dark" {
  return choice === "system" ? (systemDark ? "dark" : "light") : choice;
}

/** The stored choice; `system` when nothing is stored or storage is unavailable. */
export function loadTheme(storage: StorageLike | undefined = localStore()) {
  return parseTheme(loadPreference(THEME_KEY, storage));
}

/** Remember a choice. Best effort: a private window just forgets it on reload. */
export function saveTheme(
  choice: ThemeChoice,
  storage: StorageLike | undefined = localStore(),
): void {
  savePreference(THEME_KEY, choice, storage);
}

/** `data-theme` is absent for `system`, so the `prefers-color-scheme` rules apply. */
export function applyTheme(
  choice: ThemeChoice,
  root: {
    setAttribute(n: string, v: string): void;
    removeAttribute(n: string): void;
  } = document.documentElement,
): void {
  if (choice === "system") root.removeAttribute("data-theme");
  else root.setAttribute("data-theme", choice);
}
