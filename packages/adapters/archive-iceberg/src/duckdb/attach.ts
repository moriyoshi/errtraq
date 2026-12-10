// Statements and instance options derived from the config. Pure (no DuckDB import) so they can be
// unit-tested as plain strings.
import { DUCKDB_EXTENSIONS, type ParsedConfig } from "../stack.js";
import {
  EngineConfigurationError,
  type EngineSettings,
  type S3Credentials,
} from "./session.js";
import { CATALOG_ALIAS, quoteLiteral } from "./sql.js";

export const EXTENSIONS = DUCKDB_EXTENSIONS;

/** The DuckDB instance options a config implies (all values are strings in the binding). */
export function instanceOptions(
  engine: EngineSettings,
): Record<string, string> {
  const options: Record<string, string> = {
    // Lambda only lets `/tmp` be written to; DuckDB wants a home for its secret and extension state.
    home_directory: engine.homeDirectory,
  };
  if (engine.extensionDirectory)
    options.extension_directory = engine.extensionDirectory;
  if (engine.memoryLimit) options.memory_limit = engine.memoryLimit;
  if (engine.threads) options.threads = String(engine.threads);
  if (engine.extensionMode === "preinstalled") {
    // Container mode: nothing may reach for the network behind our back.
    options.autoinstall_known_extensions = "false";
    options.autoload_known_extensions = "false";
  }
  return options;
}

/** `CREATE SECRET` for httpfs. Credentials come from the caller, never from DuckDB's own chain. */
export function s3SecretSql(
  engine: EngineSettings,
  region: string,
  credentials: S3Credentials | undefined,
): string {
  const parts = ["TYPE s3", `REGION ${quoteLiteral(region)}`];
  if (credentials) {
    parts.push(
      `KEY_ID ${quoteLiteral(credentials.accessKeyId)}`,
      `SECRET ${quoteLiteral(credentials.secretAccessKey)}`,
    );
    if (credentials.sessionToken)
      parts.push(`SESSION_TOKEN ${quoteLiteral(credentials.sessionToken)}`);
  }
  if (engine.s3.endpoint)
    parts.push(`ENDPOINT ${quoteLiteral(engine.s3.endpoint)}`);
  parts.push(`URL_STYLE ${quoteLiteral(engine.s3.urlStyle)}`);
  parts.push(`USE_SSL ${engine.s3.useSsl ? "true" : "false"}`);
  return `CREATE OR REPLACE SECRET errtraq_s3 (${parts.join(", ")})`;
}

/** The ATTACH statement for the configured catalog type. */
export function attachSql(
  catalog: ParsedConfig["catalog"],
  engine: EngineSettings,
): string {
  if (!catalog.warehouse)
    throw new EngineConfigurationError(
      "archive-iceberg: catalog.warehouse is required by the DuckDB engine",
    );
  const warehouse = quoteLiteral(catalog.warehouse);
  if (engine.catalogType === "s3_tables") {
    if (catalog.auth.type !== "sigv4")
      throw new EngineConfigurationError(
        "archive-iceberg: the s3_tables catalog type requires sigv4 auth",
      );
    return `ATTACH ${warehouse} AS ${CATALOG_ALIAS} (TYPE iceberg, ENDPOINT_TYPE s3_tables)`;
  }
  const auth = catalog.auth;
  if (auth.type === "google-id-token" || auth.type === "sigv4")
    throw new EngineConfigurationError(
      `archive-iceberg: the DuckDB engine attaches Lakekeeper with auth.type none, bearer or oauth2 only (auth.type ${auth.type})`,
    );
  // Static S3 credentials; vended credentials are off (Lakekeeper with sts-enabled false).
  // `catalog.ignoreServerUri` has no DuckDB counterpart: the iceberg extension follows the
  // `overrides.uri` of GET /v1/config and has no ATTACH option to stop it (probed 2026-12-10). A
  // proxied Lakekeeper must advertise a reachable URI itself (`LAKEKEEPER__BASE_URI`).
  const options = [
    "TYPE iceberg",
    `ENDPOINT ${quoteLiteral(catalog.uri)}`,
    ...(auth.type === "none"
      ? ["AUTHORIZATION_TYPE 'none'"]
      : [`SECRET ${ICEBERG_SECRET}`]),
    "ACCESS_DELEGATION_MODE 'none'",
  ];
  return `ATTACH ${warehouse} AS ${CATALOG_ALIAS} (${options.join(", ")})`;
}

/** The name of the DuckDB `iceberg` secret that carries the catalog credentials. */
export const ICEBERG_SECRET = "errtraq_iceberg";

/**
 * `CREATE SECRET` of TYPE iceberg for bearer and oauth2 catalog auth, or `undefined` for auth that
 * needs none. `secretValue` is the resolved `tokenSecret` (bearer) or `clientSecretSecret` (oauth2);
 * it is passed in so this stays pure. With oauth2 and no `tokenEndpoint` the extension's own
 * default applies (`<endpoint>/v1/oauth/tokens`, like the TS REST client's last fallback), and the
 * scope defaults to `catalog` as in the TS client.
 */
export function icebergSecretSql(
  catalog: ParsedConfig["catalog"],
  secretValue: string | undefined,
): string | undefined {
  const auth = catalog.auth;
  if (auth.type !== "bearer" && auth.type !== "oauth2") return undefined;
  if (!secretValue)
    throw new EngineConfigurationError(
      `archive-iceberg: the resolved ${auth.type === "bearer" ? "token" : "client secret"} is empty`,
    );
  const parts = ["TYPE iceberg"];
  if (auth.type === "bearer") parts.push(`TOKEN ${quoteLiteral(secretValue)}`);
  else {
    parts.push(
      `CLIENT_ID ${quoteLiteral(auth.clientId)}`,
      `CLIENT_SECRET ${quoteLiteral(secretValue)}`,
    );
    if (auth.tokenEndpoint)
      parts.push(`OAUTH2_SERVER_URI ${quoteLiteral(auth.tokenEndpoint)}`);
    parts.push(`OAUTH2_SCOPE ${quoteLiteral(auth.scope ?? "catalog")}`);
  }
  return `CREATE OR REPLACE SECRET ${ICEBERG_SECRET} (${parts.join(", ")})`;
}
