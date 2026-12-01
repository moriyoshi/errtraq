import {
  type AdapterManifest,
  type AdapterSelection,
  type InfraDescriptor,
  isVariableRef,
  type VariableRef,
} from "@moriyoshi/errtraq-core";
import { z } from "zod";

/** The binding that delivers the secret identifier holding the connection URI. */
export const MYSQL_SECRET_BINDING = "ERRTRAQ_MYSQL_SECRET";
const secretModeSchema = z.strictObject({ mode: z.literal("secret") });
export const manifest: AdapterManifest = {
  id: "mysql",
  kind: "store",
  configSchema: secretModeSchema,
  runtimes: ["node"],
  requires: [],
  capabilities: {
    deleteStrategy: "explicit",
    // No FULLTEXT index in M7: search is not served, so it is rejected, never scanned.
    textSearch: false,
    lastSeenRangeOnOtherSort: false,
    recordEvents: true,
    issueStats: true,
    tagFacets: true,
  },
};
export const infra: InfraDescriptor<z.infer<typeof secretModeSchema>> = {
  module: { provider: "local", component: "mysql", outputs: {} },
  inputs: () => ({}),
  resources: { primary: "external" },
  capabilities: {
    "key-read": { primary: null },
    "project-read": { primary: null },
    "release-read": { primary: null },
    read: { primary: null },
    write: { primary: null },
    delete: { primary: null },
    "metadata-delete": { primary: null },
    "kv-delete": { primary: null },
  },
  bindings: [],
};
export type MysqlSecretConfig = { mode: "secret"; secret: VariableRef };
/**
 * An existing MySQL 8.4 (or later 8.x or 9.x LTS) database whose `mysql://user:password@host/db`
 * URI is held in a secret; MySQL privileges enforce read, write and delete. MariaDB is not supported.
 */
export function mysql(
  input: VariableRef | MysqlSecretConfig,
): AdapterSelection {
  const secret = isVariableRef(input) ? input : input.secret;
  if (
    !isVariableRef(secret) ||
    (!isVariableRef(input) &&
      Object.keys(input).some((key) => !["mode", "secret"].includes(key))) ||
    (!isVariableRef(input) && input.mode !== "secret")
  )
    throw new Error("Invalid MySQL secret authentication configuration");
  return {
    manifest: {
      ...manifest,
      adapterAuthorization: "secret-binding",
      capabilities: {
        ...manifest.capabilities,
        authorizationScope:
          "A secret supplies one MySQL user; MySQL privileges enforce read, write and delete.",
      },
    },
    infra: {
      ...infra,
      bindings: [
        {
          name: MYSQL_SECRET_BINDING,
          kind: "secret",
          purpose: "primary",
          value: secret,
        },
      ],
    },
    runtimeModule: "@moriyoshi/errtraq-store-sql/mysql",
    config: { mode: "secret" },
    existing: {},
  };
}
