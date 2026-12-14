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
  normaliseRoleUsers,
  roleUsersInput,
  roleUsersSchema,
  roleUsersScope,
  withRoleUsers,
} from "./role-users.js";
import {
  configSchema,
  REDIS_CACHE_NAME_BINDING,
  REDIS_HOST_BINDING,
  REDIS_PORT_BINDING,
  REDIS_USER_BINDING,
  type RedisKvConfig,
  manifest as redisManifest,
  tcpTimeoutFields,
  tcpTimeouts,
} from "./stack.js";

const variableRef = z.custom<VariableRef>(isVariableRef);
const listOrVariable = <T extends z.ZodType>(item: T, max: number) =>
  z.union([variableRef, z.array(item).min(1).max(max)]);
// An id as the AWS console prints it (`vpc-0123abcd`, `subnet-...`, `sg-...`); no wildcard fits.
const id = (prefix: string) =>
  z.string().regex(new RegExp(`^${prefix}-[a-f0-9]{8}(?:[a-f0-9]{9})?$`));
const region = z.string().regex(/^[a-z]{2}(-[a-z0-9]+)+-[0-9]+$/);
const host = z
  .string()
  .min(1)
  .regex(/^(?=.{1,253}$)[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?$/)
  .refine((value) => !value.includes(".."));
const keyPrefix = z
  .string()
  .max(64)
  .regex(/^[A-Za-z0-9:_./-]*$/);

/**
 * The operator's VPC (slice 2), the same one the platform's `vpcSubnetIds` and
 * `vpcSecurityGroupIds` name: pass the same variables to both. The cluster is placed in `subnetIds`
 * (two or more availability zones, verify) and accepts port 6379 from `securityGroupIds`, which are
 * the security groups the functions run in. A function in a VPC has no internet egress without a
 * NAT gateway or VPC endpoints (the stack does not create either); see docs.
 */
const operatorVpcSchema = z.strictObject({
  vpcId: z.union([variableRef, id("vpc")]),
  subnetIds: listOrVariable(id("subnet"), 16),
  securityGroupIds: listOrVariable(id("sg"), 5),
});
/**
 * A VPC the stack creates (the `private-network` module, through the cluster module): private subnets
 * in two zones, gateway endpoints for S3 and DynamoDB, interface endpoints for SQS and Secrets
 * Manager, and a security group for the functions. The platform takes its network from the cluster
 * module's outputs: `vpcSubnetIds: output("kv", "subnet_ids")` and `vpcSecurityGroupIds:
 * output("kv", "client_security_group_ids")`. `nat` adds ONE NAT gateway (about 33 USD a month plus
 * traffic) and is off by default: functions in the VPC then reach only AWS through the endpoints.
 */
const createdVpcSchema = z.strictObject({
  created: z
    .strictObject({
      /** IPv4 range of the VPC, /16 to /20 (default 10.42.0.0/16). */
      cidr: z
        .string()
        .regex(/^(?:[0-9]{1,3}\.){3}[0-9]{1,3}\/(?:1[6-9]|20)$/)
        .optional(),
      nat: z.boolean().optional(),
    })
    .default({}),
});
const vpcSchema = z.union([operatorVpcSchema, createdVpcSchema]);
export type MemorydbVpc = z.input<typeof vpcSchema>;
const createdSchema = z.strictObject({
  /** Prefix of the cluster, user, ACL and subnet group names (default: the stack name). At most 29 characters. */
  name: z
    .string()
    .regex(/^[a-z][a-z0-9-]{0,28}$/)
    .optional(),
  region,
  vpc: vpcSchema,
  /** Prepended to every key; it also narrows the IAM user's key pattern to `<prefix>*`. */
  keyPrefix: keyPrefix.optional(),
  ...tcpTimeoutFields,
  /**
   * An IAM user of its own per role, with an ACL limited to the commands of the capabilities listed
   * for the role (`api: ["read"]` gets GET only). A function that hosts exactly that role connects
   * as that user; the bootstrap function and functions that host several roles keep the shared
   * user. List what the role's code does: a missing command fails with NOPERM at runtime.
   */
  roleUsers: roleUsersSchema.optional(),
  /** Customer-managed KMS key ARN that encrypts the cluster at rest; default: AWS-owned. */
  kmsKeyArn: z.union([variableRef, z.string().min(1)]).optional(),
  /** Node type of every node (default `db.t4g.small`, verify the smallest on offer). */
  nodeType: z
    .string()
    .regex(/^db\.[a-z0-9]+\.[a-z0-9]+$/)
    .optional(),
  /** Shards (default 1) and replicas per shard (default 1: durable across a zone failure). */
  numShards: z.number().int().min(1).max(500).optional(),
  numReplicasPerShard: z.number().int().min(0).max(5).optional(),
  /** Days of automatic snapshots (default 1); 0 disables them. */
  snapshotRetentionLimit: z.number().int().min(0).max(35).optional(),
});
const existingSchema = z.strictObject({
  /** The cluster's configuration endpoint DNS name (not an IP: the certificate names it). */
  host,
  port: z.number().int().min(1).max(65535).default(6379),
  /** The cluster name the IAM token is signed for. */
  clusterName: z.string().regex(/^[a-z][a-z0-9-]{0,39}$/),
  /** The IAM-authenticated user in the cluster's ACL; its id equals its name (verify). */
  user: z.string().regex(/^[a-z][a-z0-9-]{0,39}$/),
  region,
  keyPrefix: keyPrefix.optional(),
  ...tcpTimeoutFields,
});
export type MemorydbKvOptions = z.input<typeof createdSchema>;
export type MemorydbExistingOptions = z.input<typeof existingSchema>;

const scope =
  "IAM grants connect to one MemoryDB user; that user's ACL, not errtraq, limits it to GET, SET, DEL, EVAL, INCRBY and PEXPIRE on the key prefix. Without per-role users every role that holds the KV shares it, and IAM cannot tell a read from a write.";
const manifest: AdapterManifest = {
  ...redisManifest,
  // TCP into a VPC: Cloudflare Workers cannot, so only Node platforms accept this selection.
  runtimes: ["node"],
  // The function's credentials sign the token; no password and no secret binding exist. The cluster
  // has a private address only, so the functions that hold it run in the VPC (`vpc`): the platform
  // must be given the network, and attaches only these functions to it.
  requires: ["aws-credentials", "vpc"],
  capabilities: {
    authorizationScope: scope,
    // MemoryDB is durable through its Multi-AZ transaction log.
    kvPersistence: "persistent",
  },
};
const policyCapabilities = {
  // IAM only permits connecting; the user's ACL distinguishes commands. Every module capability
  // has the same policy, so one reference avoids duplicate attachments.
  read: { primary: out("policies", "read", "primary") },
  write: { primary: out("policies", "read", "primary") },
  delete: { primary: out("policies", "read", "primary") },
};

/**
 * A MemoryDB (Valkey) cluster created by the stack, in the operator's VPC or in one the stack
 * creates (`vpc: { created: {} }`), authenticated by IAM. Runtime `node` only (TCP); the Lambda
 * platform must be given the same VPC, and attaches only the functions that hold the KV to it.
 * Every role that holds the KV receives `memorydb:Connect` on the cluster and its user, and the
 * endpoint as env bindings.
 */
export function memorydbKv(
  options: MemorydbKvOptions,
): AdapterSelection<RedisKvConfig>;
/** An existing MemoryDB cluster: only the IAM policy module is created. */
export function memorydbKv(options: {
  existing: MemorydbExistingOptions;
}): AdapterSelection<RedisKvConfig>;
export function memorydbKv(
  options: MemorydbKvOptions | { existing: MemorydbExistingOptions },
): AdapterSelection<RedisKvConfig> {
  if ("existing" in options) {
    if ("roleUsers" in options)
      throw new Error(
        "memorydbKv `existing` does not support roleUsers: the users of a cluster that errtraq did not create are managed outside it, and only the shared user's connect policy is generated",
      );
    return existingSelection(options.existing);
  }
  const created = createdSchema.parse(options);
  const roleUsers = normaliseRoleUsers(created.roleUsers);
  const config = configSchema.parse({
    transport: "tcp",
    endpointFrom: "bindings",
    auth: {
      kind: "aws-iam",
      service: "memorydb",
      region: created.region,
    },
    ...(created.keyPrefix === undefined
      ? {}
      : { keyPrefix: created.keyPrefix }),
    ...tcpTimeouts(created),
  }) as RedisKvConfig;
  const bindings: Binding[] = [
    [REDIS_HOST_BINDING, out("endpoint_address")],
    [REDIS_PORT_BINDING, out("port")],
    [REDIS_CACHE_NAME_BINDING, out("cluster_name")],
    [REDIS_USER_BINDING, out("user_name")],
  ].map(([name, value]) => ({
    name: name as string,
    kind: "env" as const,
    purpose: "primary",
    value: value as ReturnType<typeof out>,
    slotScoped: true,
  }));
  const infra: InfraDescriptor<RedisKvConfig> = {
    module: {
      provider: "aws",
      component: "memorydb",
      outputs: {
        endpoint_address: "string",
        port: "string",
        cluster_name: "string",
        cluster_arn: "string",
        user_name: "string",
        server_security_group_id: "string",
        vpc_id: "string",
        subnet_ids: "string[]",
        client_security_group_ids: "string[]",
        policies: { map: { map: "json-document" } },
        role_user_names: { map: "string" },
      },
    },
    inputs: () => ({
      name: created.name ?? stackValue("name"),
      tags: stackValue("tags"),
      region: created.region,
      ...("created" in created.vpc
        ? {
            create_network: true,
            ...(created.vpc.created.cidr === undefined
              ? {}
              : { network_cidr: created.vpc.created.cidr }),
            network_nat: created.vpc.created.nat ?? false,
          }
        : {
            vpc_id: created.vpc.vpcId,
            subnet_ids: created.vpc.subnetIds,
            client_security_group_ids: created.vpc.securityGroupIds,
          }),
      ...roleUsersInput(roleUsers),
      key_prefix: created.keyPrefix ?? "",
      kms_key_arn: created.kmsKeyArn ?? null,
      ...(created.nodeType === undefined
        ? {}
        : { node_type: created.nodeType }),
      ...(created.numShards === undefined
        ? {}
        : { num_shards: created.numShards }),
      ...(created.numReplicasPerShard === undefined
        ? {}
        : { num_replicas_per_shard: created.numReplicasPerShard }),
      ...(created.snapshotRetentionLimit === undefined
        ? {}
        : { snapshot_retention_limit: created.snapshotRetentionLimit }),
    }),
    resources: { primary: out("cluster_arn") },
    capabilities: policyCapabilities,
    bindings,
  };
  return {
    manifest: roleUsers.length
      ? {
          ...manifest,
          capabilities: {
            ...manifest.capabilities,
            authorizationScope: roleUsersScope("cluster", roleUsers, scope),
          },
        }
      : manifest,
    infra: withRoleUsers(infra, roleUsers),
    runtimeModule: "@moriyoshi/errtraq-kv-redis/tcp",
    config,
  };
}

function existingSelection(
  input: MemorydbExistingOptions,
): AdapterSelection<RedisKvConfig> {
  const existing = existingSchema.parse(input);
  const config = configSchema.parse({
    transport: "tcp",
    host: existing.host,
    port: existing.port,
    auth: {
      kind: "aws-iam",
      service: "memorydb",
      cacheName: existing.clusterName,
      user: existing.user,
      region: existing.region,
    },
    ...(existing.keyPrefix === undefined
      ? {}
      : { keyPrefix: existing.keyPrefix }),
    ...tcpTimeouts(existing),
  }) as RedisKvConfig;
  // The cluster already exists: only the connect policy is generated, and it must come from the
  // module (the policy text is never taken from `existing`), so least privilege survives.
  const infra: InfraDescriptor<RedisKvConfig> = {
    module: {
      provider: "aws",
      component: "memorydb-iam-access",
      outputs: { policies: { map: { map: "json-document" } } },
    },
    inputs: () => ({
      cluster_name: existing.clusterName,
      user_name: existing.user,
      region: existing.region,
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
