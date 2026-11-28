import type { MiddlewareHandler } from "hono";

/** The `ASSETS` binding of a Worker with static assets (a `Fetcher`). */
export interface AssetsBinding {
  fetch(request: Request): Promise<Response>;
}
export function isAssetsBinding(value: unknown): value is AssetsBinding {
  return (
    !!value &&
    typeof value === "object" &&
    typeof (value as { fetch?: unknown }).fetch === "function"
  );
}
/** Paths that belong to the Worker, never to the single-page app. */
function isWorkerPath(pathname: string): boolean {
  return (
    pathname === "/api" ||
    pathname.startsWith("/api/") ||
    pathname.startsWith("/_errtraq/")
  );
}
/**
 * Answer a request that matched no static file with the shell (`index.html`) when it is a
 * navigation: a GET (or HEAD) whose `Accept` includes `text/html` and whose path is not an API or
 * internal route. Everything else falls through (to a 404), so a missing script or stylesheet is
 * never HTML. The same `Accept` rule runs in `packages/http/src/static-ui.ts` and in the CloudFront
 * Function of `infra/modules/aws/static-site/spa-rewrite.js`; change them together.
 * `/` is fetched rather than `/index.html`, which the assets redirect to `/`.
 */
export function uiShell(assets: AssetsBinding): MiddlewareHandler {
  return async (c, next) => {
    const request = c.req.raw;
    if (request.method !== "GET" && request.method !== "HEAD") return next();
    const url = new URL(request.url);
    let path: string;
    try {
      path = decodeURIComponent(url.pathname);
    } catch {
      return next();
    }
    if (isWorkerPath(url.pathname) || isWorkerPath(path)) return next();
    if (
      !(request.headers.get("accept") ?? "").toLowerCase().includes("text/html")
    )
      return next();
    const validators = new Headers({ accept: "text/html" });
    const etag = request.headers.get("if-none-match");
    if (etag) validators.set("if-none-match", etag);
    const shell = await assets.fetch(
      new Request(new URL("/", url).href, {
        method: request.method,
        headers: validators,
        redirect: "manual",
      }),
    );
    // A missing shell (an upload without index.html) is a plain 404, never an error page.
    return shell.status === 200 || shell.status === 304 ? shell : next();
  };
}
