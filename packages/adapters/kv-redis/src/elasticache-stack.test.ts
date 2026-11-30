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
});
