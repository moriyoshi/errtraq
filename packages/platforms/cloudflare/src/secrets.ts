import type { SecretSource } from "@moriyoshi/errtraq-core";
import { SECRET_BINDING_NAME } from "./stack.js";

/** Errors never contain the identifier or the secret value. */
export class SecretReadError extends Error {
  override name = "SecretReadError";
  constructor(
    readonly providerCode?: string,
    readonly reason?: string,
  ) {
    super(`Unable to read Worker secret${reason ? `: ${reason}` : ""}`);
  }
}
/**
 * A `SecretSource` over the Worker's own secret bindings: the identifier (the erasure suppression
 * secret and the peppers in the stack's `subjectIndex`) is the name of a secret_text binding that
 * the operator set on the script. Nothing is fetched, cached or logged; a missing, empty or
 * non-string binding fails closed.
 */
export function createWorkerSecretSource(
  env: Readonly<Record<string, unknown>>,
): SecretSource {
  return {
    async read(identifier) {
      if (!SECRET_BINDING_NAME.test(identifier))
        throw new SecretReadError("InvalidIdentifier", "invalid binding name");
      const value = Object.hasOwn(env, identifier)
        ? env[identifier]
        : undefined;
      if (value === undefined)
        throw new SecretReadError("Missing", "binding is not set");
      if (typeof value !== "string")
        throw new SecretReadError("Missing", "binding is not a secret_text");
      if (value.length === 0)
        throw new SecretReadError("Missing", "binding is empty");
      return value;
    },
  };
}
