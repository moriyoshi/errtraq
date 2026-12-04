import {
  type AdapterManifest,
  type AdapterSelection,
  type Binding,
  type InfraDescriptor,
  isVariableRef,
  out,
  stackValue,
  type VariableRef,
} from "@moriyoshi/errtraq-core";
import { z } from "zod";
import {
  configSchema,
  REDIS_CA_BINDING,
  REDIS_HOST_BINDING,
  REDIS_PORT_BINDING,
  type RedisKvConfig,
  manifest as redisManifest,
  tcpTimeoutFields,
  tcpTimeouts,
} from "./stack.js";

const variableRef = z.custom<VariableRef>(isVariableRef);
const projectPattern = "[a-z][a-z0-9.:-]{4,60}[a-z0-9]";
const project = z.string().regex(new RegExp(`^${projectPattern}$`));
const region = z.string().regex(/^[a-z]+(-[a-z]+)?[0-9]+(-[a-z0-9]+)*$/);
const resourceName = "[a-z]([-a-z0-9]{0,61}[a-z0-9])?";
// A network or subnetwork as a name, or as the full path of a shared VPC host project.
const network = z.union([
  variableRef,
  z
    .string()
    .regex(
      new RegExp(
        `^(${resourceName}|projects/${projectPattern}/global/networks/${resourceName})$`,
      ),
    ),
]);
const subnetwork = z.union([
  variableRef,
  z
    .string()
    .regex(
      new RegExp(
        `^(${resourceName}|projects/${projectPattern}/regions/[a-z0-9-]+/subnetworks/${resourceName})$`,
      ),
    ),
]);
const host = z
  .string()
  .min(1)
  .regex(/^(?=.{1,253}$)[A-Za-z0-9](?:[A-Za-z0-9.:-]*[A-Za-z0-9])?$/)
  .refine((value) => !value.includes(".."));
const keyPrefix = z
  .string()
  .max(64)
  .regex(/^[A-Za-z0-9:_./-]*$/);
const servername = z
  .string()
  .regex(/^(?=.{1,253}$)[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?$/);
const pem = z
  .string()
  .max(65536)
  .regex(
    /^-----BEGIN CERTIFICATE-----[A-Za-z0-9+/=\s-]*-----END CERTIFICATE-----\s*$/,
  )
  .refine((value) => !value.includes("PRIVATE KEY"));

/**
 * Persistence of a created instance (provider `persistence_config`, one mode at a time). Absent is
 * the default: no persistence, the selection declares itself volatile. With a mode the instance
 * keeps its data across a restart, and the selection declares `kvPersistence: "persistent"`, so it
 * can be the `durableKv`.
 */
const persistenceSchema = z.discriminatedUnion("mode", [
  z.strictObject({
    mode: z.literal("rdb"),
    /** Period between snapshots; writes since the last one are lost on a failure. */
    snapshotPeriod: z
      .enum(["ONE_HOUR", "SIX_HOURS", "TWELVE_HOURS", "TWENTY_FOUR_HOURS"])
      .optional(),
  }),
  z.strictObject({
    mode: z.literal("aof"),
    /** When appended writes reach disk: `ALWAYS` loses none, `EVERY_SEC` about a second. */
    appendFsync: z.enum(["NEVER", "EVERY_SEC", "ALWAYS"]).optional(),
  }),
]);
const createdSchema = z
  .strictObject({
    /** Prefix of the instance id, `<name>-kv` (default: the stack name; at most 40 characters). */
    name: z
      .string()
      .regex(/^[a-z][a-z0-9-]{0,39}$/)
      .optional(),
    /** Project of the instance and the grants; absent uses the provider's project. */
    project: project.optional(),
    region,
    /**
     * The operator's VPC network and subnetwork: the ones `cloudRun({ vpc: { network, subnetwork } })`
     * names (pass the same values to both). Cloud Run reaches the instance's private endpoint through
     * Direct VPC egress on this network. Leave both unset with `vpc`.
     */
    network: network.optional(),
    subnetwork: subnetwork.optional(),
    /**
     * A network the stack creates (the `private-network` module, through the instance module): a
     * custom-mode VPC and one subnetwork with Private Google Access, no firewall rule. The platform
     * takes it from the instance module's outputs: `vpc: { network: output("kv", "network"),
     * subnetwork: output("kv", "subnetwork") }`, and `vpcAttach: "required"` joins only the services
     * that hold the KV. `nat` adds a Cloud Router and Cloud NAT (billed by the hour; off by default):
     * without it a service whose egress is `all-traffic` has no internet access.
     */
    vpc: z
      .strictObject({
        created: z
          .strictObject({
            /** IPv4 range of the subnetwork, /16 to /26 (default 10.43.0.0/24). */
            cidr: z
              .string()
              .regex(/^(?:[0-9]{1,3}\.){3}[0-9]{1,3}\/(?:1[6-9]|2[0-6])$/)
              .optional(),
            nat: z.boolean().optional(),
          })
          .default({}),
      })
      .optional(),
    /** False when the operator already has a `gcp-memorystore` service connection policy there. */
    createConnectionPolicy: z.boolean().optional(),
    shards: z.number().int().min(1).max(250).optional(),
    replicas: z.number().int().min(0).max(5).optional(),
    nodeType: z
      .enum([
        "SHARED_CORE_NANO",
        "STANDARD_SMALL",
        "HIGHMEM_MEDIUM",
        "HIGHMEM_XLARGE",
      ])
      .optional(),
    /** RDB snapshots or an AOF log (off by default); makes the selection persistent (a durable KV). */
    persistence: persistenceSchema.optional(),
    keyPrefix: keyPrefix.optional(),
    ...tcpTimeoutFields,
    /** The name the certificate carries when it does not carry the endpoint's IP address (verify). */
    servername: servername.optional(),
  })
  .refine(
    (value) =>
      value.vpc === undefined
        ? value.network !== undefined && value.subnetwork !== undefined
        : value.network === undefined && value.subnetwork === undefined,
    {
      message:
        "Give vpc.created, or network and subnetwork (the operator's); never both or neither",
    },
  );

const existingSchema = z
  .strictObject({
    /** The discovery endpoint, a private address or a name on the certificate. */
    host,
    port: z.number().int().min(1).max(65535).default(6379),
    project,
    region,
    /** The instance id the IAM grant is conditioned on. */
    instanceId: z.string().regex(/^[a-z][a-z0-9-]{2,61}[a-z0-9]$/),
    /** The instance's server CA as PEM text or a PEM file the function can read (one is required). */
    caPem: pem.optional(),
    caPath: z.string().min(1).optional(),
    servername: servername.optional(),
    keyPrefix: keyPrefix.optional(),
    ...tcpTimeoutFields,
  })
  .refine(
    (value) => (value.caPem === undefined) !== (value.caPath === undefined),
    {
      message:
        "Give exactly one of caPem and caPath: the instance's CA is not in Node's store",
    },
  );
export type MemorystoreKvOptions = z.input<typeof createdSchema>;
export type MemorystoreExistingOptions = z.input<typeof existingSchema>;

const scope =
  "IAM is the only gate: any principal with roles/memorystore.dbConnectionUser on the instance has full access to it, and errtraq cannot narrow commands or keys.";
const manifest: AdapterManifest = {
  ...redisManifest,
  // TCP to a private address: Cloudflare Workers cannot, so only Node platforms accept this.
  runtimes: ["node"],
  // The platform's service account supplies the access token (metadata server); Cloud Run only.
  // The instance has a private address only, so the services that hold it run in the VPC (`vpc`):
  // the platform must be given the network, and may attach only these services to it.
  requires: ["ambient-credentials", "vpc"],
  capabilities: {
    authorizationScope: scope,
    // Without `persistence` the instance has no RDB or AOF: a cache. A created selection with
    // persistence, and nothing else, declares `persistent` (see `memorystoreKv`).
    kvPersistence: "volatile",
  },
};
const policyCapabilities = {
  read: { primary: out("policies", "read", "primary") },
  write: { primary: out("policies", "write", "primary") },
  delete: { primary: out("policies", "delete", "primary") },
};

/**
 * Memorystore for Valkey created by the stack, on the operator's network or on one the stack
 * creates (`vpc: { created: {} }`), authenticated by IAM (the service account's access token is
 * the password; no secret exists). Runtime `node` on Cloud Run only; the platform must be given the
 * same network (`vpc`) and may attach only the services that hold the KV. Every service that holds the KV
 * receives `roles/memorystore.dbConnectionUser` on the instance, and the endpoint and the server
 * CA as env bindings.
 */
export function memorystoreKv(
  options: MemorystoreKvOptions,
): AdapterSelection<RedisKvConfig>;
/** An existing Memorystore for Valkey instance: only the IAM grant module is created. */
export function memorystoreKv(options: {
  existing: MemorystoreExistingOptions;
}): AdapterSelection<RedisKvConfig>;
export function memorystoreKv(
  options: MemorystoreKvOptions | { existing: MemorystoreExistingOptions },
): AdapterSelection<RedisKvConfig> {
  if ("existing" in options) return existingSelection(options.existing);
  const created = createdSchema.parse(options);
  const config = configSchema.parse({
    transport: "tcp",
    endpointFrom: "bindings",
    auth: { kind: "gcp-iam" },
    tls: {
      caFrom: "bindings",
      ...(created.servername === undefined
        ? {}
        : { servername: created.servername }),
    },
    ...(created.keyPrefix === undefined
      ? {}
      : { keyPrefix: created.keyPrefix }),
    ...tcpTimeouts(created),
  }) as RedisKvConfig;
  const bindings: Binding[] = [
    [REDIS_HOST_BINDING, out("endpoint_address")],
    [REDIS_PORT_BINDING, out("port")],
    [REDIS_CA_BINDING, out("ca_pem")],
  ].map(([name, value]) => ({
    name: name as string,
    kind: "env" as const,
    purpose: "primary",
    value: value as ReturnType<typeof out>,
    slotScoped: true,
  }));
  const infra: InfraDescriptor<RedisKvConfig> = {
    module: {
      provider: "google",
      component: "memorystore",
      outputs: {
        endpoint_address: "string",
        port: "string",
        ca_pem: "string",
        instance_name: "string",
        instance_id: "string",
        network: "string",
        subnetwork: "string",
        policies: { map: { map: "json-document" } },
      },
    },
    inputs: () => ({
      name: created.name ?? stackValue("name"),
      labels: stackValue("tags"),
      project: created.project ?? null,
      region: created.region,
      ...(created.vpc
        ? {
            create_network: true,
            ...(created.vpc.created.cidr === undefined
              ? {}
              : { network_cidr: created.vpc.created.cidr }),
            network_nat: created.vpc.created.nat ?? false,
          }
        : {
            // The refinement guarantees both when `vpc` is absent.
            network: created.network as string | VariableRef,
            subnetwork: created.subnetwork as string | VariableRef,
          }),
      create_connection_policy: created.createConnectionPolicy ?? true,
      shard_count: created.shards ?? 1,
      replica_count: created.replicas ?? 0,
      node_type: created.nodeType ?? "SHARED_CORE_NANO",
      // Only when asked for, so a root without persistence is generated exactly as before.
      ...persistenceInputs(created.persistence),
    }),
    resources: { primary: out("instance_name") },
    capabilities: policyCapabilities,
    bindings,
  };
  return {
    manifest: created.persistence
      ? {
          ...manifest,
          capabilities: {
            ...manifest.capabilities,
            kvPersistence: "persistent",
          },
        }
      : manifest,
    infra,
    runtimeModule: "@moriyoshi/errtraq-kv-redis/tcp",
    config,
  };
}

function persistenceInputs(
  persistence: z.output<typeof persistenceSchema> | undefined,
): Record<string, string> {
  if (!persistence) return {};
  return persistence.mode === "rdb"
    ? {
        persistence_mode: "RDB",
        ...(persistence.snapshotPeriod === undefined
          ? {}
          : { rdb_snapshot_period: persistence.snapshotPeriod }),
      }
    : {
        persistence_mode: "AOF",
        ...(persistence.appendFsync === undefined
          ? {}
          : { aof_append_fsync: persistence.appendFsync }),
      };
}

function existingSelection(
  input: MemorystoreExistingOptions,
): AdapterSelection<RedisKvConfig> {
  const existing = existingSchema.parse(input);
  const config = configSchema.parse({
    transport: "tcp",
    host: existing.host,
    port: existing.port,
    auth: { kind: "gcp-iam" },
    tls: {
      ...(existing.caPem === undefined ? {} : { caPem: existing.caPem }),
      ...(existing.caPath === undefined ? {} : { caPath: existing.caPath }),
      ...(existing.servername === undefined
        ? {}
        : { servername: existing.servername }),
    },
    ...(existing.keyPrefix === undefined
      ? {}
      : { keyPrefix: existing.keyPrefix }),
    ...tcpTimeouts(existing),
  }) as RedisKvConfig;
  // The instance already exists: only the grant is generated, and it must come from the module
  // (the role and condition are never taken from `existing`), so the grant stays on one instance.
  const infra: InfraDescriptor<RedisKvConfig> = {
    module: {
      provider: "google",
      component: "memorystore-iam-access",
      outputs: { policies: { map: { map: "json-document" } } },
    },
    inputs: () => ({
      project: existing.project,
      region: existing.region,
      instance_id: existing.instanceId,
    }),
    resources: { primary: "external" },
    capabilities: policyCapabilities,
    bindings: [],
  };
  return {
    manifest,
    infra,
    runtimeModule: "@moriyoshi/errtraq-kv-redis/tcp",
    config,
  };
}
