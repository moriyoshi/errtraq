import { resolveTerraformValue } from "../../aws-emulated/ui/environment.mjs";

/**
 * Reproduce cloud-run-app's function and API environment merge from its generated inputs.
 * `uiShell` is what the module's ui-shell.tf renders into ERRTRAQ_UI_SHELL (the caller renders it
 * with `renderUiShell`, which a test keeps byte-identical to the module).
 */
export function cloudRunEnvironment(
  platform,
  id,
  outputs,
  projectNumber,
  uiShell,
) {
  const fn = platform.functions[id];
  if (!fn) throw new Error(`Missing generated function ${id}`);
  const result = {};
  const resolve = (value, label) =>
    resolveTerraformValue(value, label, outputs);
  for (const [key, value] of Object.entries({
    ...fn.environment,
    ...fn.secrets,
  })) {
    if (typeof value !== "string") throw new Error(`Invalid binding ${key}`);
    result[key] = resolve(value, key);
  }
  if (fn.http.includes("api")) {
    if (platform.ingest_public_url)
      result.ERRTRAQ_PUBLIC_INGEST_URL = resolve(
        platform.ingest_public_url,
        "ingest_public_url",
      );
    if (platform.public_api_url)
      result.ERRTRAQ_PUBLIC_API_URL = resolve(
        platform.public_api_url,
        "public_api_url",
      );
    if (platform.api_cors_origins?.length)
      result.ERRTRAQ_API_CORS_ORIGINS = JSON.stringify(
        resolve(platform.api_cors_origins, "api_cors_origins"),
      );
    if (platform.auth_config) {
      const auth = resolve(platform.auth_config, "auth_config");
      if (platform.iap && auth.proxy) {
        if (!/^\d+$/.test(projectNumber))
          throw new Error("Missing local project number");
        auth.proxy = {
          audience: `/projects/${projectNumber}/locations/${platform.region}/services/${platform.name}-${id}`,
          ...auth.proxy,
        };
      }
      result.ERRTRAQ_AUTH_CONFIG = JSON.stringify(auth);
    }
    // The API service serves the UI unless a web front does.
    if (platform.ui_config && !platform.web && uiShell !== undefined)
      result.ERRTRAQ_UI_SHELL = uiShell;
  }
  return result;
}
/** The generated image mounts the build copy at /app/ui. Map that one container path to its
 * host equivalent when running the same bundle as a Node process. */
export function mapUiMount(environment, sitePath) {
  if (environment.ERRTRAQ_UI_DIR === undefined) return environment;
  if (environment.ERRTRAQ_UI_DIR !== "/app/ui")
    throw new Error("Unexpected UI image mount");
  return { ...environment, ERRTRAQ_UI_DIR: sitePath };
}
