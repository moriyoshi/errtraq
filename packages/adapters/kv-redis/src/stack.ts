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
const common = {
  /** Prepended to every key, so one server can hold several stacks. */
  keyPrefix: z.string().max(256).optional(),
  /** How the secret binding is delivered: an identifier to resolve, or the value itself. */
  secretDelivery: z.enum(["identifier", "value"]).default("identifier"),
};
export const restConfigSchema = z.strictObject({
  transport: z.literal("rest"),
  /** Base URL of the Upstash-compatible REST endpoint (not a secret). */
  endpoint: z
    .url()
    .refine((value) => /^https?:\/\//.test(value), "Expected an http(s) URL"),
  requestTimeoutMs: z.number().int().min(1).max(60000).optional(),
  ...common,
});
export const tcpConfigSchema = z.strictObject({
  transport: z.literal("tcp"),
  ...common,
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
  capabilities: {},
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
  /**
   * The secret: a variable reference delivers a secret-store identifier resolved at first use, a
   * runtime environment reference delivers the value itself (Workers `secret_text`).
   */
  secret: VariableRef | EnvRef;
}
export type RedisRestOptions = Common & {
  transport: "rest";
  endpoint: string;
  requestTimeoutMs?: number;
};
export type RedisTcpOptions = Common & { transport: "tcp" };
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
