// Shared helpers for the in-container spike scripts.
import { mkdirSync } from "node:fs";
import { DuckDBInstance } from "@duckdb/node-api";

export const WB_HOST = "winterbaume:5555";
export const LK = process.env.LAKEKEEPER_URL ?? "http://lakekeeper:8181";
export const WAREHOUSE = "errtraq";
// Auth mode (compose.auth.yaml): Keycloak issues client-credentials tokens that Lakekeeper validates.
export const AUTH = process.env.ARCHIVE_AUTH === "oauth2";
export const KEYCLOAK_URL = process.env.KEYCLOAK_URL ?? "http://keycloak:8080";
export const TOKEN_ENDPOINT = `${KEYCLOAK_URL}/realms/errtraq/protocol/openid-connect/token`;
// Dev-only secrets; they match docker/archive/keycloak/realm.json.
export const CLIENTS = {
  archive: { id: "errtraq-archive", secret: "errtraq-dev-only-client-secret" },
  noAudience: {
    id: "errtraq-noaudience",
    secret: "errtraq-dev-only-noaudience-secret",
  },
};
export const BUCKET = "errtraq-archive";

const results = [];
export function record(question, name, pass, detail = "", known = false) {
  const entry = {
    question,
    name,
    pass,
    known,
    detail: String(detail).slice(0, 600),
  };
  results.push(entry);
  console.log(`RESULT ${JSON.stringify(entry)}`);
  return pass;
}
export function note(label, value) {
  console.log(
    `NOTE ${label}: ${typeof value === "string" ? value : JSON.stringify(value)}`,
  );
}

/** One DuckDB instance + connection with the iceberg catalog attached (a "session"). */
export async function session({ metadataLog = false, attach = true } = {}) {
  mkdirSync("/tmp/duckhome", { recursive: true });
  const instance = await DuckDBInstance.create(":memory:", {
    home_directory: "/tmp/duckhome",
    // Keep the unsigned-extension default; official extensions are signed.
  });
  const conn = await instance.connect();
  const run = async (sql) => {
    const reader = await conn.runAndReadAll(sql);
    return reader.getRowObjectsJson();
  };
  await run("INSTALL httpfs; INSTALL avro; INSTALL iceberg;");
  await run("LOAD httpfs; LOAD avro; LOAD iceberg;");
  await run(
    `CREATE SECRET wb (TYPE s3, KEY_ID 'test', SECRET 'test', REGION 'us-east-1', ENDPOINT '${WB_HOST}', URL_STYLE 'path', USE_SSL false)`,
  );
  if (attach) {
    if (AUTH) {
      // The same statements the adapter's attachSql / icebergSecretSql generate.
      await run(
        `CREATE OR REPLACE SECRET errtraq_iceberg (TYPE iceberg, CLIENT_ID '${CLIENTS.archive.id}', CLIENT_SECRET '${CLIENTS.archive.secret}', OAUTH2_SERVER_URI '${TOKEN_ENDPOINT}', OAUTH2_SCOPE 'openid')`,
      );
      await run(
        `ATTACH '${WAREHOUSE}' AS lk (TYPE iceberg, ENDPOINT '${LK}/catalog', SECRET errtraq_iceberg, ACCESS_DELEGATION_MODE 'none')`,
      );
    } else {
      await run(
        `ATTACH '${WAREHOUSE}' AS lk (TYPE iceberg, ENDPOINT '${LK}/catalog', AUTHORIZATION_TYPE 'none', ACCESS_DELEGATION_MODE 'none')`,
      );
    }
  }
  await run(`SET iceberg_use_metadata_log = ${metadataLog}`);
  return {
    run,
    close() {
      conn.closeSync();
      instance.closeSync();
    },
  };
}

/** A client-credentials access token from Keycloak (`scope` optional). */
export async function fetchToken(client = CLIENTS.archive) {
  const res = await fetch(TOKEN_ENDPOINT, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "client_credentials",
      client_id: client.id,
      client_secret: client.secret,
    }).toString(),
  });
  const json = await res.json();
  if (!res.ok || !json.access_token)
    throw new Error(
      `token request failed (${res.status}): ${JSON.stringify(json)}`,
    );
  return json.access_token;
}

/** `authorization` header for Lakekeeper calls: a token in auth mode, nothing otherwise. */
export async function authHeaders() {
  return AUTH ? { authorization: `Bearer ${await fetchToken()}` } : {};
}

export async function lk(method, path, body) {
  const res = await fetch(`${LK}${path}`, {
    method,
    headers: {
      ...(await authHeaders()),
      ...(body ? { "content-type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let parsed = text;
  try {
    parsed = JSON.parse(text);
  } catch {}
  return { status: res.status, body: parsed };
}

export function errText(e) {
  return e instanceof Error ? e.message : String(e);
}
