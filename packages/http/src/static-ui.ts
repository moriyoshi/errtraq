/** A file the UI host can serve. */
export interface UiFile {
  body: Uint8Array<ArrayBuffer>;
  size: number;
  contentHash?: string;
}
/**
 * Where the built UI comes from. `path` is a relative POSIX path without a leading slash
 * (`assets/index-abc.js`) whose segments never start with a dot and never contain NUL or
 * backslashes. The reader still owns keeping the path inside its root (symbolic links, case
 * folding): it returns `undefined` for anything it will not serve.
 */
export interface UiFileReader {
  read(path: string, encoding?: "br" | "gzip"): Promise<UiFile | undefined>;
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
 * Parse an `Accept-Encoding` header: `quality(coding)` is the q-value of a content coding (its
 * explicit entry, else `*`, else 0; an absent header accepts nothing, so a response stays
 * identity), and `identityQuality` that of the identity coding (acceptable unless `identity;q=0`
 * or `*;q=0` without an explicit identity). Shared by the UI handler and the Lambda platform's
 * response compression.
 */
export function parseAcceptEncoding(header: string | null | undefined): {
  quality(coding: string): number;
  identityQuality: number;
} {
  const accepted = new Map<string, number>();
  for (const item of (header ?? "").split(",")) {
    const [rawCoding, ...parameters] = item.trim().toLowerCase().split(";");
    const coding = rawCoding?.trim();
    if (!coding) continue;
    let q = 1;
    for (const parameter of parameters) {
      const match = /^\s*q\s*=\s*(0(?:\.\d{0,3})?|1(?:\.0{0,3})?)\s*$/.exec(
        parameter,
      );
      if (/^\s*q\s*=/.test(parameter)) q = match ? Number(match[1]) : 0;
    }
    accepted.set(coding, q);
  }
  return {
    quality: (coding) => accepted.get(coding) ?? accepted.get("*") ?? 0,
    identityQuality:
      accepted.get("identity") ?? (accepted.get("*") === 0 ? 0 : 1),
  };
}
/**
 * The reader with `index.html` replaced by a rendered shell (identity only: the precompressed
 * variants on disk are of the unrendered file).
 */
function withShell(reader: UiFileReader, shell: string): UiFileReader {
  const body = new TextEncoder().encode(shell) as Uint8Array<ArrayBuffer>;
  return {
    read: (path, encoding) =>
      path === "index.html"
        ? Promise.resolve(
            encoding ? undefined : { body, size: body.byteLength },
          )
        : reader.read(path, encoding),
  };
}

/**
 * Serve built UI assets: real files as they are, and any other `GET` that is not an API path and
 * accepts `text/html` as `index.html` (single-page-app routes). `/api/**` never falls back, so an
 * unknown API route keeps its own 404. Dot segments, NUL and backslashes are refused here; the
 * reader refuses what resolves outside its root. `shell` is the rendered `index.html` (see
 * `renderUiShell` in core), sent as it is in place of the file.
 */
export function createUiHandler(
  source: UiFileReader,
  options: { shell?: string } = {},
): UiHandler {
  const reader =
    options.shell === undefined ? source : withShell(source, options.shell);
  async function respond(
    request: Request,
    path: string,
    cacheControl: string,
  ): Promise<Response | undefined> {
    const identity = await reader.read(path);
    if (!identity) return undefined;
    const type = contentType(path);
    const compressible =
      /^(text\/|application\/(json|javascript|manifest\+json)|image\/svg\+xml)/.test(
        type,
      );
    const headers = new Headers({
      "Content-Type": type,
      "Cache-Control": cacheControl,
      "X-Content-Type-Options": "nosniff",
      ...(type.startsWith("text/html") ? HTML_HEADERS : {}),
      ...(compressible ? { Vary: "Accept-Encoding" } : {}),
    });
    const { quality, identityQuality } = parseAcceptEncoding(
      request.headers.get("accept-encoding"),
    );
    let file = identity;
    let selected: "br" | "gzip" | undefined;
    if (compressible) {
      for (const encoding of ["br", "gzip"] as const) {
        if (quality(encoding) <= 0) continue;
        const candidate = await reader.read(path, encoding);
        if (candidate) {
          file = candidate;
          selected = encoding;
          break;
        }
      }
    }
    if (!selected && identityQuality === 0)
      return new Response(null, { status: 406, headers });
    if (selected) headers.set("Content-Encoding", selected);
    let hash = file.contentHash;
    if (!hash) {
      const digest = new Uint8Array(
        await crypto.subtle.digest("SHA-256", file.body),
      );
      hash = Array.from(digest, (byte) =>
        byte.toString(16).padStart(2, "0"),
      ).join("");
    }
    const etag = `"${hash}"`;
    headers.set("ETag", etag);
    headers.set("Content-Length", String(file.size));
    if (
      (request.headers.get("if-none-match") ?? "")
        .split(",")
        .some(
          (value) =>
            value.trim().replace(/^W\//, "") === etag || value.trim() === "*",
        )
    )
      return new Response(null, { status: 304, headers });
    return new Response(request.method === "HEAD" ? null : file.body, {
      headers,
    });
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
    const found = /\.(?:br|gz)$/i.test(segments.at(-1) ?? "")
      ? undefined
      : await respond(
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
