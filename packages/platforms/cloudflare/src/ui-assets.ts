import type { MiddlewareHandler } from "hono";

/** Paths that belong to the Worker, never to the single-page app. */
function isWorkerPath(pathname: string): boolean {
  return (
    pathname === "/api" ||
    pathname.startsWith("/api/") ||
    pathname.startsWith("/_errtraq/")
  );
}
/**
 * Answer `/`, `/index.html` and every navigation that matched no static file (a GET or HEAD whose
 * `Accept` includes `text/html` and whose path is not an API or internal route) with the shell:
 * the rendered `index.html` the deployment delivered (ERRTRAQ_UI_SHELL), sent as it is. Everything
 * else falls through (to a 404), so a missing script or stylesheet is never HTML. The same `Accept`
 * rule runs in `packages/http/src/static-ui.ts` and in the CloudFront Function of
 * `infra/modules/aws/static-site/spa-rewrite.js`; change them together.
 */
export function uiShell(shell: string): MiddlewareHandler {
  const body = new TextEncoder().encode(shell);
  let etag: Promise<string> | undefined;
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
      path !== "/" &&
      path !== "/index.html" &&
      !(request.headers.get("accept") ?? "").toLowerCase().includes("text/html")
    )
      return next();
    etag ??= crypto.subtle
      .digest("SHA-256", body)
      .then(
        (digest) =>
          `"${Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("")}"`,
      );
    const tag = await etag;
    const headers = new Headers({
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-cache",
      ETag: tag,
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
      "Content-Security-Policy": "frame-ancestors 'none'",
    });
    if (
      (request.headers.get("if-none-match") ?? "")
        .split(",")
        .some((value) => value.trim().replace(/^W\//, "") === tag)
    )
      return new Response(null, { status: 304, headers });
    headers.set("Content-Length", String(body.byteLength));
    return new Response(request.method === "HEAD" ? null : body, { headers });
  };
}
