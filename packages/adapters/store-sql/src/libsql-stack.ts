import {
  type AdapterManifest,
  type AdapterSelection,
  type Binding,
  type EnvRef,
  type InfraDescriptor,
  isEnvRef,
  isVariableRef,
  type VariableRef,
} from "@moriyoshi/errtraq-core";
import { z } from "zod";
import { refuseTls } from "./tls-config.js";

/** Binding that delivers the auth token (a secret), when the database needs one. */
export const LIBSQL_TOKEN_BINDING = "ERRTRAQ_LIBSQL_AUTH_TOKEN";
export const configSchema = z.strictObject({
  /** Database URL (not a secret): `libsql://` or `https://`, or `http://` for a local server. HTTP only, no WebSocket. */
  url: z
    .string()
    .min(1)
    .refine(
      (value) => /^(libsql|https?):\/\/[^\s/]/i.test(value),
      "Expected a libsql, https or http URL",
    )
    .refine((value) => !/^[a-z]+:\/\/[^/]*@/i.test(value), {
      message: "The URL must not carry credentials; use the auth token secret",
    }),
  /** How the token binding is delivered: an identifier to resolve, or the value itself. */
  secretDelivery: z.enum(["identifier", "value"]).default("identifier"),
});
export type LibsqlConfig = z.input<typeof configSchema>;
export const manifest: AdapterManifest = {
  id: "store-libsql",
  kind: "store",
  configSchema,
  runtimes: ["node", "workers"],
  requires: [],
  capabilities: {
    deleteStrategy: "explicit",
    textSearch: false,
    lastSeenRangeOnOtherSort: false,
    recordEvents: true,
    issueStats: true,
    tagFacets: true,
  },
};
/**
 * No Terraform module: the database is external (a Turso database or any sqld) and the selection
 * carries `existing: {}`. The auth token is the only access control; the server decides what it
 * may do.
 */
export const infra: InfraDescriptor<LibsqlConfig> = {
  module: { provider: "local", component: "libsql", outputs: {} },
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

export interface LibsqlOptions {
  url: string;
  /**
   * The auth token: a variable reference delivers a secret-store identifier resolved at first use,
   * a runtime environment reference delivers the value itself (Workers `secret_text`). Omit it
   * for a database without authentication (a local sqld).
   */
  authToken?: VariableRef | EnvRef;
}

/**
 * libSQL (Turso or sqld) as the active store, over the fetch-based client (runtimes `node` and
 * `workers`). It runs the D1 store's single-batch operations, so it needs no interactive
 * transaction. Migrations run through the bootstrap role's `store.migrate()`.
 */
export function libsql(options: LibsqlOptions): AdapterSelection {
  refuseTls(options, "with libSQL over HTTP");
  const { authToken, ...rest } = options;
  if (
    authToken !== undefined &&
    !isVariableRef(authToken) &&
    !(isEnvRef(authToken) && authToken.phase === "runtime")
  )
    throw new Error(
      "libSQL auth token must be a variable or runtime env reference",
    );
  const delivery = authToken && isEnvRef(authToken) ? "value" : "identifier";
  const config = configSchema.parse({ ...rest, secretDelivery: delivery });
  const bindings: Binding[] = authToken
    ? [
        {
          name: LIBSQL_TOKEN_BINDING,
          kind: "secret",
          purpose: "primary",
          value: authToken,
          ...(delivery === "value" ? { secretDelivery: "value" as const } : {}),
        },
      ]
    : [];
  return {
    manifest: {
      ...manifest,
      adapterAuthorization: "secret-binding",
      capabilities: {
        ...manifest.capabilities,
        authorizationScope:
          "One database token; the server decides what it may do, errtraq does not narrow it.",
      },
    },
    infra: { ...infra, bindings },
    runtimeModule: "@moriyoshi/errtraq-store-sql/libsql",
    config,
    existing: {},
  };
}
