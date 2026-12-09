import {
  type AuthSettings,
  parseAuthSettings,
  UI_SHELL_ENV,
} from "@moriyoshi/errtraq-core/runtime";
import { publicApiOrigin, type UiHandler } from "@moriyoshi/errtraq-http";
import {
  API_CORS_ORIGINS_ENV,
  AUTH_CONFIG_ENV,
  PUBLIC_API_URL_ENV,
  PUBLIC_INGEST_URL_ENV,
  RELEASE_URL_ENV,
  UI_DIR_ENV,
} from "./stack.js";
import { createDirectoryUiHandler } from "./ui-files.js";

type Environment = Readonly<Record<string, string | undefined>>;
/** Parse the platform-delivered sign-in settings JSON; missing or empty means none. */
export function cloudRunAuthSettings(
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
/** The operator-supplied public ingest URL; missing or empty means the key list has no `dsn`. */
export function cloudRunIngestUrl(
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
export function cloudRunApiCors(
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
 * The settings only the API service (and the release service, for sign-in) receives: public URLs,
 * the release origin, sign-in, CORS and the UI directory of the image. Missing variables mean the feature is off. Never derived from request headers.
 */
export async function cloudRunApiOptions(environment: Environment): Promise<{
  ingestUrl?: string;
  publicApiUrl?: string;
  releaseUrl?: string;
  auth?: AuthSettings;
  cors?: { origins: string[] };
  ui?: UiHandler;
}> {
  const ingestUrl = cloudRunIngestUrl(environment[PUBLIC_INGEST_URL_ENV]);
  const publicApiUrl = publicApiOrigin(environment[PUBLIC_API_URL_ENV]);
  const releaseUrl = publicApiOrigin(environment[RELEASE_URL_ENV]);
  const auth = cloudRunAuthSettings(environment[AUTH_CONFIG_ENV]);
  const cors = cloudRunApiCors(environment[API_CORS_ORIGINS_ENV]);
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
