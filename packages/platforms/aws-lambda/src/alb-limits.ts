// Limits of an Application Load Balancer Lambda target. Free of imports: the stack helpers (stack.ts) use it.
/**
 * Application Load Balancer exposure (ALB-a). A Lambda target receives at most 1 MB of request
 * body and may return a response JSON of at most 1 MB ("Lambda functions as targets",
 * https://docs.aws.amazon.com/elasticloadbalancing/latest/application/lambda-functions.html).
 * The documentation does not say what the ALB does with a larger response, and it does not say
 * whether "MB" means 10^6 or 2^20 bytes, so the guard plans for the smaller one.
 */
export const ALB_RESPONSE_LIMIT_BYTES = 1_000_000;
/** Headroom for the JSON envelope (status, headers) that wraps a base64 body. */
export const ALB_ENVELOPE_HEADROOM_BYTES = 16_384;
/**
 * The largest UI file the API function can serve: under 4 MB for a function URL (`alb` absent),
 * and, behind an ALB, whatever still fits the 1 MB response envelope once base64-encoded
 * (three bytes become four).
 */
export function uiFileLimitBytes(config: { alb?: unknown }): number {
  return config.alb === undefined
    ? 4_000_000
    : Math.floor((ALB_RESPONSE_LIMIT_BYTES - ALB_ENVELOPE_HEADROOM_BYTES) / 4) *
        3;
}
