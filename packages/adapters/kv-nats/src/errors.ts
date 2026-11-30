import {
  KVAccessDeniedError,
  KVError,
  KVUnavailableError,
} from "@moriyoshi/errtraq-core/kv";
import {
  AuthorizationError,
  ClosedConnectionError,
  ConnectionError,
  DrainingConnectionError,
  NoRespondersError,
  PermissionViolationError,
  RequestError,
  TimeoutError,
  UserAuthenticationExpiredError,
} from "@nats-io/transport-node";
import { KvRevisionConflict } from "./transport.js";

/** The error and its causes (a failed JetStream request wraps its reason). */
function chain(error: unknown): unknown[] {
  const seen: unknown[] = [];
  let current: unknown = error;
  while (current !== undefined && !seen.includes(current) && seen.length < 8) {
    seen.push(current);
    current = current instanceof Error ? current.cause : undefined;
  }
  return seen;
}

/**
 * Map what the NATS client throws to the KV port's errors. A failure to reach the server (no
 * responders: JetStream is not serving the stream; timeouts; a closed or draining connection) is
 * `KVUnavailableError`, which a write marks ambiguous because the request may have been stored. An
 * authorization or permission violation is `KVAccessDeniedError`. The cause is attached; the
 * message never carries credentials.
 */
export function mapNatsError(error: unknown, write: boolean): Error {
  if (error instanceof KvRevisionConflict || error instanceof KVError)
    return error;
  const causes = chain(error);
  const attach = <T extends Error>(mapped: T): T => {
    Object.defineProperty(mapped, "cause", { value: error });
    return mapped;
  };
  if (
    causes.some(
      (cause) =>
        cause instanceof PermissionViolationError ||
        cause instanceof AuthorizationError ||
        cause instanceof UserAuthenticationExpiredError,
    )
  )
    return attach(new KVAccessDeniedError("NATS access denied"));
  if (
    causes.some(
      (cause) =>
        cause instanceof NoRespondersError ||
        cause instanceof TimeoutError ||
        cause instanceof ConnectionError ||
        cause instanceof ClosedConnectionError ||
        cause instanceof DrainingConnectionError ||
        cause instanceof RequestError,
    )
  )
    return attach(new KVUnavailableError("NATS unavailable", undefined, write));
  if (error instanceof Error && /maximum payload exceeded/i.test(error.message))
    return attach(new KVError("NATS KV value exceeds the server max_payload"));
  return error instanceof Error
    ? error
    : new KVError(String(error), undefined, write);
}
