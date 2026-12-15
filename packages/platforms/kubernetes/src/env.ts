import {
  type AuthSettings,
  parseAuthSettings,
  UI_SHELL_ENV,
} from "@moriyoshi/errtraq-core/runtime";
import { publicApiOrigin, type UiHandler } from "@moriyoshi/errtraq-http";
import {
  API_CORS_ORIGINS_ENV,
  AUTH_CONFIG_ENV,
  DEFAULT_PORT,
  PROXY_SECRET_REFERENCE,
  PUBLIC_API_URL_ENV,
  PUBLIC_INGEST_URL_ENV,
  RELEASE_URL_ENV,
  UI_DIR_ENV,
} from "./stack.js";
import { createDirectoryUiHandler } from "./ui-files.js";

export type Environment = Readonly<Record<string, string | undefined>>;
/**
 * Parse the sign-in settings JSON; missing or empty means none. The shared secret of unsigned
 * identity headers is delivered as `env:<NAME>` and read from that environment variable (a
 * `secretKeyRef`); anything else, or a missing value, fails start-up rather than trusting headers
 * without a secret.
 */
export function kubernetesAuthSettings(
  value: string | undefined,
  environment: Environment = {},
): AuthSettings | undefined {
  if (value === undefined || value === "") return undefined;
  let raw: unknown;
  try {
    raw = JSON.parse(value);
  } catch {
    throw new Error("Invalid sign-in settings JSON");
  }
  const proxy = (raw as { proxy?: unknown } | null)?.proxy;
  if (
    proxy &&
    typeof proxy === "object" &&
    (proxy as { kind?: unknown }).kind === "unsigned"
  ) {
    const reference = PROXY_SECRET_REFERENCE.exec(
      String((proxy as { secret?: unknown }).secret),
    );
    const secret = reference ? environment[reference[1] as string] : undefined;
    if (!secret)
      throw new Error(
        "The shared secret of the unsigned identity headers is not delivered to this pod",
      );
    raw = { ...(raw as object), proxy: { ...proxy, secret } };
  }
  return parseAuthSettings(raw);
}
/** The operator-supplied public ingest URL; missing or empty means the key list has no `dsn`. */
export function kubernetesIngestUrl(
  value: string | undefined,
): string | undefined {
  if (value === undefined || value === "") return undefined;
  let url: URL | undefined;
  try {
    url = new URL(value);
  } catch {
    // reported below
  }
  if (!url || !["http:", "https:"].includes(url.protocol))
    throw new Error("Invalid public ingest URL");
  return value;
}
/** The API CORS origins (a JSON array of exact origins); the API app validates each one. */
export function kubernetesApiCors(
  value: string | undefined,
): { origins: string[] } | undefined {
  if (value === undefined || value === "") return undefined;
  let raw: unknown;
  try {
    raw = JSON.parse(value);
  } catch {
    throw new Error("Invalid API CORS origins JSON");
  }
  if (
    !Array.isArray(raw) ||
    raw.length === 0 ||
    !raw.every((item) => typeof item === "string")
  )
    throw new Error("API CORS origins must be a non-empty array of strings");
  return { origins: raw };
}
/** The ingest rate limit; `disabled` turns it off, missing keeps the service default. */
export function kubernetesRateLimit(
  value: string | undefined,
): number | null | undefined {
  if (value === undefined) return undefined;
  if (value === "disabled") return null;
  if (!/^[1-9][0-9]*$/.test(value) || !Number.isSafeInteger(Number(value)))
    throw new Error("Invalid ingest rate limit");
  return Number(value);
}
/** A TCP port from the environment; never defaulted to something the operator did not choose silently. */
export function port(
  environment: Environment,
  name: string,
  fallback: number,
): number {
  const raw = environment[name];
  const value = raw === undefined || raw === "" ? fallback : Number(raw);
  if (!Number.isInteger(value) || value < 1 || value > 65535)
    throw new Error(`Invalid ${name}`);
  return value;
}
export const listenPort = (environment: Environment) =>
  port(environment, "ERRTRAQ_PORT", DEFAULT_PORT);
export const healthPort = (environment: Environment) =>
  port(environment, "ERRTRAQ_HEALTH_PORT", DEFAULT_PORT + 1);
/** The settings only the API workload receives. Missing variables mean the feature is off. */
export async function kubernetesApiOptions(environment: Environment): Promise<{
  ingestUrl?: string;
  publicApiUrl?: string;
  releaseUrl?: string;
  auth?: AuthSettings;
  cors?: { origins: string[] };
  ui?: UiHandler;
}> {
  const ingestUrl = kubernetesIngestUrl(environment[PUBLIC_INGEST_URL_ENV]);
  const publicApiUrl = publicApiOrigin(environment[PUBLIC_API_URL_ENV]);
  const releaseUrl = publicApiOrigin(environment[RELEASE_URL_ENV]);
  const auth = kubernetesAuthSettings(
    environment[AUTH_CONFIG_ENV],
    environment,
  );
  const cors = kubernetesApiCors(environment[API_CORS_ORIGINS_ENV]);
  const uiDirectory = environment[UI_DIR_ENV];
  return {
    ...(ingestUrl ? { ingestUrl } : {}),
    ...(publicApiUrl ? { publicApiUrl } : {}),
    ...(releaseUrl ? { releaseUrl } : {}),
    ...(auth ? { auth } : {}),
    ...(cors ? { cors } : {}),
    ...(uiDirectory
      ? {
          ui: await createDirectoryUiHandler(
            uiDirectory,
            environment[UI_SHELL_ENV],
          ),
        }
      : {}),
  };
}
