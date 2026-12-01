// Limits of an Application Load Balancer Lambda target. Free of imports: the stack helpers (stack.ts) use it.
/**
 * Application Load Balancer exposure (ALB-a). A Lambda target receives at most 1 MB of request
 * body and may return a response JSON of at most 1 MB ("Lambda functions as targets",
 * https://docs.aws.amazon.com/elasticloadbalancing/latest/application/lambda-functions.html).
 * A real load balancer (ALB-b run 1, 2026-12-01) passed responses whose whole JSON envelope was
 * 1,010,000 bytes and answered a bare 502 for 1,060,000, so the unit is 2^20 (1,048,576 bytes),
 * not 10^6. The guard stays at 1,000,000: it is below the largest size proven to pass, the exact
 * boundary between 1,010,000 and 1,060,000 was not measured, and the gain of raising it would be
 * under 5%.
 */
export const ALB_RESPONSE_LIMIT_BYTES = 1_000_000;
/** Headroom for the JSON envelope (status, headers) that wraps a base64 body. */
export const ALB_ENVELOPE_HEADROOM_BYTES = 16_384;
/**
 * The largest UI file the API function can serve: under 4 MB for a function URL (`alb` absent),
 * and, behind an ALB, whatever still fits the response limit once base64-encoded
 * (three bytes become four).
 */
export function uiFileLimitBytes(config: { alb?: unknown }): number {
  return config.alb === undefined
    ? 4_000_000
    : Math.floor((ALB_RESPONSE_LIMIT_BYTES - ALB_ENVELOPE_HEADROOM_BYTES) / 4) *
        3;
}
