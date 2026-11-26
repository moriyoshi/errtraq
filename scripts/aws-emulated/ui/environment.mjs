export function resolveTerraformValue(value, label, outputs) {
  if (typeof value === "string" && value.includes("${")) {
    if (!Object.hasOwn(outputs, value))
      throw new Error(`Unresolved binding ${label}: ${value}`);
    return outputs[value];
  }
  if (Array.isArray(value))
    return value.map((item) => resolveTerraformValue(item, label, outputs));
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [
        key,
        resolveTerraformValue(item, label, outputs),
      ]),
    );
  return value;
}

/** Resolve the exact environment inputs of the generated lambda-app module. Unknown Terraform
 * expressions are rejected rather than accidentally sending a request to a real service. */
export function functionEnvironment(platform, id, outputs) {
  const fn = platform.functions[id];
  if (!fn) throw new Error(`Missing generated function ${id}`);
  const result = {};
  for (const [key, value] of Object.entries({
    ...fn.environment,
    ...fn.secrets,
  })) {
    if (typeof value !== "string") throw new Error(`Invalid binding ${key}`);
    result[key] = resolveTerraformValue(value, key, outputs);
  }
  if (fn.http.includes("api")) {
    if (platform.auth_config)
      result.ERRTRAQ_AUTH_CONFIG = JSON.stringify(
        resolveTerraformValue(platform.auth_config, "auth_config", outputs),
      );
    if (platform.ingest_public_url)
      result.ERRTRAQ_PUBLIC_INGEST_URL = resolveTerraformValue(
        platform.ingest_public_url,
        "ingest_public_url",
        outputs,
      );
    if (platform.public_api_url)
      result.ERRTRAQ_PUBLIC_API_URL = resolveTerraformValue(
        platform.public_api_url,
        "public_api_url",
        outputs,
      );
  }
  return result;
}
