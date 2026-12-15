import {
  type AdapterManifest,
  type AdapterSelection,
  type Binding,
  configReference,
  type EnvRef,
  type InfraDescriptor,
  isEnvRef,
  isVariableRef,
  type VariableRef,
} from "@moriyoshi/errtraq-core";
import { z } from "zod";

/** Secret binding carrying the credential for `auth` other than "none". */
export const NATS_KV_CREDENTIALS_BINDING = "ERRTRAQ_KV_NATS_CREDENTIALS";
/**
 * Env binding naming the bucket. Every role that holds a KV grant receives it, which is how
 * validation sees that the role uses the KV (the servers themselves are in the config).
 */
export const NATS_KV_BUCKET_BINDING = "ERRTRAQ_KV_NATS_BUCKET";

const serverUrl = z
  .string()
  .regex(/^(nats|tls):\/\/[^\s,]+$/, "Expected a nats:// or tls:// URL");
/**
 * TLS files read by the NATS client from the local file system (a Node runtime), so a mounted
 * Secret can rotate under the process. `certPath` and `keyPath` are given together or not at all.
 */
export const tlsSchema = z
  .strictObject({
    /** PEM file of the CA that signed the servers' certificates (private CA). */
    caPath: z.string().min(1).optional(),
    /** PEM client certificate for mutual TLS. */
    certPath: z.string().min(1).optional(),
    /** PEM private key of the client certificate. */
    keyPath: z.string().min(1).optional(),
  })
  .refine(
    (tls) => (tls.certPath === undefined) === (tls.keyPath === undefined),
    {
      message: "tls.certPath and tls.keyPath must be given together",
    },
  );
export type TlsConfig = z.output<typeof tlsSchema>;

export const configSchema = z
  .strictObject({
    /**
     * The operator's existing NATS servers. A server may be an environment or variable reference,
     * resolved where the function or process runs. NATS 2.11 or later with JetStream enabled.
     */
    servers: z.array(configReference(serverUrl)).min(1),
    /**
     * The bucket: JetStream stream `KV_<bucket>`, subjects `$KV.<bucket>.>`. One NATS account can
     * hold several stacks under different bucket names.
     */
    bucket: z
      .string()
      .regex(/^[A-Za-z0-9_-]{1,64}$/)
      .default("errtraq_kv"),
    /**
     * `none`: no credential. `token`: the secret is the token. `userpass`: the secret is
     * `user:password`. `creds`: the secret is the content of a NATS `.creds` file.
     */
    auth: z.enum(["none", "token", "userpass", "creds"]).default("none"),
    /** How the secret binding is delivered: an identifier to resolve, or the value itself. */
    secretDelivery: z.enum(["identifier", "value"]).default("identifier"),
    /**
     * Create the bucket when absent (never modifying an existing one). Turn off when the operator
     * provisions it; the adapter then only checks it has the settings it needs.
     */
    provision: z.boolean().default(true),
    /** Memory storage loses the erasure suppression list on a server restart; prefer `file`. */
    storage: z.enum(["file", "memory"]).default("file"),
    replicas: z.number().int().min(1).max(5).default(1),
    /** Longest a contended counter update keeps retrying. */
    overallTimeoutMs: z.number().int().min(1).max(300_000).default(10_000),
    /** Deprecated alias of `tls.caPath`; giving both is refused. */
    tlsCaPath: z.string().min(1).optional(),
    /**
     * Private CA and client certificate (file paths). Needs a `tls://` server; refused otherwise
     * rather than ignored.
     */
    tls: tlsSchema.optional(),
    /**
     * The operator declares that the servers are reachable from function compute (Lambda, Cloud
     * Run): in the function's VPC or on a public address. errtraq does not create that network and
     * there is no managed NATS on AWS or GCP. Without it only long-lived platforms accept the KV.
     */
    reachableFromFunctions: z.boolean().default(false),
  })
  .superRefine((config, context) => {
    if (config.tlsCaPath !== undefined && config.tls?.caPath !== undefined)
      context.addIssue({
        code: "custom",
        message: "tlsCaPath is a deprecated alias of tls.caPath: give only one",
        path: ["tlsCaPath"],
      });
    if (
      (config.tlsCaPath !== undefined || config.tls !== undefined) &&
      !config.servers.some(
        (server) => typeof server !== "string" || server.startsWith("tls://"),
      )
    )
      context.addIssue({
        code: "custom",
        message: "tls needs at least one tls:// server",
        path: ["tls"],
      });
  });

/** The effective TLS files: `tls`, with the deprecated `tlsCaPath` as its `caPath`. */
export function effectiveTls(config: {
  tlsCaPath?: string | undefined;
  tls?: TlsConfig | undefined;
}): TlsConfig | undefined {
  if (config.tlsCaPath === undefined) return config.tls;
  return { ...config.tls, caPath: config.tlsCaPath };
}
export type Config = z.input<typeof configSchema>;
export type ResolvedConfig = z.output<typeof configSchema>;

const baseManifest: AdapterManifest = {
  id: "kv-nats",
  kind: "kv",
  configSchema,
  // Workers cannot open a raw TCP NATS connection: rejected by the runtime.
  runtimes: ["node"],
  // A KV client does not need a long-lived process, only a reachable server; the declaration
  // `reachableFromFunctions` lifts this (see `natsKv`).
  requires: ["long-lived-process"],
  // The default bucket uses file storage; `natsKv` overrides it per selection (`storage: "memory"`).
  capabilities: { kvPersistence: "persistent" },
};
export const manifest: AdapterManifest = baseManifest;

/**
 * No Terraform module: NATS is a service the operator provides (there is no managed NATS on AWS
 * or GCP). The selection carries `existing: {}`, as queue-nats and kv-redis do.
 */
function descriptor(bucket: string): InfraDescriptor<Config> {
  return {
    module: { provider: "local", component: "kv-nats", outputs: {} },
    inputs: () => ({}),
    resources: { primary: "external" },
    capabilities: {
      read: { primary: null },
      write: { primary: null },
      delete: { primary: null },
    },
    bindings: [
      {
        name: NATS_KV_BUCKET_BINDING,
        kind: "env",
        purpose: "primary",
        value: bucket,
      },
    ],
  };
}
export const infra: InfraDescriptor<Config> = descriptor("errtraq_kv");

export interface NatsKvOptions extends Config {
  /**
   * The credential for `auth` other than "none": a variable reference delivers a secret-store
   * identifier, a runtime environment reference delivers the value itself.
   */
  secret?: VariableRef | EnvRef;
}
/**
 * KV on NATS JetStream (NATS 2.11 or later). Runtime `node`; standalone and Kubernetes platforms,
 * and Lambda and Cloud Run when `reachableFromFunctions` declares a reachable server.
 */
export function natsKv(options: NatsKvOptions): AdapterSelection<Config> {
  const { secret, ...rest } = options;
  if (secret !== undefined && !isVariableRef(secret) && !isEnvRef(secret))
    throw new Error("NATS secret must be a variable or runtime env reference");
  if (secret !== undefined && isEnvRef(secret) && secret.phase !== "runtime")
    throw new Error("NATS secret must be a variable or runtime env reference");
  const delivery =
    secret !== undefined && isEnvRef(secret) ? "value" : "identifier";
  const config = configSchema.parse({ ...rest, secretDelivery: delivery });
  if ((config.auth === "none") !== (secret === undefined))
    throw new Error(
      config.auth === "none"
        ? 'NATS auth "none" takes no secret'
        : `NATS auth "${config.auth}" requires a secret`,
    );
  const base = descriptor(config.bucket);
  const credentials: Binding[] =
    secret === undefined
      ? []
      : [
          {
            name: NATS_KV_CREDENTIALS_BINDING,
            kind: "secret",
            purpose: "primary",
            value: secret,
            ...(delivery === "value"
              ? { secretDelivery: "value" as const }
              : {}),
          },
        ];
  return {
    manifest: {
      ...baseManifest,
      requires: config.reachableFromFunctions ? [] : ["long-lived-process"],
      capabilities: {
        // Memory storage loses the bucket on a server restart.
        kvPersistence:
          config.storage === "file"
            ? ("persistent" as const)
            : ("volatile" as const),
        ...(secret === undefined
          ? {}
          : {
              authorizationScope:
                "One NATS credential; the server's account permissions, not errtraq, decide what it may do.",
            }),
      },
      // With a credential the server's account, not errtraq, enforces what a role may do.
      ...(secret === undefined
        ? {}
        : { adapterAuthorization: "secret-binding" as const }),
    },
    infra: { ...base, bindings: [...base.bindings, ...credentials] },
    config,
    runtimeModule: "@moriyoshi/errtraq-kv-nats",
    existing: {},
  };
}
