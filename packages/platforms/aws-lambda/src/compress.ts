import { promisify } from "node:util";
import { brotliCompress, constants, gzip } from "node:zlib";
import { parseAcceptEncoding } from "@moriyoshi/errtraq-http";
import type { MiddlewareHandler } from "hono";

/** Smaller bodies are sent as they are: the saving is below the cost of the encoding and the header. */
export const COMPRESSION_THRESHOLD_BYTES = 1024;
/** Text and structured text, never an already compressed or opaque type. */
const COMPRESSIBLE_TYPE =
  /^\s*(?:text\/(?!event-stream(?:[;\s]|$))[^;\s]+|application\/(?:json|x-ndjson|ndjson|javascript|xml|x-www-form-urlencoded)|[^;\s]+?\+(?:json|xml|text)|image\/svg\+xml)(?:[;\s]|$)/i;
/** Set by the UI handler: it negotiates its own precompressed files, so its responses are left alone. */
const INTERNAL_UI_HEADER = "x-errtraq-internal-ui";
const NO_TRANSFORM = /(?:^|,)\s*no-transform\s*(?:,|$)/i;
const VARY_ACCEPT_ENCODING = /(?:^|,)\s*(?:accept-encoding|\*)\s*(?:,|$)/i;
const gzipAsync = promisify(gzip);
const brotliAsync = promisify(brotliCompress);

/**
 * Compress API responses on Lambda. Lambda buffers the whole response anyway (Hono's adapter reads
 * the body before it builds the JSON envelope), so this buffers too and never streams. It selects
 * `br` or `gzip` from `Accept-Encoding` with the negotiation the UI handler uses, and only for a
 * compressible type at or above the threshold. It leaves alone a response that already carries
 * `Content-Encoding`, a `206`, an empty body, `Cache-Control: no-transform`, and the
 * UI handler's own files. A compressed body that is not smaller is dropped. Eligible responses get
 * `Vary: Accept-Encoding`; a compressed one gets the encoding, the new `Content-Length`, and a weak
 * `ETag`. A `HEAD` request is answered with the headers a `GET` would carry (Hono removes the body
 * afterwards).
 *
 * Brotli runs at quality 4: the invocation is billed by duration, and quality 11 costs seconds on
 * a megabyte of JSON for a few percent.
 */
export function responseCompression(options?: {
  threshold?: number;
}): MiddlewareHandler {
  const threshold = options?.threshold ?? COMPRESSION_THRESHOLD_BYTES;
  return async (c, next) => {
    await next();
    const res = c.res;
    const type = res.headers.get("content-type");
    const cacheControl = res.headers.get("cache-control");
    if (
      !res.body ||
      res.status === 206 ||
      res.status === 204 ||
      res.status === 304 ||
      !type ||
      !COMPRESSIBLE_TYPE.test(type) ||
      res.headers.has("content-encoding") ||
      res.headers.has("transfer-encoding") ||
      res.headers.get(INTERNAL_UI_HEADER) === "1" ||
      (cacheControl && NO_TRANSFORM.test(cacheControl))
    )
      return;
    const body = new Uint8Array(await res.arrayBuffer());
    // The body is consumed, so the response is rebuilt in every case. Headers are changed on the
    // rebuilt response: Hono's `c.res` setter copies the previous headers over a new response's.
    const send = (
      payload: Uint8Array<ArrayBuffer>,
      change?: (headers: Headers) => void,
    ) => {
      c.res = new Response(payload, res);
      change?.(c.res.headers);
    };
    if (body.byteLength < threshold) return send(body);
    const addVary = (headers: Headers) => {
      const vary = headers.get("vary");
      if (!(vary && VARY_ACCEPT_ENCODING.test(vary)))
        headers.set(
          "vary",
          vary ? `${vary}, Accept-Encoding` : "Accept-Encoding",
        );
    };
    const { quality } = parseAcceptEncoding(c.req.header("accept-encoding"));
    const [brQuality, gzipQuality] = [quality("br"), quality("gzip")];
    const encoding =
      brQuality <= 0 && gzipQuality <= 0
        ? undefined
        : brQuality >= gzipQuality
          ? "br"
          : "gzip";
    if (!encoding) return send(body, addVary);
    const compressed: Uint8Array<ArrayBuffer> =
      encoding === "br"
        ? await brotliAsync(body, {
            params: { [constants.BROTLI_PARAM_QUALITY]: 4 },
          })
        : await gzipAsync(body);
    if (compressed.byteLength >= body.byteLength) return send(body, addVary);
    send(compressed, (headers) => {
      addVary(headers);
      headers.set("content-encoding", encoding);
      headers.set("content-length", String(compressed.byteLength));
      const etag = headers.get("etag");
      if (etag && !etag.startsWith("W/")) headers.set("etag", `W/${etag}`);
    });
  };
}
