import {
  deriveDeployment,
  resolveStack,
  type StackConfig,
  validateStack,
  variable,
} from "@moriyoshi/errtraq-core";
import { elasticacheKv } from "@moriyoshi/errtraq-kv-redis/elasticache/stack";
import { describe, expect, it } from "vitest";
import { generate } from "../packages/infra-gen/src/index.js";
import created from "./aws-elasticache.js";
import existing from "./aws-elasticache-existing.js";
import cloudflare from "./cloudflare.js";

const copy = (stack: object) =>
  Object.fromEntries(Object.entries(stack)) as StackConfig;
const messages = (stack: StackConfig) =>
  validateStack(stack).map((issue) => `${issue.path}: ${issue.message}`);
const policyOf = (reference: string) => /module\.kv\.policies/.test(reference);
function root(stack: Parameters<typeof generate>[0]) {
  const view = deriveDeployment(stack);
  const result = generate(stack, {
    outputDirectory: "infra/generated/example",
    modulesDirectory: "infra/modules",
    generationEnv: {},
    artifactPaths: Object.fromEntries(
      view.functions.map((fn) => [fn.id, `build/${fn.id}.mjs`]),
    ),
  });
  if (result.kind !== "terraform") throw new Error("expected terraform");
  return {
    view,
    text: result.files["main.tf.json"] ?? "",
    json: JSON.parse(result.files["main.tf.json"] ?? "{}") as {
      module: Record<string, Record<string, unknown>>;
    },
  };
}
type FunctionJson = {
  environment: Record<string, string>;
  policies: string[];
  secrets: Record<string, unknown>;
  secret_reads: unknown[];
};
const functionsOf = (json: ReturnType<typeof root>["json"]) =>
  Object.values(
    json.module.platform?.functions as Record<string, FunctionJson>,
  );

describe("ElastiCache KV example stacks", () => {
  it("validates the created cache and the existing endpoint on Lambda", () => {
    expect(messages(created)).toEqual([]);
    expect(messages(existing)).toEqual([]);
    expect(created.kv.manifest.runtimes).toEqual(["node"]);
    expect(created.kv.manifest.requires).toEqual(["aws-credentials"]);
    expect(created.kv.manifest.adapterAuthorization).toBeUndefined();
    expect(created.kv.runtimeModule).toBe("@moriyoshi/errtraq-kv-redis/tcp");
  });
  it("rejects Workers, which cannot open a TCP connection into a VPC", () => {
    const workers = messages({ ...copy(cloudflare), kv: created.kv });
    expect(workers.join("\n")).toMatch(/runtime/i);
    expect(workers.join("\n")).toMatch(/aws-credentials/);
  });
  it("creates the cache in the operator's VPC and generates the Terraform module", () => {
    const { json, text } = root(created);
    expect(json.module.kv).toEqual({
      source: "../../modules/aws/elasticache",
      name: "aws-elasticache",
      tags: { app: "errtraq" },
      region: "us-east-1",
      vpc_id: "$" + "{var.VPC_ID}",
      subnet_ids: "$" + "{var.SUBNETS}",
      client_security_group_ids: "$" + "{var.SECURITY_GROUPS}",
      key_prefix: "",
      kms_key_id: null,
      max_data_gb: null,
      max_ecpu_per_second: null,
    });
    // The functions run in the same subnets and security groups the cache accepts.
    expect(json.module.platform?.vpc_subnet_ids).toBe("$" + "{var.SUBNETS}");
    expect(json.module.platform?.vpc_security_group_ids).toBe(
      "$" + "{var.SECURITY_GROUPS}",
    );
    expect(text).not.toContain("redis://");
    expect(text).not.toMatch(/password/i);
  });
  it("gives every function holding the KV the endpoint bindings and the connect policy", () => {
    const { json, view } = root(created);
    const holders = functionsOf(json).filter(
      (fn) => fn.environment.ERRTRAQ_KV_REDIS_HOST,
    );
    expect(holders.length).toBeGreaterThan(0);
    for (const fn of holders) {
      expect(fn.environment).toMatchObject({
        ERRTRAQ_KV_REDIS_HOST: "$" + "{module.kv.endpoint_address}",
        ERRTRAQ_KV_REDIS_PORT: "$" + "{module.kv.port}",
        ERRTRAQ_KV_REDIS_CACHE_NAME: "$" + "{module.kv.cache_name}",
        ERRTRAQ_KV_REDIS_USER: "$" + "{module.kv.user_name}",
      });
      expect(fn.policies.some(policyOf)).toBe(true);
      // No password and no secret of any kind: the token is signed from the function's role.
      expect(fn.secrets).toEqual({});
      expect(fn.secret_reads).toEqual([]);
    }
    // A function without a KV grant gets neither the bindings nor the policy.
    for (const fn of functionsOf(json).filter(
      (item) => !item.environment.ERRTRAQ_KV_REDIS_HOST,
    ))
      expect(fn.policies.some(policyOf)).toBe(false);
    const grants = view.functions.flatMap((fn) =>
      fn.policies.filter((grant) => grant.selection === "kv"),
    );
    expect(grants.length).toBeGreaterThan(0);
    for (const grant of grants)
      expect(grant.policyOutput?.path?.[1]).toBe("primary");
  });
  it("matches the generated Terraform of the created cache", () => {
    const { json } = root(created);
    const ingest = functionsOf(json).find(
      (fn) => fn.environment.ERRTRAQ_KV_REDIS_HOST,
    );
    expect({
      kv: json.module.kv,
      kvEnvironment: Object.fromEntries(
        Object.entries(ingest?.environment ?? {}).filter(([name]) =>
          name.startsWith("ERRTRAQ_KV_"),
        ),
      ),
      kvPolicies: ingest?.policies.filter(policyOf),
    }).toMatchSnapshot();
  });
  it("creates only the connect policy for an existing endpoint, with the endpoint in the runtime config", () => {
    const { json, text } = root(existing);
    expect(json.module.kv).toEqual({
      source: "../../modules/aws/elasticache-iam-access",
      cache_name: "kv",
      user_name: "errtraq",
      region: "us-east-1",
    });
    expect(text).not.toContain("ERRTRAQ_KV_REDIS_");
    expect(existing.kv.config).toEqual({
      transport: "tcp",
      host: "kv-abc123.serverless.use1.cache.amazonaws.com",
      port: 6379,
      auth: {
        kind: "aws-iam",
        service: "elasticache",
        cacheName: "kv",
        user: "errtraq",
        region: "us-east-1",
        serverless: true,
      },
      secretDelivery: "identifier",
    });
    const holder = functionsOf(json).find((fn) => fn.policies.some(policyOf));
    expect(holder).toBeDefined();
    expect(holder?.secrets).toEqual({});
  });
  it("keeps the runtime config free of module outputs", () => {
    expect(created.kv.config).toEqual({
      transport: "tcp",
      endpointFrom: "bindings",
      auth: {
        kind: "aws-iam",
        service: "elasticache",
        region: "us-east-1",
        serverless: true,
      },
      secretDelivery: "identifier",
    });
  });
  it("passes the optional settings to the module", () => {
    const stack = resolveStack({
      ...copy(created),
      kv: elasticacheKv({
        name: "kvcache",
        region: "us-east-1",
        vpc: {
          vpcId: "vpc-12345678",
          subnetIds: ["subnet-12345678", "subnet-87654321"],
          securityGroupIds: variable("SECURITY_GROUPS"),
        },
        keyPrefix: "errtraq:",
        kmsKeyId: "arn:aws:kms:us-east-1:123456789012:key/abc",
        maxDataGb: 2,
        maxEcpuPerSecond: 5000,
      }),
    } as StackConfig);
    expect(messages(stack)).toEqual([]);
    expect(root(stack).json.module.kv).toMatchObject({
      name: "kvcache",
      vpc_id: "vpc-12345678",
      subnet_ids: ["subnet-12345678", "subnet-87654321"],
      client_security_group_ids: "$" + "{var.SECURITY_GROUPS}",
      key_prefix: "errtraq:",
      kms_key_id: "arn:aws:kms:us-east-1:123456789012:key/abc",
      max_data_gb: 2,
      max_ecpu_per_second: 5000,
    });
    expect(stack.kv.config).toMatchObject({ keyPrefix: "errtraq:" });
  });
  it("rejects wildcard or malformed network and name inputs", () => {
    const vpc = {
      vpcId: "vpc-12345678",
      subnetIds: ["subnet-12345678"],
      securityGroupIds: ["sg-12345678"],
    };
    const base = { region: "us-east-1", vpc };
    for (const bad of [
      { ...base, vpc: { ...vpc, securityGroupIds: ["*"] } },
      { ...base, vpc: { ...vpc, securityGroupIds: [] } },
      { ...base, vpc: { ...vpc, subnetIds: ["subnet-*"] } },
      { ...base, vpc: { ...vpc, vpcId: "default" } },
      { ...base, region: "us-east" },
      { ...base, name: "Upper" },
      { ...base, keyPrefix: "a ~* +@all" },
      { ...base, extra: true },
    ])
      expect(() => elasticacheKv(bad as never), JSON.stringify(bad)).toThrow();
    for (const bad of [
      { host: "10.0.0.1/x", cacheName: "c", user: "u", region: "us-east-1" },
      { host: "h..x", cacheName: "c", user: "u", region: "us-east-1" },
      { host: "h", cacheName: "C*", user: "u", region: "us-east-1" },
      { host: "h", cacheName: "c", user: "*", region: "us-east-1" },
      { host: "h", cacheName: "c", user: "u", region: "r" },
    ])
      expect(
        () => elasticacheKv({ existing: bad }),
        JSON.stringify(bad),
      ).toThrow();
  });
});
