/** A file the UI host can serve. */
export interface UiFile {
  body: Uint8Array<ArrayBuffer>;
  size: number;
}
/**
 * Where the built UI comes from. `path` is a relative POSIX path without a leading slash
 * (`assets/index-abc.js`) whose segments never start with a dot and never contain NUL or
 * backslashes. The reader still owns keeping the path inside its root (symbolic links, case
 * folding): it returns `undefined` for anything it will not serve.
 */
export interface UiFileReader {
  read(path: string): Promise<UiFile | undefined>;
}
/** The response for a request, or `undefined` when the UI does not serve this path. */
export type UiHandler = (request: Request) => Promise<Response | undefined>;

const TYPES: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".wasm": "application/wasm",
};
/** Hashed build output: the file name changes with the content, so it never needs revalidation. */
const IMMUTABLE = "public, max-age=31536000, immutable";
/** Sent with every HTML response; the page's own `<meta>` CSP cannot carry `frame-ancestors`. */
const HTML_HEADERS = {
  "Referrer-Policy": "no-referrer",
  "Content-Security-Policy": "frame-ancestors 'none'",
} as const;

function contentType(path: string): string {
  const name = path.slice(path.lastIndexOf("/") + 1);
  const dot = name.lastIndexOf(".");
  return (
    (dot < 0 ? undefined : TYPES[name.slice(dot).toLowerCase()]) ??
    "application/octet-stream"
  );
}
/**
 * Serve built UI assets: real files as they are, and any other `GET` that is not an API path and
 * accepts `text/html` as `index.html` (single-page-app routes). `/api/**` never falls back, so an
 * unknown API route keeps its own 404. Dot segments, NUL and backslashes are refused here; the
 * reader refuses what resolves outside its root.
 */
export function createUiHandler(
  reader: UiFileReader,
  options: { gzip?: boolean } = {},
): UiHandler {
  async function respond(
    request: Request,
    path: string,
    cacheControl: string,
  ): Promise<Response | undefined> {
    const file = await reader.read(path);
    if (!file) return undefined;
    const type = contentType(path);
    const headers = new Headers({
      "Content-Type": type,
      "Cache-Control": cacheControl,
      "X-Content-Type-Options": "nosniff",
      ...(type.startsWith("text/html") ? HTML_HEADERS : {}),
    });
    const compressible =
      /^(text\/|application\/(json|javascript|manifest\+json)|image\/svg\+xml)/.test(
        type,
      );
    if (options.gzip && compressible && file.size >= 1024)
      headers.set("Vary", "Accept-Encoding");
    if (path === "index.html") {
      const digest = new Uint8Array(
        await crypto.subtle.digest("SHA-256", file.body),
      );
      const etag = `"${Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join("")}"`;
      headers.set("ETag", `W/${etag}`);
      if (
        (request.headers.get("if-none-match") ?? "")
          .split(",")
          .some(
            (v) => v.trim().replace(/^W\//, "") === etag || v.trim() === "*",
          )
      )
        return new Response(null, { status: 304, headers });
    }
    let body: Uint8Array<ArrayBuffer> = file.body;
    if (options.gzip && compressible && file.size >= 1024) {
      const encodings = (request.headers.get("accept-encoding") ?? "")
        .split(",")
        .map((v) => v.trim().toLowerCase());
      const gzip =
        encodings.find((v) => v.split(";")[0]?.trim() === "gzip") ??
        encodings.find((v) => v.split(";")[0]?.trim() === "*");
      if (gzip && !/;\s*q\s*=\s*0(?:\.0*)?(?:\s*;|\s*$)/.test(gzip)) {
        const stream = new Blob([file.body])
          .stream()
          .pipeThrough(new CompressionStream("gzip"));
        body = new Uint8Array(await new Response(stream).arrayBuffer());
        headers.set("Content-Encoding", "gzip");
      }
    }
    headers.set("Content-Length", String(body.byteLength));
    return new Response(request.method === "HEAD" ? null : body, { headers });
  }
  const index = (request: Request) =>
    respond(request, "index.html", "no-cache");
  return async (request) => {
    if (request.method !== "GET" && request.method !== "HEAD") return undefined;
    const raw = new URL(request.url).pathname;
    if (raw === "/api" || raw.startsWith("/api/")) return undefined;
    let path: string;
    try {
      path = decodeURIComponent(raw);
    } catch {
      return undefined;
    }
    if (path === "/api" || path.startsWith("/api/")) return undefined;
    if (path.includes("\0") || path.includes("\\")) return undefined;
    const segments = path.split("/").filter((segment) => segment !== "");
    if (segments.some((segment) => segment.startsWith("."))) return undefined;
    if (segments.length === 0) return index(request);
    if (segments.length === 1 && segments[0] === "index.html")
      return index(request);
    const found = await respond(
      request,
      segments.join("/"),
      segments[0] === "assets" ? IMMUTABLE : "no-cache",
    );
    if (found) return found;
    // A missing file is an SPA route only for a navigation, never for a script or stylesheet.
    // The CloudFront Function of infra/modules/aws/static-site/spa-rewrite.js applies this same
    // Accept rule (and a test pins it there); change both together.
    if (
      (request.headers.get("accept") ?? "").toLowerCase().includes("text/html")
    )
      return index(request);
    return undefined;
  };
}
