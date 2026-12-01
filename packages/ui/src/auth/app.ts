import { createSignal } from "solid-js";
import { authMode } from "./config";
import type { OidcDeps } from "./oidc";
import { createRenewer, withoutRenewParam } from "./proxy";

/** Browser bindings for the pure sign-in functions. */
export function browserOidcDeps(): OidcDeps {
  return {
    fetch: (input, init) => fetch(input, init),
    storage: sessionStorage,
    origin: location.origin,
    now: () => Date.now(),
  };
}

const [proxyFailure, setProxyFailure] = createSignal<string | null>(null);

export { proxyFailure };

let renew: (() => void) | undefined;

/**
 * Proxy mode, after a 401: the proxy session ended or never existed, so navigate to the current
 * URL (a top-level navigation the proxy can redirect to its sign-in) and let it sign the user in.
 * At most once a minute; after that show an error instead of looping.
 */
export function proxyUnauthorized(): void {
  if (authMode !== "proxy") return;
  renew ??= createRenewer({
    store: storage(),
    now: () => Date.now(),
    href: () => location.href,
    navigate: (url) => location.assign(url),
    fail: setProxyFailure,
  });
  renew();
}

function storage(): Storage | undefined {
  try {
    return sessionStorage;
  } catch {
    return undefined;
  }
}

/** Drop the renewal parameter from the address bar once the page has loaded through the proxy. */
export function stripRenewParam(): void {
  const clean = withoutRenewParam(location.href);
  if (clean) history.replaceState(history.state, "", clean);
}
