import type { Logger } from "@moriyoshi/errtraq-core/runtime";
import {
  ALB_ENVELOPE_HEADROOM_BYTES,
  ALB_RESPONSE_LIMIT_BYTES,
} from "./alb-limits.js";

export { ALB_RESPONSE_LIMIT_BYTES, uiFileLimitBytes } from "./alb-limits.js";

/** A load balancer event: its request context names the `elb` (the target group) it came through. */
export function isAlbEvent(event: unknown): boolean {
  const context = (event as { requestContext?: unknown } | null)
    ?.requestContext;
  return (
    !!context && typeof context === "object" && Object.hasOwn(context, "elb")
  );
}

/** What Hono's Lambda adapter returns for a function URL, API Gateway or load balancer event. */
export interface HttpResult {
  statusCode: number;
  statusDescription?: string;
  body?: string;
  isBase64Encoded?: boolean;
  headers?: Record<string, string>;
  multiValueHeaders?: Record<string, string[]>;
  cookies?: string[];
}
/** Set by the UI handler on files the platform must base64-encode; removed before the response leaves. */
const INTERNAL_UI_HEADER = "x-errtraq-internal-ui";

function takeUiMarker(result: HttpResult): boolean {
  let marked = false;
  if (result.headers?.[INTERNAL_UI_HEADER] === "1") marked = true;
  if (result.headers) delete result.headers[INTERNAL_UI_HEADER];
  if (result.multiValueHeaders?.[INTERNAL_UI_HEADER]?.[0] === "1")
    marked = true;
  if (result.multiValueHeaders)
    delete result.multiValueHeaders[INTERNAL_UI_HEADER];
  return marked;
}

/**
 * The last step of an HTTP invocation. Lambda buffers a JSON envelope: uncompressed text
 * containing quotes or control characters can expand past the limit when JSON-escaped even below
 * our UI file limit. Base64 bounds expansion and preserves bytes, so a UI file is base64-encoded
 * here (gzip and binary responses are already encoded by Hono). The marker header is removed from
 * either header shape: a load balancer target group with multi-value headers answers in
 * `multiValueHeaders`.
 *
 * For a load balancer event a response whose JSON envelope would exceed
 * {@link ALB_RESPONSE_LIMIT_BYTES} becomes a logged 502 with a JSON body that says why, instead of
 * whatever the load balancer does with an oversized response.
 */
export function finalizeHttpResult(
  result: HttpResult,
  event: unknown,
  log: Logger,
): HttpResult {
  if (takeUiMarker(result) && !result.isBase64Encoded && result.body) {
    result.body = Buffer.from(result.body, "utf8").toString("base64");
    result.isBase64Encoded = true;
  }
  if (!isAlbEvent(event)) return result;
  const length = result.body?.length ?? 0;
  // A character takes at most six JSON characters (\u00XX), so a small body cannot reach the limit.
  if (length * 6 + ALB_ENVELOPE_HEADROOM_BYTES < ALB_RESPONSE_LIMIT_BYTES)
    return result;
  const bytes = new TextEncoder().encode(JSON.stringify(result)).byteLength;
  if (bytes <= ALB_RESPONSE_LIMIT_BYTES) return result;
  const request = event as { httpMethod?: unknown; path?: unknown };
  log.error("Response exceeds the load balancer limit", {
    method: typeof request.httpMethod === "string" ? request.httpMethod : "",
    path: typeof request.path === "string" ? request.path : "",
    status: result.statusCode,
    bytes,
    limit: ALB_RESPONSE_LIMIT_BYTES,
  });
  const body = JSON.stringify({
    error: "response_too_large",
    message:
      "The response is larger than the 1 MiB an Application Load Balancer accepts from a Lambda target. Narrow the request (a page size, a time range) or use the API function URL, which allows 6 MB.",
    limit: ALB_RESPONSE_LIMIT_BYTES,
  });
  const multi = (event as { multiValueHeaders?: unknown }).multiValueHeaders;
  return {
    statusCode: 502,
    statusDescription: "502 Bad Gateway",
    isBase64Encoded: false,
    body,
    ...(multi
      ? { multiValueHeaders: { "content-type": ["application/json"] } }
      : { headers: { "content-type": "application/json" } }),
  };
}
