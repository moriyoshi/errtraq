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

/** Binding that delivers the secret: the REST token or the TCP connection URL (a secret value). */
export const REDIS_SECRET_BINDING = "ERRTRAQ_KV_REDIS_SECRET";
/**
 * Env bindings of a stack-created managed server (`elasticacheKv`, `memorydbKv`): the module outputs, delivered
 * to every role that holds the KV grant. A selection over an existing endpoint carries the same
 * values in its config instead.
 */
export const REDIS_HOST_BINDING = "ERRTRAQ_KV_REDIS_HOST";
export const REDIS_PORT_BINDING = "ERRTRAQ_KV_REDIS_PORT";
export const REDIS_CACHE_NAME_BINDING = "ERRTRAQ_KV_REDIS_CACHE_NAME";
export const REDIS_USER_BINDING = "ERRTRAQ_KV_REDIS_USER";
/** PEM of the server CA (`memorystoreKv`): public data, read when `tls.caFrom` is `"bindings"`. */
export const REDIS_CA_BINDING = "ERRTRAQ_KV_REDIS_CA";
const common = {
  /** Prepended to every key, so one server can hold several stacks. */
  keyPrefix: z.string().max(256).optional(),
  /** How the secret binding is delivered: an identifier to resolve, or the value itself. */
  secretDelivery: z.enum(["identifier", "value"]).default("identifier"),
  /**
   * Per-request time limit in milliseconds, default 5000 on both transports. On TCP it bounds one
   * command; a timeout drops the connection and surfaces as unavailable (a write is not retried).
   */
  requestTimeoutMs: z.number().int().min(1).max(60000).optional(),
};
/**
 * The TCP time limits, which the managed-server selections (`elasticacheKv`, `memorydbKv`,
 * `memorystoreKv`) also take and pass through to the runtime config.
 */
export const tcpTimeoutFields = {
  requestTimeoutMs: common.requestTimeoutMs,
  /**
   * Time limit in milliseconds of opening a connection: the socket, AUTH, `HELLO` and cluster
   * discovery together (default 10000). A timeout surfaces as unavailable.
   */
  openTimeoutMs: z.number().int().min(1).max(120000).optional(),
};
/** The time limits that are set, to spread into a TCP config. */
export function tcpTimeouts(options: {
  requestTimeoutMs?: number | undefined;
  openTimeoutMs?: number | undefined;
}): { requestTimeoutMs?: number; openTimeoutMs?: number } {
  return {
    ...(options.requestTimeoutMs === undefined
      ? {}
      : { requestTimeoutMs: options.requestTimeoutMs }),
    ...(options.openTimeoutMs === undefined
      ? {}
      : { openTimeoutMs: options.openTimeoutMs }),
  };
}
export const restConfigSchema = z.strictObject({
  transport: z.literal("rest"),
  /** Base URL of the Upstash-compatible REST endpoint (not a secret). */
  endpoint: z
    .url()
    .refine((value) => /^https?:\/\//.test(value), "Expected an http(s) URL"),
  ...common,
  /** Files cannot be read by the REST transport (Workers has no filesystem): refused, not ignored. */
  tls: z
    .unknown()
    .optional()
    .refine(
      (value) => value === undefined,
      "tls (caPath, certPath, keyPath) is not supported by the rest transport; use transport: tcp",
    ),
});
/**
 * How a managed server is authenticated: a short-lived token is the password (ElastiCache and
 * MemoryDB IAM, Memorystore IAM). No password is ever configured. `elasticacheKv` fills this in
 * (`./elasticache-stack.ts`), `memorydbKv` fills in the MemoryDB form (`./memorydb-stack.ts`) and
 * `memorystoreKv` fills in `gcp-iam` (`./memorystore-stack.ts`).
 */
export const authSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("aws-iam"),
    service: z.enum(["elasticache", "memorydb"]),
    /**
     * Replication group, serverless cache or cluster name the token is signed for. Absent only
     * with `endpointFrom: "bindings"`, which reads it from `ERRTRAQ_KV_REDIS_CACHE_NAME`.
     */
    cacheName: z.string().min(1).max(253).optional(),
    /**
     * The IAM-authenticated user; its id equals its name (verify). Absent only with
     * `endpointFrom: "bindings"` (`ERRTRAQ_KV_REDIS_USER`).
     */
    user: z.string().min(1).max(128).optional(),
    region: z.string().min(1).max(64),
    /** ElastiCache only: adds `ResourceType=ServerlessCache` to the token. */
    serverless: z.boolean().optional(),
  }),
  z.strictObject({
    kind: z.literal("gcp-iam"),
    /** The AUTH user name; `default` when absent (verify). */
    user: z.string().min(1).max(128).optional(),
  }),
]);
export type RedisAuth = z.infer<typeof authSchema>;
export const tlsSchema = z.union([
  z.boolean(),
  z.strictObject({
    /** The name checked against the certificate; defaults to `host`. Never connect by bare IP. */
    servername: z.string().min(1).optional(),
    /** A PEM file holding the server's CA (a per-instance CA, as Memorystore uses). */
    caPath: z.string().min(1).optional(),
    /** The server's CA as PEM text (public data, so it may sit in config): an existing instance. */
    caPem: z.string().min(1).max(65536).optional(),
    /**
     * The CA PEM comes from the env binding `ERRTRAQ_KV_REDIS_CA`, which the stack-created module
     * fills (its `ca_pem` output cannot sit in runtime config). Only with `endpointFrom`.
     */
    caFrom: z.literal("bindings").optional(),
    /**
     * A client certificate and its key as PEM files (mutual TLS), read on every connection so a
     * rotated Secret is picked up; both or neither.
     */
    certPath: z.string().min(1).optional(),
    keyPath: z.string().min(1).optional(),
  }),
]);
export const tcpConfigSchema = z
  .strictObject({
    transport: z.literal("tcp"),
    /** Endpoint of the managed server; only with `auth` (the URL form carries its own). */
    host: z.string().min(1).max(253).optional(),
    port: z.number().int().min(1).max(65535).optional(),
    /** TLS with certificate and hostname verification (`rediss`); on by default with `auth`. */
    tls: tlsSchema.optional(),
    /** Use the cluster client (follows `MOVED`); on by default with `auth`. */
    cluster: z.boolean().optional(),
    auth: authSchema.optional(),
    /**
     * The endpoint and the AWS cache name and user come from the env bindings the stack-created
     * module fills (`ERRTRAQ_KV_REDIS_HOST`, `_PORT`, `_CACHE_NAME`, `_USER`), because their values
     * are module outputs that cannot sit in runtime config. Then `host`, `port`, `auth.cacheName`
     * and `auth.user` are absent here.
     */
    endpointFrom: z.literal("bindings").optional(),
    /** Recycle the connection after this long, ahead of the server's 12 h cap; 11 h with `auth`. */
    connectionMaxAgeMs: z.number().int().min(1000).optional(),
    ...common,
    openTimeoutMs: tcpTimeoutFields.openTimeoutMs,
  })
  .superRefine((value, context) => {
    const issue = (path: string, message: string) =>
      context.addIssue({ code: "custom", path: [path], message });
    const pairIssue = (tls: { certPath?: string; keyPath?: string }) => {
      if ((tls.certPath === undefined) !== (tls.keyPath === undefined))
        issue("tls", "certPath and keyPath go together");
    };
    if (value.auth === undefined) {
      for (const key of ["host", "port", "endpointFrom"] as const)
        if (value[key] !== undefined)
          issue(
            key,
            `${key} is only valid with auth; the connection URL carries its own`,
          );
      if (value.tls !== undefined) {
        // The URL carries scheme, host and name; only files (or the CA PEM) are added here.
        if (typeof value.tls === "boolean")
          issue("tls", "tls is only valid with auth, except the object form");
        else {
          if (value.tls.caFrom !== undefined || value.tls.servername)
            issue(
              "tls",
              "caFrom and servername are only valid with auth; the URL carries its own",
            );
          if (value.tls.caPath !== undefined && value.tls.caPem !== undefined)
            issue("tls", "caPath and caPem are mutually exclusive");
          pairIssue(value.tls);
        }
      }
      return;
    }
    const fromBindings = value.endpointFrom === "bindings";
    if (fromBindings) {
      for (const key of ["host", "port"] as const)
        if (value[key] !== undefined)
          issue(key, `${key} comes from the bindings with endpointFrom`);
      if (
        value.auth.kind === "aws-iam" &&
        (value.auth.cacheName !== undefined || value.auth.user !== undefined)
      )
        issue(
          "auth",
          "cacheName and user come from the bindings with endpointFrom",
        );
    } else {
      if (value.host === undefined) issue("host", "auth requires host");
      if (
        value.auth.kind === "aws-iam" &&
        (value.auth.cacheName === undefined || value.auth.user === undefined)
      )
        issue("auth", "aws-iam auth requires cacheName and user");
    }
    if (value.tls === false) issue("tls", "IAM authentication requires TLS");
    if (typeof value.tls === "object") {
      pairIssue(value.tls);
      const sources = [
        value.tls.caPath,
        value.tls.caPem,
        value.tls.caFrom,
      ].filter((item) => item !== undefined);
      if (sources.length > 1)
        issue("tls", "caPath, caPem and caFrom are mutually exclusive");
      if (value.tls.caFrom !== undefined && !fromBindings)
        issue("tls", "caFrom needs endpointFrom: bindings");
    }
    if (
      value.auth.kind === "aws-iam" &&
      value.auth.service === "memorydb" &&
      value.auth.serverless !== undefined
    )
      issue("auth", "serverless applies to ElastiCache only");
  });
export const configSchema = z.discriminatedUnion("transport", [
  restConfigSchema,
  tcpConfigSchema,
]);
export type RedisKvConfig = z.input<typeof configSchema>;
export type RedisKvParsedConfig = z.output<typeof configSchema>;

export const manifest: AdapterManifest = {
  id: "kv-redis",
  kind: "kv",
  configSchema,
  runtimes: ["node", "workers"],
  requires: [],
  // The operator's server decides (Upstash persists, a bare Redis may not): not declared as durable.
  capabilities: { kvPersistence: "unknown" },
};
/**
 * No Terraform module: the server is an external endpoint (Upstash, Valkey or Redis anywhere) and
 * the selection carries `existing: {}`, as the Postgres secret mode does. The one secret binding is
 * the only access control there is; the server's own ACL decides what the credential may do.
 */
export const infra: InfraDescriptor<RedisKvConfig> = {
  module: { provider: "local", component: "kv-redis", outputs: {} },
  inputs: () => ({}),
  resources: { primary: "external" },
  capabilities: {
    read: { primary: null },
    write: { primary: null },
    delete: { primary: null },
  },
  bindings: [],
};

interface Common {
  keyPrefix?: string;
  /** Per-request time limit in milliseconds (default 5000), on REST and on TCP. */
  requestTimeoutMs?: number;
  /**
   * The secret: a variable reference delivers a secret-store identifier resolved at first use, a
   * runtime environment reference delivers the value itself (Workers `secret_text`).
   */
  secret: VariableRef | EnvRef;
}
export type RedisRestOptions = Common & {
  transport: "rest";
  endpoint: string;
};
export type RedisTcpOptions = Common & {
  transport: "tcp";
  /** Time limit of opening a connection in milliseconds (default 10000). */
  openTimeoutMs?: number;
  /**
   * A private CA (`caPath` or `caPem`) and a client certificate pair (`certPath` with `keyPath`) for
   * a `rediss://` URL. Files are read on every connection, so a rotated Secret is picked up.
   */
  tls?: {
    caPath?: string;
    caPem?: string;
    certPath?: string;
    keyPath?: string;
  };
};
export type RedisKvOptions = RedisRestOptions | RedisTcpOptions;

/**
 * Redis-compatible KV. `transport: "rest"` speaks the Upstash REST API over fetch (runtimes `node`
 * and `workers`, the secret is the REST token); `transport: "tcp"` uses node-redis (runtime `node`
 * only, the secret is the `redis://` or `rediss://` connection URL).
 */
export function redisKv(options: RedisKvOptions): AdapterSelection {
  const { secret, ...rest } = options;
  if (
    !isVariableRef(secret) &&
    !(isEnvRef(secret) && secret.phase === "runtime")
  )
    throw new Error(
      "Redis KV secret must be a variable or runtime env reference",
    );
  const delivery = isEnvRef(secret) ? "value" : "identifier";
  const config = configSchema.parse({ ...rest, secretDelivery: delivery });
  const binding: Binding = {
    name: REDIS_SECRET_BINDING,
    kind: "secret",
    purpose: "primary",
    value: secret,
    slotScoped: true,
    ...(delivery === "value" ? { secretDelivery: "value" as const } : {}),
  };
  const tcp = config.transport === "tcp";
  return {
    manifest: {
      ...manifest,
      runtimes: tcp ? ["node"] : ["node", "workers"],
      adapterAuthorization: "secret-binding",
      capabilities: {
        authorizationScope:
          "One server credential; the server's ACL, not errtraq, decides what it may do.",
        kvPersistence: "unknown",
      },
    },
    infra: { ...infra, bindings: [binding] },
    runtimeModule: tcp
      ? "@moriyoshi/errtraq-kv-redis/tcp"
      : "@moriyoshi/errtraq-kv-redis/runtime",
    config,
    existing: {},
  };
}
