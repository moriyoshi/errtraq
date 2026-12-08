import { AwsRequestError, awsRequest } from "@moriyoshi/errtraq-aws-signing";
import type { SecretSource } from "@moriyoshi/errtraq-core";
import { SECRET_ARN } from "./secret-reference.js";

/**
 * Errors never contain the identifier, provider response, or secret value. `reason` is a fixed
 * phrase (plus the HTTP status and a well-formed provider error code) so an operator can tell why.
 */
export class SecretReadError extends Error {
  override name = "SecretReadError";
  constructor(
    readonly providerCode?: string,
    readonly retryable = false,
    readonly reason?: string,
  ) {
    super(
      `Unable to read secret from AWS Secrets Manager${reason ? `: ${reason}` : ""}`,
    );
  }
}
const CODE = /^[A-Za-z0-9_.-]{1,64}$/;
function requestReason(error: AwsRequestError): string {
  if (error.code === "Timeout") return "request timed out";
  if (error.code === "NetworkError") return "network failure";
  const parts: string[] = [];
  if (error.status !== undefined) parts.push(`HTTP status ${error.status}`);
  if (error.code && CODE.test(error.code)) parts.push(`code ${error.code}`);
  if (parts.length) return parts.join(", ");
  return error.ambiguous ? "request timed out or failed" : "network failure";
}
export interface SecretsManagerOptions {
  environment: Readonly<Record<string, string | undefined>>;
  ttlMs?: number;
  now?: () => number;
  fetch?: typeof fetch;
  endpoint?: string;
}
/** Cache is per source instance, normally one instance per Lambda execution environment. */
export function createSecretsManagerSource(
  options: SecretsManagerOptions,
): SecretSource {
  const ttl = options.ttlMs ?? 300_000;
  if (!Number.isSafeInteger(ttl) || ttl < 0)
    throw new RangeError("Invalid secret cache TTL");
  const now = options.now ?? Date.now;
  const cache = new Map<string, { value: string; expiresAt: number }>();
  const pending = new Map<string, Promise<string>>();
  return {
    async read(identifier) {
      if (!SECRET_ARN.test(identifier))
        throw new SecretReadError(
          "InvalidIdentifier",
          false,
          "invalid secret identifier",
        );
      const old = cache.get(identifier);
      if (old && old.expiresAt > now()) return old.value;
      const inflight = pending.get(identifier);
      if (inflight) return inflight;
      const task = (async () => {
        try {
          const region = identifier.split(":")[3];
          if (!region)
            throw new SecretReadError(
              "InvalidIdentifier",
              false,
              "invalid secret identifier",
            );
          const endpoint =
            options.endpoint ??
            `https://secretsmanager.${region}.${region.startsWith("cn-") ? "amazonaws.com.cn" : "amazonaws.com"}/`;
          const response = await awsRequest({
            service: "secretsmanager",
            region,
            url: endpoint,
            method: "POST",
            protocol: "json",
            headers: {
              "content-type": "application/x-amz-json-1.1",
              "x-amz-target": "secretsmanager.GetSecretValue",
            },
            body: JSON.stringify({ SecretId: identifier }),
            credentials: () => ({
              accessKeyId: options.environment.AWS_ACCESS_KEY_ID ?? "",
              secretAccessKey: options.environment.AWS_SECRET_ACCESS_KEY ?? "",
              sessionToken: options.environment.AWS_SESSION_TOKEN,
            }),
            fetch: options.fetch,
          });
          const result: unknown = await response.json().catch(() => {
            throw new SecretReadError(
              "InvalidResponse",
              false,
              "response is not valid JSON",
            );
          });
          if (!result || typeof result !== "object")
            throw new SecretReadError(
              "InvalidResponse",
              false,
              "response is not a JSON object",
            );
          let value: string;
          if (
            "SecretString" in result &&
            typeof result.SecretString === "string"
          )
            value = result.SecretString;
          else if (
            "SecretBinary" in result &&
            typeof result.SecretBinary === "string" &&
            /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(
              result.SecretBinary,
            )
          )
            try {
              value = new TextDecoder("utf-8", { fatal: true }).decode(
                Uint8Array.from(atob(result.SecretBinary), (x) =>
                  x.charCodeAt(0),
                ),
              );
            } catch {
              throw new SecretReadError(
                "InvalidResponse",
                false,
                "invalid UTF-8 payload",
              );
            }
          else
            throw new SecretReadError(
              "InvalidResponse",
              false,
              "missing payload",
            );
          cache.set(identifier, { value, expiresAt: now() + ttl });
          return value;
        } catch (error) {
          if (error instanceof SecretReadError) throw error;
          if (error instanceof AwsRequestError)
            throw new SecretReadError(
              error.code,
              error.retryable,
              requestReason(error),
            );
          throw new SecretReadError(
            "InvalidResponse",
            false,
            "unexpected failure",
          );
        }
      })();
      pending.set(identifier, task);
      try {
        return await task;
      } finally {
        pending.delete(identifier);
      }
    },
  };
}
