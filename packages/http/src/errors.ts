import {
  KVUnavailableError,
  type Logger,
  redactLogText,
} from "@moriyoshi/errtraq-core/runtime";

/** Log an unexpected failure without request bodies or known authentication credentials. */
export function logUnexpected(
  logger: Pick<Logger, "error"> | undefined,
  error: unknown,
  request: Request,
): string {
  const requestId = crypto.randomUUID();
  const url = new URL(request.url);
  const credentials = [
    request.headers.get("authorization")?.replace(/^Bearer\s+/i, ""),
    request.headers
      .get("x-sentry-auth")
      ?.match(/sentry_key\s*=\s*([^,\s]+)/i)?.[1],
    url.searchParams.get("sentry_key"),
    url.username,
  ].filter((value): value is string => !!value);
  const message = redactLogText(
    error instanceof Error ? error.message : String(error),
    credentials,
  );
  const stack =
    error instanceof Error && error.stack
      ? redactLogText(error.stack, credentials)
      : undefined;
  const fields = { requestId, message, ...(stack ? { stack } : {}) };
  if (logger) logger.error("HTTP request failed", fields);
  else console.error("HTTP request failed", fields);
  return requestId;
}

/** Seconds a client should wait before retrying after a transient KV outage. */
export const KV_UNAVAILABLE_RETRY_AFTER_SEC = 1;

/** True when the request failed because the KV backend is transiently unavailable (retryable). */
export function isKVUnavailable(error: unknown): boolean {
  return error instanceof KVUnavailableError;
}
