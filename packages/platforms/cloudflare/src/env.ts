import {
  type AuthSettings,
  parseAuthSettings,
} from "@moriyoshi/errtraq-core/runtime";
import { publicApiOrigin } from "@moriyoshi/errtraq-http";
import {
  API_CORS_ORIGINS_ENV,
  AUTH_CONFIG_ENV,
  PROXY_HOSTNAMES_ENV,
  PUBLIC_API_URL_ENV,
  PUBLIC_INGEST_URL_ENV,
  RELEASE_URL_ENV,
} from "./stack.js";

/** The Workers `env` object: strings (variables, secrets) and host objects (D1, R2, Queue bindings). */
export type WorkerEnv = Readonly<Record<string, unknown>>;
/** The string bindings of `env`: what the deployed plan reads as the environment. */
export function stringEnvironment(
  env: WorkerEnv,
): Readonly<Record<string, string>> {
  return Object.fromEntries(
    Object.entries(env).filter(
      (entry): entry is [string, string] => typeof entry[1] === "string",
    ),
  );
}
/** The object bindings of `env`: resource bindings only the host can supply. */
export function resourceBindings(env: WorkerEnv): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(env).filter(
      ([, value]) => value !== null && typeof value === "object",
    ),
  );
}
/** Parse the platform-delivered ingest rate limit; missing uses the IngestService default. */
export function cloudflareRateLimit(
  value: string | undefined,
): number | null | undefined {
  if (value === undefined) return undefined;
  if (value === "disabled") return null;
  if (!/^[1-9][0-9]*$/.test(value) || !Number.isSafeInteger(Number(value)))
    throw new Error("Invalid ingest rate limit");
  return Number(value);
}
/** The operator-supplied public ingest URL; missing or empty means the key list has no `dsn`. */
export function cloudflareIngestUrl(
  value: string | undefined,
): string | undefined {
  if (value === undefined || value === "") return undefined;
  let url: URL | undefined;
  try {
    url = new URL(value);
  } catch {
    // reported below
  }
  if (url?.protocol !== "https:") throw new Error("Invalid public ingest URL");
  return value;
}
/** Parse the platform-delivered sign-in settings JSON; missing or empty means none (every request is refused). */
export function cloudflareAuthSettings(
  value: string | undefined,
): AuthSettings | undefined {
  if (value === undefined || value === "") return undefined;
  let raw: unknown;
  try {
    raw = JSON.parse(value);
  } catch {
    throw new Error("Invalid sign-in settings JSON");
  }
  return parseAuthSettings(raw);
}
/** The API CORS origins (a JSON array of exact origins); the API app validates each one. */
export function cloudflareApiCors(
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
/**
 * The hostnames the Cloudflare Access application covers (a JSON array of lowercase hostnames).
 * Missing or empty means none: with the `cloudflare-access` preset no request is then trusted to
 * have come through Access, so the assertion authenticates nobody (fail closed).
 */
export function cloudflareProxyHostnames(value: string | undefined): string[] {
  if (value === undefined || value === "") return [];
  let raw: unknown;
  try {
    raw = JSON.parse(value);
  } catch {
    throw new Error("Invalid proxy hostnames JSON");
  }
  if (
    !Array.isArray(raw) ||
    !raw.every(
      (item) =>
        typeof item === "string" && item !== "" && item === item.toLowerCase(),
    )
  )
    throw new Error(
      "Proxy hostnames must be an array of lowercase hostname strings",
    );
  return raw;
}
/** The settings only the API Worker receives; never derived from request headers. */
export function cloudflareApiOptions(env: Readonly<Record<string, string>>): {
  ingestUrl?: string;
  publicApiUrl?: string;
  releaseUrl?: string;
  auth?: AuthSettings;
  cors?: { origins: string[] };
  proxyHostnames?: string[];
} {
  const ingestUrl = cloudflareIngestUrl(env[PUBLIC_INGEST_URL_ENV]);
  const publicApiUrl = publicApiOrigin(env[PUBLIC_API_URL_ENV]);
  const releaseUrl = publicApiOrigin(env[RELEASE_URL_ENV]);
  const auth = cloudflareAuthSettings(env[AUTH_CONFIG_ENV]);
  const cors = cloudflareApiCors(env[API_CORS_ORIGINS_ENV]);
  const proxyHostnames = cloudflareProxyHostnames(env[PROXY_HOSTNAMES_ENV]);
  return {
    ...(ingestUrl ? { ingestUrl } : {}),
    ...(publicApiUrl ? { publicApiUrl } : {}),
    ...(releaseUrl ? { releaseUrl } : {}),
    ...(auth ? { auth } : {}),
    ...(cors ? { cors } : {}),
    ...(proxyHostnames.length ? { proxyHostnames } : {}),
  };
}
/** The settings of the release Worker: the sign-in settings only (no UI, no CORS, no proxy trust). */
export function cloudflareReleaseOptions(
  env: Readonly<Record<string, string>>,
): {
  auth?: AuthSettings;
} {
  const auth = cloudflareAuthSettings(env[AUTH_CONFIG_ENV]);
  return auth ? { auth } : {};
}
