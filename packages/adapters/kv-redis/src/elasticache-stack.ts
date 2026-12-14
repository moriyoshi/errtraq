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
 * `vpcSecurityGroupIds` name: pass the same variables to both. The cache is placed in `subnetIds`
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
 * A VPC the stack creates (the `private-network` module, through the cache module): private subnets
 * in two zones, gateway endpoints for S3 and DynamoDB, interface endpoints for SQS and Secrets
 * Manager, and a security group for the functions. The platform takes its network from the cache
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
export type ElasticacheVpc = z.input<typeof vpcSchema>;
const createdSchema = z.strictObject({
  /** Prefix of the cache, user and group names (default: the stack name). At most 29 characters. */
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
  /** Customer-managed KMS key (id or ARN) that encrypts the cache at rest; default: AWS-owned. */
  kmsKeyId: z.union([variableRef, z.string().min(1)]).optional(),
  /** Cost caps of the serverless cache (the data limit in GB, the compute limit in ECPU/s). */
  maxDataGb: z.number().int().min(1).max(5000).optional(),
  maxEcpuPerSecond: z.number().int().min(1000).max(15000000).optional(),
});
const existingSchema = z.strictObject({
  /** The cache's DNS name (the endpoint address, not an IP: the certificate names it). */
  host,
  port: z.number().int().min(1).max(65535).default(6379),
  /** The serverless cache name the IAM token is signed for. */
  cacheName: z.string().regex(/^[a-z][a-z0-9-]{0,39}$/),
  /** The IAM-authenticated user of the cache's user group; its id equals its name (verify). */
  user: z.string().regex(/^[a-z][a-z0-9-]{0,39}$/),
  region,
  keyPrefix: keyPrefix.optional(),
  ...tcpTimeoutFields,
});
export type ElasticacheKvOptions = z.input<typeof createdSchema>;
export type ElasticacheExistingOptions = z.input<typeof existingSchema>;

const scope =
  "IAM grants connect to one cache user; that user's ACL, not errtraq, limits it to GET, SET, DEL, EVAL, INCRBY and PEXPIRE on the key prefix. Without per-role users every role that holds the KV shares it, and IAM cannot tell a read from a write.";
const manifest: AdapterManifest = {
  ...redisManifest,
  // TCP into a VPC: Cloudflare Workers cannot, so only Node platforms accept this selection.
  runtimes: ["node"],
  // The function's credentials sign the token; no password and no secret binding exist. The cache
  // has a private address only, so the functions that hold it run in the VPC (`vpc`): the platform
  // must be given the network, and attaches only these functions to it.
  requires: ["aws-credentials", "vpc"],
  capabilities: {
    authorizationScope: scope,
    // ElastiCache Serverless is a cache: scheduled snapshots only, no transaction log.
    kvPersistence: "volatile",
  },
};
const policyCapabilities = {
  // All three module outputs are the same IAM Connect policy; the cache user's ACL enforces the
  // command split. Reuse one output so deployment attaches it only once per function.
  read: { primary: out("policies", "read", "primary") },
  write: { primary: out("policies", "read", "primary") },
  delete: { primary: out("policies", "read", "primary") },
};

/**
 * ElastiCache Serverless (Valkey) created by the stack, in the operator's VPC or in one the stack
 * creates (`vpc: { created: {} }`), authenticated by IAM. Runtime `node` only (TCP); the Lambda
 * platform must be given the same VPC, and attaches only the functions that hold the KV to it.
 * Every role that holds the KV receives `elasticache:Connect` on the cache and its user, and the
 * endpoint as env bindings.
 */
export function elasticacheKv(
  options: ElasticacheKvOptions,
): AdapterSelection<RedisKvConfig>;
/** An existing ElastiCache Serverless cache: only the IAM policy module is created. */
export function elasticacheKv(options: {
  existing: ElasticacheExistingOptions;
}): AdapterSelection<RedisKvConfig>;
export function elasticacheKv(
  options: ElasticacheKvOptions | { existing: ElasticacheExistingOptions },
): AdapterSelection<RedisKvConfig> {
  if ("existing" in options) {
    if ("roleUsers" in options)
      throw new Error(
        "elasticacheKv `existing` does not support roleUsers: the users of a cache that errtraq did not create are managed outside it, and only the shared user's connect policy is generated",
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
      service: "elasticache",
      region: created.region,
      serverless: true,
    },
    ...(created.keyPrefix === undefined
      ? {}
      : { keyPrefix: created.keyPrefix }),
    ...tcpTimeouts(created),
  }) as RedisKvConfig;
  const bindings: Binding[] = [
    [REDIS_HOST_BINDING, out("endpoint_address")],
    [REDIS_PORT_BINDING, out("port")],
    [REDIS_CACHE_NAME_BINDING, out("cache_name")],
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
      component: "elasticache",
      outputs: {
        endpoint_address: "string",
        port: "string",
        cache_name: "string",
        cache_arn: "string",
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
      kms_key_id: created.kmsKeyId ?? null,
      max_data_gb: created.maxDataGb ?? null,
      max_ecpu_per_second: created.maxEcpuPerSecond ?? null,
    }),
    resources: { primary: out("cache_arn") },
    capabilities: policyCapabilities,
    bindings,
  };
  return {
    manifest: roleUsers.length
      ? {
          ...manifest,
          capabilities: {
            ...manifest.capabilities,
            authorizationScope: roleUsersScope("cache", roleUsers, scope),
          },
        }
      : manifest,
    infra: withRoleUsers(infra, roleUsers),
    runtimeModule: "@moriyoshi/errtraq-kv-redis/tcp",
    config,
  };
}

function existingSelection(
  input: ElasticacheExistingOptions,
): AdapterSelection<RedisKvConfig> {
  const existing = existingSchema.parse(input);
  const config = configSchema.parse({
    transport: "tcp",
    host: existing.host,
    port: existing.port,
    auth: {
      kind: "aws-iam",
      service: "elasticache",
      cacheName: existing.cacheName,
      user: existing.user,
      region: existing.region,
      serverless: true,
    },
    ...(existing.keyPrefix === undefined
      ? {}
      : { keyPrefix: existing.keyPrefix }),
    ...tcpTimeouts(existing),
  }) as RedisKvConfig;
  // The cache already exists: only the connect policy is generated, and it must come from the
  // module (the policy text is never taken from `existing`), so least privilege survives.
  const infra: InfraDescriptor<RedisKvConfig> = {
    module: {
      provider: "aws",
      component: "elasticache-iam-access",
      outputs: { policies: { map: { map: "json-document" } } },
    },
    inputs: () => ({
      cache_name: existing.cacheName,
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
