/**
 * The fetch shim of the framed documents (the Errtraq UI and the sample app). Requests to the
 * demo's `/api/` go to the shell page's in-memory backend; everything else keeps the real fetch.
 * It must run before anything else in the document (the UI reads the stored token at load), so
 * the entry modules import it first.
 */

/** The shell's host object, or `undefined` when the page is opened on its own. */
export function demoHost(): ErrtraqDemoHost | undefined {
  try {
    return window.parent !== window ? window.parent.__errtraqDemo : undefined;
  } catch {
    return undefined;
  }
}

const NULL_BODY = new Set([101, 204, 205, 304]);

/** Rebuild the response in this document's realm, so `instanceof` and streams behave. */
async function adopt(response: Response): Promise<Response> {
  const body = NULL_BODY.has(response.status)
    ? null
    : await response.arrayBuffer();
  return new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers: [...response.headers],
  });
}

function abortError(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException("Aborted", "AbortError");
}

/**
 * Route `<origin><demo base>/api/...` to the host. Returns the installed fetch (the shop passes it
 * to the Sentry transport, which would otherwise look for a pristine `fetch` of its own).
 */
export function installFetchShim(
  host: ErrtraqDemoHost,
  target: Window = window,
): typeof fetch {
  const real = target.fetch.bind(target);
  const prefix = `${new URL(host.baseUrl).pathname.replace(/\/+$/, "")}/api/`;
  const shim: typeof fetch = async (input, init) => {
    const href =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.href
          : input.url;
    const url = new URL(href, target.location.href);
    if (
      url.origin !== target.location.origin ||
      !url.pathname.startsWith(prefix)
    )
      return real(input, init);
    const request = new Request(input, init);
    if (request.signal.aborted) throw abortError(request.signal);
    const aborted = new Promise<never>((_, reject) =>
      request.signal.addEventListener("abort", () =>
        reject(abortError(request.signal)),
      ),
    );
    return adopt(await Promise.race([host.fetch(request), aborted]));
  };
  target.fetch = shim;
  return shim;
}

/** Put the demo token where the UI looks for it, so it opens signed in. */
export function signIn(host: ErrtraqDemoHost): void {
  try {
    sessionStorage.setItem("errtraq.token", host.token);
    sessionStorage.removeItem("errtraq.token.expires");
  } catch {
    // The UI then shows its login page; the token is in the terminal's $ERRTRAQ_TOKEN.
  }
}
