import { variable } from "@moriyoshi/errtraq-core";
import { describe, expect, it } from "vitest";
import { assertSafeStackImports } from "../../../../scripts/adapter-stack-check.js";
import { elasticacheKv } from "./elasticache-stack.js";
import { configSchema } from "./stack.js";

const vpc = {
  vpcId: "vpc-12345678",
  subnetIds: variable("SUBNETS"),
  securityGroupIds: ["sg-12345678"],
};

describe("elasticacheKv", () => {
  it("keeps the stack helper's import graph free of runtime code", async () => {
    await assertSafeStackImports(
      new URL("./elasticache-stack.ts", import.meta.url),
    );
  });
  it("declares a node-only IAM selection with no secret and no stored password", () => {
    const selection = elasticacheKv({ region: "us-east-1", vpc });
    expect(selection.manifest).toMatchObject({
      id: "kv-redis",
      kind: "kv",
      runtimes: ["node"],
      requires: ["aws-credentials", "vpc"],
    });
    expect(selection.manifest.adapterAuthorization).toBeUndefined();
    expect(selection.manifest.capabilities.authorizationScope).toMatch(
      /ACL, not errtraq/,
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
    const { infra } = elasticacheKv({ region: "us-east-1", vpc });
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
  it("creates a Valkey cache module with the VPC, and the existing form only the policy", () => {
    const created = elasticacheKv({
      region: "us-east-1",
      vpc,
      keyPrefix: "k:",
    });
    expect(created.infra.module).toMatchObject({
      provider: "aws",
      component: "elasticache",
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
    const existing = elasticacheKv({
      existing: {
        host: "c.serverless.use1.cache.amazonaws.com",
        cacheName: "c",
        user: "u",
        region: "us-east-1",
      },
    });
    expect(existing.infra.module.component).toBe("elasticache-iam-access");
    expect(existing.infra.bindings).toEqual([]);
    expect(Object.keys(existing.infra.module.outputs)).toEqual(["policies"]);
  });
  it("passes the request and open time limits to the runtime config, created or existing, and bounds them", () => {
    const timeouts = { requestTimeoutMs: 2500, openTimeoutMs: 8000 };
    expect(
      elasticacheKv({ region: "us-east-1", vpc, ...timeouts }).config,
    ).toMatchObject(timeouts);
    expect(
      elasticacheKv({
        existing: {
          host: "c.serverless.use1.cache.amazonaws.com",
          cacheName: "c",
          user: "u",
          region: "us-east-1",
          ...timeouts,
        },
      }).config,
    ).toMatchObject(timeouts);
    const plain = elasticacheKv({ region: "us-east-1", vpc }).config;
    expect(plain).not.toHaveProperty("requestTimeoutMs");
    expect(plain).not.toHaveProperty("openTimeoutMs");
    expect(() =>
      elasticacheKv({ region: "us-east-1", vpc, openTimeoutMs: 0 }),
    ).toThrow();
    expect(() =>
      elasticacheKv({ region: "us-east-1", vpc, openTimeoutMs: 120001 }),
    ).toThrow();
    expect(() =>
      elasticacheKv({ region: "us-east-1", vpc, requestTimeoutMs: 60001 }),
    ).toThrow();
  });
  it("gives named roles their own user, policy and binding, and withholds the shared user from them", () => {
    const selection = elasticacheKv({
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
    // What each user can do, for validation against the requirement rows: write includes read.
    expect(selection.infra.roleCapabilities).toEqual({
      api: ["read"],
      ingest: ["read", "write"],
    });
    expect(
      elasticacheKv({ region: "us-east-1", vpc, roleUsers: { api: ["write"] } })
        .infra.roleCapabilities,
    ).toEqual({ api: ["read", "write"] });
    expect(
      elasticacheKv({ region: "us-east-1", vpc }).infra.roleCapabilities,
    ).toBeUndefined();
    // Every kv-redis binding may be delivered under a scoped name when both KV slots collide.
    expect(selection.infra.bindings.every((b) => b.slotScoped === true)).toBe(
      true,
    );
    expect(selection.infra.module.outputs.role_user_names).toEqual({
      map: "string",
    });
    expect(selection.manifest.capabilities.authorizationScope).toMatch(
      /roles ingest, api connection.*ACL, not errtraq/s,
    );
    // The same stack without roleUsers is unchanged.
    const plain = elasticacheKv({ region: "us-east-1", vpc });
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
  it("rejects malformed roleUsers and roleUsers on an existing cache", () => {
    for (const roleUsers of [
      { bootstrap: ["read"] },
      { api: [] },
      { api: ["admin"] },
      { api: ["read", "read"] },
      { api: "read" },
    ])
      expect(
        () => elasticacheKv({ region: "us-east-1", vpc, roleUsers } as never),
        JSON.stringify(roleUsers),
      ).toThrow();
    expect(() =>
      elasticacheKv({
        existing: {
          host: "c.serverless.use1.cache.amazonaws.com",
          cacheName: "c",
          user: "u",
          region: "us-east-1",
        },
        roleUsers: { api: ["read"] },
      } as never),
    ).toThrow(/does not support roleUsers/);
  });
});
