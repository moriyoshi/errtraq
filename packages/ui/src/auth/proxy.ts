/** Proxy mode: the identity-aware proxy owns the session, so a 401 means "run its sign-in again". */

const KEY = "errtraq.proxy.reload";
export const RELOAD_INTERVAL_MS = 60_000;

interface Store {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

/**
 * A reload is allowed when none happened within the last minute; the time is kept in
 * `sessionStorage` so a loop (the proxy keeps answering 401) turns into an error message.
 */
export function claimReload(store: Store, now: number): boolean {
  let last = 0;
  try {
    last = Number(store.getItem(KEY) ?? 0) || 0;
  } catch {
    // unreadable storage counts as "never reloaded", but the write below may fail too
  }
  if (now - last < RELOAD_INTERVAL_MS && now >= last) return false;
  try {
    store.setItem(KEY, String(now));
  } catch {
    // Cannot remember: refuse rather than risk a reload loop.
    return false;
  }
  return true;
}

/** Query parameter of the renewal navigation: a distinct URL, so no cache can answer it. */
export const RENEW_PARAM = "_errtraq_renew";

/** The current URL with a fresh renewal parameter (one top-level navigation through the proxy). */
export function renewUrl(href: string, now: number): string {
  const url = new URL(href);
  url.searchParams.set(RENEW_PARAM, String(now));
  return url.toString();
}

/** The URL without the renewal parameter, or undefined when it has none. */
export function withoutRenewParam(href: string): string | undefined {
  const url = new URL(href);
  if (!url.searchParams.has(RENEW_PARAM)) return undefined;
  url.searchParams.delete(RENEW_PARAM);
  return url.toString();
}

export interface Renewer {
  store: Store | undefined;
  now(): number;
  /** Start a top-level navigation to this URL. */
  navigate(url: string): void;
  href(): string;
  fail(message: string): void;
}

export const RENEW_FAILED =
  "Your session with the sign-in proxy ended and could not be renewed. Reload this page to try again.";

/**
 * Renew the proxy session after a 401. Several API calls fail together, so only the first call
 * starts a navigation and the rest are no-ops (the navigation is pending, the page is going away):
 * a second 401 of the same batch must neither start another navigation nor show the error. The
 * error appears only when the guard refuses, that is, when a navigation less than a minute ago did
 * not end the 401s.
 */
export function createRenewer(deps: Renewer): () => void {
  let pending = false;
  return () => {
    if (pending) return;
    if (deps.store && claimReload(deps.store, deps.now())) {
      pending = true;
      deps.navigate(renewUrl(deps.href(), deps.now()));
      return;
    }
    deps.fail(RENEW_FAILED);
  };
}
