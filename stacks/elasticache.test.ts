import {
  deriveAccess,
  deriveDeployment,
  output,
  resolveStack,
  type StackConfig,
  validateStack,
  variable,
} from "@moriyoshi/errtraq-core";
import { dynamoKv } from "@moriyoshi/errtraq-kv-dynamodb/stack";
import { elasticacheKv } from "@moriyoshi/errtraq-kv-redis/elasticache/stack";
import { awsLambda } from "@moriyoshi/errtraq-platform-aws-lambda/stack";
import { sqsQueue } from "@moriyoshi/errtraq-queue-sqs/stack";
import { describe, expect, it } from "vitest";
import { generate } from "../packages/infra-gen/src/index.js";
import created from "./aws-elasticache.js";
import createdVpc from "./aws-elasticache-created-vpc.js";
import durable from "./aws-elasticache-durable.js";
import existing from "./aws-elasticache-existing.js";
import roleUsers from "./aws-elasticache-role-users.js";
import postgresVpc from "./aws-postgres-iam-roles.js";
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
  vpc?: boolean;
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
  it.each([created, existing, roleUsers])(
    "attaches one connect policy per KV-holding function and retains its capability grants",
    (stack) => {
      const { json, view } = root(stack);
      for (const fn of functionsOf(json).filter((f) =>
        f.policies.some(policyOf),
      ))
        expect(fn.policies.filter(policyOf)).toHaveLength(1);
      const grants = deriveAccess(stack).grants;
      expect(
        view.functions.some((fn) => {
          const capabilities = grants
            .filter((g) => g.functionId === fn.id && g.selection === "kv")
            .map((g) => g.capability);
          return (
            capabilities.includes("read") && capabilities.includes("write")
          );
        }),
      ).toBe(true);
    },
  );
  it("validates the created cache and the existing endpoint on Lambda", () => {
    expect(messages(created)).toEqual([]);
    expect(messages(existing)).toEqual([]);
    expect(created.kv.manifest.runtimes).toEqual(["node"]);
    expect(created.kv.manifest.requires).toEqual(["aws-credentials", "vpc"]);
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
  it("attaches only the functions that hold the KV to the VPC", () => {
    for (const stack of [created, createdVpc, existing]) {
      const { json, view } = root(stack);
      const functions = json.module.platform?.functions as Record<
        string,
        FunctionJson
      >;
      const holders = view.functions
        .filter((fn) => fn.policies.some((grant) => grant.selection === "kv"))
        .map((fn) => fn.id);
      expect(holders.length, stack.name).toBeGreaterThan(0);
      for (const fn of view.functions)
        expect(functions[fn.id]?.vpc, `${stack.name} ${fn.id}`).toBe(
          holders.includes(fn.id) ? undefined : false,
        );
      // The function that holds the KV carries its endpoint bindings; the others carry none.
      for (const [id, fn] of Object.entries(functions))
        expect(
          fn.environment.ERRTRAQ_KV_REDIS_HOST !== undefined,
          `${stack.name} ${id}`,
        ).toBe(holders.includes(id) && stack !== existing);
    }
  });
  it("keeps the notifier outside the VPC, so alert webhooks need no NAT", () => {
    const { json, view } = root(createdVpc);
    const functions = json.module.platform?.functions as Record<
      string,
      FunctionJson
    >;
    const notifier = view.functions.find((fn) => fn.roles.includes("notifier"));
    expect(notifier).toBeDefined();
    expect(functions[notifier?.id ?? ""]?.vpc).toBe(false);
    expect(notifier?.requiredFeatures).not.toContain("vpc");
    const ingest = view.functions.find((fn) => fn.roles.includes("ingest"));
    expect(ingest?.requiredFeatures).toContain("vpc");
    expect(functions[ingest?.id ?? ""]?.vpc).toBeUndefined();
  });
  it("creates the VPC with the cache module and feeds the platform from its outputs", () => {
    expect(messages(createdVpc)).toEqual([]);
    const { json, text } = root(createdVpc);
    expect(json.module.kv).toEqual({
      source: "../../modules/aws/elasticache",
      name: "aws-elasticache-created-vpc",
      tags: { app: "errtraq" },
      region: "us-east-1",
      create_network: true,
      // No NAT gateway unless asked for.
      network_nat: false,
      key_prefix: "",
      kms_key_id: null,
      max_data_gb: null,
      max_ecpu_per_second: null,
    });
    expect(json.module.platform?.vpc_subnet_ids).toBe(
      "$" + "{module.kv.subnet_ids}",
    );
    expect(json.module.platform?.vpc_security_group_ids).toBe(
      "$" + "{module.kv.client_security_group_ids}",
    );
    // The created network is wired from outputs alone: no operator id appears anywhere.
    expect(text).not.toMatch(
      /subnet-[a-f0-9]{8}|sg-[a-f0-9]{8}|vpc-[a-f0-9]{8}/,
    );
    expect(text).not.toContain("nat_gateway");
    expect(createdVpc.platform.config).toMatchObject({
      vpcSubnetIds: { name: "subnet_ids", selection: "kv" },
    });
  });
  it("passes a NAT gateway and the VPC range through only when asked", () => {
    const stack = resolveStack({
      ...copy(createdVpc),
      kv: elasticacheKv({
        region: "us-east-1",
        vpc: { created: { nat: true, cidr: "10.99.0.0/16" } },
      }),
    } as StackConfig);
    expect(messages(stack)).toEqual([]);
    expect(root(stack).json.module.kv).toMatchObject({
      create_network: true,
      network_nat: true,
      network_cidr: "10.99.0.0/16",
    });
    for (const bad of [
      { created: { cidr: "10.0.0.0/8" } },
      { created: { cidr: "not-a-cidr" } },
      { created: { nat: "yes" } },
      { created: { extra: true } },
      { created: {}, vpcId: "vpc-12345678" },
    ])
      expect(
        () => elasticacheKv({ region: "us-east-1", vpc: bad as never }),
        JSON.stringify(bad),
      ).toThrow();
  });
  it("requires the platform VPC settings when the cache is selected", () => {
    for (const kv of [created.kv, createdVpc.kv, existing.kv]) {
      const bare = messages({ ...copy(created), platform: awsLambda(), kv });
      expect(bare, kv.manifest.id).toContain(
        "platform.config.vpcSubnetIds: kv requires vpc, so vpcSubnetIds must be set on the platform",
      );
      expect(bare).toContain(
        "platform.config.vpcSecurityGroupIds: kv requires vpc, so vpcSecurityGroupIds must be set on the platform",
      );
    }
    // Other platforms provide no VPC and reject the cache with the same reason.
    expect(
      messages({ ...copy(cloudflare), kv: created.kv }).join("\n"),
    ).toMatch(/does not provide vpc/);
  });
  it("accepts operator variables or the cache's outputs, and nothing of another type", () => {
    expect(messages(created)).toEqual([]);
    expect(messages(createdVpc)).toEqual([]);
    const wrong = messages({
      ...copy(createdVpc),
      platform: awsLambda({
        vpcSubnetIds: output("kv", "vpc_id") as never,
        vpcSecurityGroupIds: output("kv", "client_security_group_ids"),
      }),
    });
    expect(wrong).toContain(
      "platform.config.vpcSubnetIds: Infrastructure config output must have type string[]",
    );
    expect(
      messages({
        ...copy(createdVpc),
        platform: awsLambda({
          vpcSubnetIds: output("kv", "missing") as never,
          vpcSecurityGroupIds: output("kv", "client_security_group_ids"),
        }),
      }),
    ).toContain("platform.config.vpcSubnetIds: Unknown output kv.missing");
  });
  it("attaches every function with the default vpcAttach (all), as the Postgres VPC stacks do", () => {
    const all = resolveStack({
      ...copy(createdVpc),
      platform: awsLambda({
        ...(createdVpc.platform.config as object),
        vpcAttach: undefined,
      }),
    } as StackConfig);
    expect(messages(all)).toEqual([]);
    for (const fn of functionsOf(root(all).json))
      expect(fn.vpc).toBeUndefined();
    // A stack without an adapter that requires the VPC keeps attaching every function.
    const postgres = root(postgresVpc);
    expect(postgres.view.functions.length).toBeGreaterThan(0);
    for (const fn of functionsOf(postgres.json)) expect(fn.vpc).toBeUndefined();
    expect(postgresVpc.platform.config).toMatchObject({ vpcAttach: "all" });
  });
  it("matches the generated Terraform of the created VPC", () => {
    const { json } = root(createdVpc);
    const functions = json.module.platform?.functions as Record<
      string,
      FunctionJson
    >;
    expect({
      kv: json.module.kv,
      platform: {
        vpc_subnet_ids: json.module.platform?.vpc_subnet_ids,
        vpc_security_group_ids: json.module.platform?.vpc_security_group_ids,
      },
      outsideTheVpc: Object.entries(functions)
        .filter(([, fn]) => fn.vpc === false)
        .map(([id]) => id)
        .sort(),
      insideTheVpc: Object.entries(functions)
        .filter(([, fn]) => fn.vpc !== false)
        .map(([id]) => id)
        .sort(),
    }).toMatchSnapshot();
  });
});

describe("ElastiCache per-role users", () => {
  const userBinding = "ERRTRAQ_KV_REDIS_USER";
  const rolePolicy = (role: string, module = "kv") =>
    `${"$"}{module.${module}.policies["role-${role}"]["primary"]}`;
  it("validates and creates one user per listed role in the module", () => {
    expect(messages(roleUsers)).toEqual([]);
    const { json } = root(roleUsers);
    expect(json.module.kv).toMatchObject({
      source: "../../modules/aws/elasticache",
      role_users: {
        ingest: ["read", "write"],
        consumer: ["read", "write"],
        api: ["read"],
      },
    });
    expect(roleUsers.kv.manifest.capabilities.authorizationScope).toMatch(
      /roles ingest, consumer, api connection to its own cache user.*ACL, not errtraq/s,
    );
  });
  it("gives a single-role function its own user and policy, and the bootstrap function no cache access", () => {
    const { json, view } = root(roleUsers);
    const functions = json.module.platform?.functions as Record<
      string,
      FunctionJson
    >;
    const user = (id: string) => functions[id]?.environment[userBinding];
    expect(user("ingest")).toBe("$" + '{module.kv.role_user_names["ingest"]}');
    expect(user("consumer")).toBe(
      "$" + '{module.kv.role_user_names["consumer"]}',
    );
    expect(user("api")).toBe("$" + '{module.kv.role_user_names["api"]}');
    // The bootstrap function's KV rows (the project id counter) are durable-group rows, served by
    // the store's own KV facet: it holds the store alone, no cache user and no cache policy.
    expect(user("bootstrap")).toBeUndefined();
    // A role without a KV row holds neither the user nor a connect policy.
    expect(user("cron")).toBeUndefined();
    expect(user("record")).toBeUndefined();
    for (const role of ["ingest", "consumer", "api"]) {
      const kvPolicies = functions[role]?.policies.filter(policyOf) ?? [];
      expect(kvPolicies, role).toEqual([rolePolicy(role)]);
      expect(
        kvPolicies.some((reference) =>
          /policies\.(read|write)\./.test(reference),
        ),
      ).toBe(false);
    }
    expect(functions.bootstrap?.policies.filter(policyOf) ?? []).toEqual([]);
    // Exactly one user binding per function, never the shared one next to a dedicated one.
    for (const fn of view.functions)
      expect(
        Object.keys(functions[fn.id]?.environment ?? {}).filter(
          (name) => name === userBinding,
        ).length,
      ).toBeLessThanOrEqual(1);
  });
  it("leaves the stack without roleUsers exactly as it was", () => {
    const { json } = root(created);
    expect(json.module.kv).not.toHaveProperty("role_users");
    for (const fn of functionsOf(json).filter(
      (item) => item.environment[userBinding],
    ))
      expect(fn.environment[userBinding]).toBe("$" + "{module.kv.user_name}");
  });
  it("keeps the shared user for a function that hosts several roles", () => {
    const merged = resolveStack({
      ...copy(roleUsers),
      queue: sqsQueue({ mode: "shared" }),
      recordMode: "direct",
      platform: awsLambda({
        roles: ["ingest", "api", "consumer", "cron", "bootstrap"],
        split: ["ingest", "bootstrap"],
        bootstrapSecretName: "errtraq/bootstrap/elasticache-roles",
        vpcAttach: "required",
        vpcSubnetIds: variable("SUBNETS"),
        vpcSecurityGroupIds: variable("SECURITY_GROUPS"),
      }),
    } as StackConfig);
    expect(messages(merged)).toEqual([]);
    const { view, json } = root(merged);
    const functions = json.module.platform?.functions as Record<
      string,
      FunctionJson
    >;
    const multi = view.functions.filter(
      (fn) => fn.roles.length > 1 && !fn.roles.includes("bootstrap"),
    );
    expect(multi.length).toBeGreaterThan(0);
    for (const fn of multi) {
      expect(functions[fn.id]?.environment[userBinding]).toBe(
        "$" + "{module.kv.user_name}",
      );
      expect(
        functions[fn.id]?.policies
          .filter(policyOf)
          .some((r) => /role-/.test(r)),
      ).toBe(false);
    }
  });
  it("serves a role user from the durableKv slot as well", () => {
    const stack = resolveStack({
      ...copy(durable),
      kv: dynamoKv(),
      durableKv: elasticacheKv({
        region: "us-east-1",
        vpc: {
          vpcId: variable("VPC_ID"),
          subnetIds: variable("SUBNETS"),
          securityGroupIds: variable("SECURITY_GROUPS"),
        },
        roleUsers: { api: ["read", "write"], consumer: ["read"] },
      }),
      rateRejection: undefined,
    } as StackConfig);
    expect(messages(stack)).toEqual([]);
    const { json } = root(stack);
    expect(json.module.durable_kv).toMatchObject({
      role_users: { api: ["read", "write"], consumer: ["read"] },
    });
    const functions = json.module.platform?.functions as Record<
      string,
      FunctionJson
    >;
    expect(functions.api?.environment[userBinding]).toBe(
      "$" + '{module.durable_kv.role_user_names["api"]}',
    );
    expect(functions.api?.policies).toContain(rolePolicy("api", "durable_kv"));
    expect(functions.consumer?.environment[userBinding]).toBe(
      "$" + '{module.durable_kv.role_user_names["consumer"]}',
    );
  });
  it("rejects a role that does not exist or has no capabilities", () => {
    for (const bad of [
      { bootstrap: ["read"] },
      { api: [] },
      { other: ["read"] },
    ])
      expect(() =>
        elasticacheKv({
          region: "us-east-1",
          vpc: {
            vpcId: "vpc-12345678",
            subnetIds: ["subnet-12345678"],
            securityGroupIds: ["sg-12345678"],
          },
          roleUsers: bad as never,
        }),
      ).toThrow();
  });
  it("matches the generated Terraform of the role users", () => {
    const { json } = root(roleUsers);
    const functions = json.module.platform?.functions as Record<
      string,
      FunctionJson
    >;
    expect({
      kv: json.module.kv,
      perFunction: Object.fromEntries(
        Object.entries(functions).map(([id, fn]) => [
          id,
          {
            user: fn.environment[userBinding],
            kvPolicies: fn.policies.filter(policyOf),
          },
        ]),
      ),
    }).toMatchSnapshot();
  });
});
