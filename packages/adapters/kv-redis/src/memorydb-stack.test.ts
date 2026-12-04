import { variable } from "@moriyoshi/errtraq-core";
import { describe, expect, it } from "vitest";
import { assertSafeStackImports } from "../../../../scripts/adapter-stack-check.js";
import { memorydbKv } from "./memorydb-stack.js";
import { configSchema } from "./stack.js";

const vpc = {
  vpcId: "vpc-12345678",
  subnetIds: variable("SUBNETS"),
  securityGroupIds: ["sg-12345678"],
};

describe("memorydbKv", () => {
  it("keeps the stack helper's import graph free of runtime code", async () => {
    await assertSafeStackImports(
      new URL("./memorydb-stack.ts", import.meta.url),
    );
  });
  it("declares a node-only IAM selection with no secret and no stored password", () => {
    const selection = memorydbKv({ region: "us-east-1", vpc });
    expect(selection.manifest).toMatchObject({
      id: "kv-redis",
      kind: "kv",
      runtimes: ["node"],
      requires: ["aws-credentials", "vpc"],
    });
    expect(selection.manifest.adapterAuthorization).toBeUndefined();
    expect(selection.manifest.capabilities.authorizationScope).toMatch(
      /MemoryDB user.*ACL, not errtraq/,
    );
    expect(selection.infra.bindings.map((b) => [b.name, b.kind])).toEqual([
      ["ERRTRAQ_KV_REDIS_HOST", "env"],
      ["ERRTRAQ_KV_REDIS_PORT", "env"],
      ["ERRTRAQ_KV_REDIS_CACHE_NAME", "env"],
      ["ERRTRAQ_KV_REDIS_USER", "env"],
    ]);
    expect(configSchema.safeParse(selection.config).success).toBe(true);
    expect(JSON.stringify(selection.config)).not.toMatch(/password/i);
    expect(selection.infra.bindings.some((b) => b.kind === "secret")).toBe(
      false,
    );
  });
  it("grants read, write and delete through the one module policy", () => {
    const { infra } = memorydbKv({ region: "us-east-1", vpc });
    expect(Object.keys(infra.capabilities).sort()).toEqual([
      "delete",
      "read",
      "write",
    ]);
    for (const [capability, rows] of Object.entries(infra.capabilities))
      expect(rows.primary).toMatchObject({
        name: "policies",
        path: [capability, "primary"],
      });
  });
  it("creates a MemoryDB cluster module with the VPC, and the existing form only the policy", () => {
    const created = memorydbKv({
      region: "us-east-1",
      vpc,
      keyPrefix: "k:",
    });
    expect(created.infra.module).toMatchObject({
      provider: "aws",
      component: "memorydb",
    });
    expect(
      created.infra.inputs(created.config as never, {
        functions: [],
        triggers: [],
      }),
    ).toMatchObject({
      region: "us-east-1",
      vpc_id: "vpc-12345678",
      client_security_group_ids: ["sg-12345678"],
      key_prefix: "k:",
    });
    const existing = memorydbKv({
      existing: {
        host: "clustercfg.c.abc.memorydb.us-east-1.amazonaws.com",
        clusterName: "c",
        user: "u",
        region: "us-east-1",
      },
    });
    expect(existing.infra.module.component).toBe("memorydb-iam-access");
    expect(existing.infra.bindings).toEqual([]);
    expect(Object.keys(existing.infra.module.outputs)).toEqual(["policies"]);
  });
  it("passes the request and open time limits to the runtime config, created or existing, and bounds them", () => {
    const timeouts = { requestTimeoutMs: 2500, openTimeoutMs: 8000 };
    expect(
      memorydbKv({ region: "us-east-1", vpc, ...timeouts }).config,
    ).toMatchObject(timeouts);
    expect(
      memorydbKv({
        existing: {
          host: "clustercfg.c.abc.memorydb.us-east-1.amazonaws.com",
          clusterName: "c",
          user: "u",
          region: "us-east-1",
          ...timeouts,
        },
      }).config,
    ).toMatchObject(timeouts);
    const plain = memorydbKv({ region: "us-east-1", vpc }).config;
    expect(plain).not.toHaveProperty("requestTimeoutMs");
    expect(plain).not.toHaveProperty("openTimeoutMs");
    expect(() =>
      memorydbKv({ region: "us-east-1", vpc, openTimeoutMs: 0 }),
    ).toThrow();
    expect(() =>
      memorydbKv({ region: "us-east-1", vpc, openTimeoutMs: 120001 }),
    ).toThrow();
    expect(() =>
      memorydbKv({ region: "us-east-1", vpc, requestTimeoutMs: 60001 }),
    ).toThrow();
  });
  it("configures the MemoryDB token service without ResourceType inputs", () => {
    const created = memorydbKv({ region: "us-east-1", vpc });
    expect(created.config).toMatchObject({
      transport: "tcp",
      endpointFrom: "bindings",
      auth: { kind: "aws-iam", service: "memorydb", region: "us-east-1" },
    });
    expect(JSON.stringify(created.config)).not.toContain("serverless");
    const existing = memorydbKv({
      existing: {
        host: "clustercfg.c.abc.memorydb.us-east-1.amazonaws.com",
        clusterName: "c",
        user: "u",
        region: "us-east-1",
      },
    });
    expect(existing.config).toMatchObject({
      host: "clustercfg.c.abc.memorydb.us-east-1.amazonaws.com",
      auth: { kind: "aws-iam", service: "memorydb", cacheName: "c", user: "u" },
    });
    expect(JSON.stringify(existing.config)).not.toContain("serverless");
  });
  it("creates the network with vpc: { created }, no NAT unless asked", () => {
    const plain = memorydbKv({ region: "us-east-1", vpc: { created: {} } });
    const inputs = plain.infra.inputs(plain.config as never, {
      functions: [],
      triggers: [],
    });
    expect(inputs).toMatchObject({ create_network: true, network_nat: false });
    expect(inputs).not.toHaveProperty("vpc_id");
    expect(inputs).not.toHaveProperty("subnet_ids");
    const nat = memorydbKv({
      region: "us-east-1",
      vpc: { created: { cidr: "10.9.0.0/16", nat: true } },
    });
    expect(
      nat.infra.inputs(nat.config as never, { functions: [], triggers: [] }),
    ).toMatchObject({
      create_network: true,
      network_cidr: "10.9.0.0/16",
      network_nat: true,
    });
  });
  it("passes sizing and the KMS key to the module and leaves defaults to it", () => {
    const sized = memorydbKv({
      region: "us-east-1",
      vpc,
      nodeType: "db.r7g.large",
      numShards: 2,
      numReplicasPerShard: 0,
      snapshotRetentionLimit: 0,
      kmsKeyArn: "arn:aws:kms:us-east-1:123456789012:key/abc",
    });
    expect(
      sized.infra.inputs(sized.config as never, {
        functions: [],
        triggers: [],
      }),
    ).toMatchObject({
      node_type: "db.r7g.large",
      num_shards: 2,
      num_replicas_per_shard: 0,
      snapshot_retention_limit: 0,
      kms_key_arn: "arn:aws:kms:us-east-1:123456789012:key/abc",
    });
    const plain = memorydbKv({ region: "us-east-1", vpc });
    const inputs = plain.infra.inputs(plain.config as never, {
      functions: [],
      triggers: [],
    });
    expect(inputs).not.toHaveProperty("node_type");
    expect(inputs.kms_key_arn).toBeNull();
  });
  it("rejects wildcard-ish or malformed options", () => {
    expect(() =>
      memorydbKv({ region: "us-east-1", vpc, nodeType: "cache.t4g.small" }),
    ).toThrow();
    expect(() =>
      memorydbKv({ region: "us-east-1", vpc, keyPrefix: "a ~* +@all" }),
    ).toThrow();
    expect(() =>
      memorydbKv({
        region: "us-east-1",
        vpc: {
          vpcId: "default",
          subnetIds: ["subnet-12345678"],
          securityGroupIds: ["*"],
        },
      }),
    ).toThrow();
  });
  it("gives named roles their own user, policy and binding, and withholds the shared user from them", () => {
    const selection = memorydbKv({
      region: "us-east-1",
      vpc,
      roleUsers: { api: ["read"], ingest: ["read", "write"] },
    });
    expect(
      selection.infra.inputs(selection.config as never, {
        functions: [],
        triggers: [],
      }),
    ).toMatchObject({
      role_users: { api: ["read"], ingest: ["read", "write"] },
    });
    expect(Object.keys(selection.infra.rolePolicies ?? {}).sort()).toEqual([
      "api",
      "ingest",
    ]);
    expect(selection.infra.rolePolicies?.api).toMatchObject({
      name: "policies",
      path: ["role-api", "primary"],
    });
    const users = selection.infra.bindings.filter(
      (binding) => binding.name === "ERRTRAQ_KV_REDIS_USER",
    );
    expect(users.map((binding) => binding.dedicatedTo)).toEqual([
      undefined,
      "ingest",
      "api",
    ]);
    expect(users[0]?.withheldWhenDedicated).toBe(true);
    for (const binding of users.slice(1)) {
      expect(binding.withheldFrom).toEqual(["bootstrap"]);
      expect(binding.value).toMatchObject({ name: "role_user_names" });
    }
    expect(selection.infra.module.outputs.role_user_names).toEqual({
      map: "string",
    });
    expect(selection.manifest.capabilities.authorizationScope).toMatch(
      /roles ingest, api connection.*ACL, not errtraq/s,
    );
    // The same stack without roleUsers is unchanged.
    const plain = memorydbKv({ region: "us-east-1", vpc });
    expect(plain.infra.rolePolicies).toBeUndefined();
    expect(
      plain.infra.inputs(plain.config as never, {
        functions: [],
        triggers: [],
      }),
    ).not.toHaveProperty("role_users");
    expect(plain.infra.bindings.some((b) => b.dedicatedTo)).toBe(false);
    expect(plain.infra.bindings.some((b) => b.withheldWhenDedicated)).toBe(
      false,
    );
  });
  it("rejects malformed roleUsers and roleUsers on an existing cluster", () => {
    for (const roleUsers of [
      { bootstrap: ["read"] },
      { api: [] },
      { api: ["admin"] },
      { api: ["read", "read"] },
      { api: "read" },
    ])
      expect(
        () => memorydbKv({ region: "us-east-1", vpc, roleUsers } as never),
        JSON.stringify(roleUsers),
      ).toThrow();
    expect(() =>
      memorydbKv({
        existing: {
          host: "c.memorydb.us-east-1.amazonaws.com",
          clusterName: "c",
          user: "u",
          region: "us-east-1",
        },
        roleUsers: { api: ["read"] },
      } as never),
    ).toThrow(/does not support roleUsers/);
  });
});
