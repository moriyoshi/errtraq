/** Best-effort localStorage for per-browser preferences (the theme, the timestamp format). */

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export function localStore(): StorageLike | undefined {
  try {
    return globalThis.localStorage;
  } catch {
    return undefined; // blocked by the browser (private window, disabled storage)
  }
}

/** The stored value, or null when nothing is stored or storage is unavailable. */
export function loadPreference(
  key: string,
  storage: StorageLike | undefined = localStore(),
): string | null {
  try {
    return storage?.getItem(key) ?? null;
  } catch {
    return null;
  }
}

/** Remember a value. Best effort: a private window just forgets it on reload. */
export function savePreference(
  key: string,
  value: string,
  storage: StorageLike | undefined = localStore(),
): void {
  try {
    storage?.setItem(key, value);
  } catch {
    // not persisted
  }
}
