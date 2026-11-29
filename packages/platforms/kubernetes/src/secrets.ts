import { readFile } from "node:fs/promises";
import type { SecretSource } from "@moriyoshi/errtraq-core/runtime";
import { SECRETS_MOUNT_DIRECTORY } from "./stack.js";

/** Errors never contain the identifier or the value. */
export class SecretReadError extends Error {
  override name = "SecretReadError";
  constructor() {
    super("Unable to read secret");
  }
}
const IDENTIFIER = /^[A-Z][A-Z0-9_]{0,62}$/;
/**
 * Secrets arrive as environment variables from `secretKeyRef` (the identifier is the variable
 * name), or as files mounted under a directory (a PEM key, where an env var is poor). There is no
 * Kubernetes API access: the pod has no token and no RBAC.
 */
export function createEnvSecretSource(
  environment: Readonly<Record<string, string | undefined>>,
  directory: string | undefined = environment.ERRTRAQ_SECRETS_DIR,
): SecretSource {
  return {
    async read(identifier) {
      if (!IDENTIFIER.test(identifier)) throw new SecretReadError();
      const value = environment[identifier];
      if (value !== undefined && value !== "") return value;
      if (directory !== undefined) {
        try {
          const text = await readFile(`${directory}/${identifier}`, "utf8");
          if (text !== "") return text;
        } catch {
          // fall through to the uniform failure
        }
      }
      throw new SecretReadError();
    },
  };
}
export { SECRETS_MOUNT_DIRECTORY };
