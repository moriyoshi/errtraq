import {
  type AdapterManifest,
  type AdapterSelection,
  type Binding,
  type EnvRef,
  type InfraDescriptor,
  isEnvRef,
  isVariableRef,
  type RoutedTopic,
  type TopicMapping,
  type VariableRef,
} from "@moriyoshi/errtraq-core";
import { z } from "zod";

/**
 * The default `max_payload` of a NATS server is 1 MiB. The runtime lowers `capabilities.maxBytes`
 * to the connected server's value; the manifest states the default less the room the subject, the
 * headers and the JSON envelope take.
 */
export const NATS_DEFAULT_MAX_PAYLOAD = 1_048_576;
export const NATS_ENVELOPE_RESERVE_BYTES = 8192;
export const NATS_MAX_BYTES =
  NATS_DEFAULT_MAX_PAYLOAD - NATS_ENVELOPE_RESERVE_BYTES;

/**
 * Secret binding carrying the credential for `auth` other than "none": one per physical queue key
 * (a binding's purpose is a resource key), all with the same value. The runtime reads whichever
 * of them its function was given.
 */
export const natsCredentialsBinding = (key: string) =>
  `ERRTRAQ_QUEUE_${key.toUpperCase()}_NATS_CREDENTIALS`;

/**
 * Env binding naming the JetStream stream of one physical queue. Every role that produces to or
 * consumes the queue receives it, which is how validation sees that the role may use the queue
 * (the servers themselves are in the config).
 */
export const natsStreamBinding = (key: string) =>
  `ERRTRAQ_QUEUE_${key.toUpperCase()}_NATS_STREAM`;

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
    /** The operator's existing NATS servers (K-D4: connect to existing services by default). */
    servers: z.array(serverUrl).min(1),
    /**
     * Prepended to every stream, consumer and subject, so one NATS account can hold several stacks.
     * Streams are `<prefix>_<physical>`, consumers `<prefix>_<physical>_pull` and dead letters
     * `<prefix>_<physical>_dlq`.
     */
    streamPrefix: z
      .string()
      .regex(/^[A-Za-z][A-Za-z0-9_-]{0,31}$/)
      .default("errtraq"),
    mode: z.enum(["shared", "per-topic"]).default("shared"),
    /**
     * `none`: no credential. `token`: the secret is the token. `userpass`: the secret is
     * `user:password`. `creds`: the secret is the content of a NATS `.creds` file.
     */
    auth: z.enum(["none", "token", "userpass", "creds"]).default("none"),
    /** How the secret binding is delivered: an identifier to resolve, or the value itself. */
    secretDelivery: z.enum(["identifier", "value"]).default("identifier"),
    /**
     * Create the streams and consumers that are absent (never modifying existing ones). Turn off
     * when the operator provisions them; the adapter then only binds to them.
     */
    provision: z.boolean().default(true),
    storage: z.enum(["file", "memory"]).default("file"),
    replicas: z.number().int().min(1).max(5).default(1),
    /** Stream `max_age`; also declared as `capabilities.retentionSec` for the erasure drain. */
    retentionSec: z.number().int().min(60).max(31_536_000).default(604_800),
    /**
     * Consumer `ack_wait`: how long after a consumer stops (crash, partition) its messages return.
     * Live handlers keep their messages with in-progress acks, so this does not bound handler time.
     */
    ackWaitSec: z.number().int().min(5).max(3600).default(60),
    /** Consumer `max_deliver` and the attempt at which a failing message is dead-lettered. */
    maxDeliveryAttempts: z.number().int().min(1).max(1000).default(5),
    dlq: z.boolean().default(true),
    dlqRetentionSec: z
      .number()
      .int()
      .min(60)
      .max(31_536_000)
      .default(1_209_600),
    /**
     * Partitions of a grouped physical queue (the `record` queue): a message goes to partition
     * `fnv1a(groupKey) mod groupPartitions`, each partition has one consumer with `max_ack_pending: 1`.
     * Concurrency of the grouped stage is bounded by this number. Fixed once the queue holds
     * messages: changing it re-maps keys, so drain the queue first.
     */
    groupPartitions: z.number().int().min(1).max(256).default(16),
    /** Most messages handed to the handler in one call. */
    batchSize: z.number().int().min(1).max(256).default(10),
    /** After an abort, how long to wait for an in-flight handler before giving up its messages. */
    shutdownGraceMs: z.number().int().min(0).max(300_000).default(30_000),
    /**
     * Private CA and client certificate (file paths). Needs a `tls://` server; refused otherwise
     * rather than ignored.
     */
    tls: tlsSchema.optional(),
  })
  .refine(
    (config) =>
      config.tls === undefined ||
      config.servers.some((server) => server.startsWith("tls://")),
    { message: "tls needs at least one tls:// server", path: ["tls"] },
  );
export type Config = z.input<typeof configSchema>;
export type ResolvedConfig = z.output<typeof configSchema>;

export const manifest: AdapterManifest = {
  id: "queue-nats",
  kind: "queue",
  configSchema,
  runtimes: ["node"],
  requires: ["long-lived-process"],
  capabilities: {
    delivery: "pull",
    maxBytes: NATS_MAX_BYTES,
    // Producer and retry delays: message scheduling (`Nats-Schedule: @at`, server 2.12+) and `nak`
    // with a delay. Neither is emulated by the adapter.
    delay: true,
    dlq: true,
    // Ack wait is extended by in-progress acks while a handler lives, so there is no fixed
    // visibility bound for stack validation to size.
    visibilityTimeout: false,
    // The `record` physical queue is serialized per group key (partitioned subjects, one consumer
    // with `max_ack_pending: 1` each); the others are unordered. Design: KUBERNETES_DESIGN.md 3.5.
    grouping: "per-key-serial",
  },
};

const PHYSICAL = {
  shared: {
    ingest: "shared",
    "archive.project": "shared",
    notifications: "shared",
    record: "record",
  },
  "per-topic": {
    ingest: "ingest",
    "archive.project": "archive_project",
    notifications: "notifications",
    record: "record",
  },
} as const satisfies Record<
  ResolvedConfig["mode"],
  Record<RoutedTopic, string>
>;

function descriptor(config: ResolvedConfig): InfraDescriptor<Config> {
  const physical = PHYSICAL[config.mode];
  const keys = [...new Set(Object.values(physical))];
  const topics: TopicMapping = {
    mode: config.mode,
    routes: {
      ingest: {
        physical: physical.ingest,
        producerBinding: natsStreamBinding(physical.ingest),
      },
      "archive.project": {
        physical: physical["archive.project"],
        producerBinding: natsStreamBinding(physical["archive.project"]),
      },
      notifications: {
        physical: physical.notifications,
        producerBinding: natsStreamBinding(physical.notifications),
      },
      record: {
        physical: physical.record,
        producerBinding: natsStreamBinding(physical.record),
        grouping: "per-key-serial",
      },
    },
    settings: Object.fromEntries(
      keys.map((key) => [
        key,
        {
          // A grouped partition holds one message in flight: no batches, and always a dead-letter
          // stream (it is what unblocks a key behind a poison message).
          batchSize: key === physical.record ? 1 : config.batchSize,
          dlq:
            config.dlq || key === physical.record
              ? { enabled: true, maxReceiveCount: config.maxDeliveryAttempts }
              : { enabled: false },
        },
      ]),
    ),
  };
  return {
    // NATS is a service the operator provides (K-D4): there is no module to apply. The selection
    // carries `existing: {}`, as kv-redis does.
    // The server URLs travel in the config, not in a binding.
    // The stream binding per physical queue is what makes a role's use of the queue visible to
    // validation on platforms that authorize by binding; the Kubernetes platform delivers it.
    module: { provider: "local", component: "queue-nats", outputs: {} },
    inputs: () => ({}),
    resources: Object.fromEntries(keys.map((key) => [key, key])),
    capabilities: Object.fromEntries(
      ["produce", "consume"].map((capability) => [
        capability,
        Object.fromEntries(keys.map((key) => [key, null])),
      ]),
    ),
    bindings: keys.map((key) => ({
      name: natsStreamBinding(key),
      kind: "env" as const,
      purpose: key,
      value: `${config.streamPrefix}_${key}`,
    })),
    topics,
  };
}
/** Default descriptor; the helper specializes it to the chosen config. */
export const infra: InfraDescriptor<Config> = descriptor(
  configSchema.parse({ servers: ["nats://localhost:4222"] }),
);

export interface NatsQueueOptions extends Config {
  /**
   * The credential for `auth` other than "none": a variable reference delivers a secret-store
   * identifier, a runtime environment reference delivers the value itself.
   */
  secret?: VariableRef | EnvRef;
}
export function natsQueue(options: NatsQueueOptions): AdapterSelection<Config> {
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
  const base = descriptor(config);
  const credentials: Binding[] =
    secret === undefined
      ? []
      : Object.keys(base.resources).map((key) => ({
          name: natsCredentialsBinding(key),
          kind: "secret" as const,
          purpose: key,
          value: secret,
          ...(delivery === "value" ? { secretDelivery: "value" as const } : {}),
        }));
  return {
    // With a credential the server's account, not errtraq, enforces what a role may do; platforms
    // that authorize by IAM or binding need that stated (without one only `none`-authorization
    // platforms accept the queue).
    manifest:
      secret === undefined
        ? manifest
        : {
            ...manifest,
            adapterAuthorization: "secret-binding",
            capabilities: {
              ...manifest.capabilities,
              authorizationScope:
                "One NATS credential per queue; the server's account permissions, not errtraq, decide what it may do.",
            },
          },
    infra: { ...base, bindings: [...base.bindings, ...credentials] },
    config,
    runtimeModule: "@moriyoshi/errtraq-queue-nats",
    existing: {},
  };
}
