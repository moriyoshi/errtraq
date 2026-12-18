import {
  constructDeployedPlan,
  deployedPlan,
  deriveDeployment,
  resolveStack,
  type StackConfig,
  stackWarnings,
  validateStack,
  variable,
} from "@moriyoshi/errtraq-core";
import { dynamoKv } from "@moriyoshi/errtraq-kv-dynamodb/stack";
import { elasticacheKv } from "@moriyoshi/errtraq-kv-redis/elasticache/stack";
import { memorydbKv } from "@moriyoshi/errtraq-kv-redis/memorydb/stack";
import {
  create,
  type TcpClientLike,
  type TcpEndpoint,
  type TcpTarget,
} from "@moriyoshi/errtraq-kv-redis/tcp";
import { describe, expect, it } from "vitest";
import { generate } from "../packages/infra-gen/src/index.js";
import durable from "./aws-elasticache-durable.js";

/** Stack warnings other than the release-role one (every Lambda stack here lacks that role). */
const otherWarnings = (stack: Parameters<typeof stackWarnings>[0]) =>
  stackWarnings(stack).filter(
    (issue) => issue.path !== "platform.config.roles",
  );

// Two kv-redis selections, one per KV slot: ElastiCache Serverless for the volatile group and
// MemoryDB for the durable group. Their env bindings are named by the adapter, so the stack
// delivers the durable slot's under scoped names (ERRTRAQ_DURABLE_KV_REDIS_*) and the adapter
// still reads its own.
const vpc = {
  vpcId: variable("VPC_ID"),
  subnetIds: variable("SUBNETS"),
  securityGroupIds: variable("SECURITY_GROUPS"),
};
const copy = (stack: object) =>
  Object.fromEntries(Object.entries(stack)) as StackConfig;
const both = (options: { kvRoleUsers?: object; durableRoleUsers?: object }) =>
  ({
    ...copy(durable),
    kv: elasticacheKv({
      region: "us-east-1",
      vpc,
      ...(options.kvRoleUsers ? { roleUsers: options.kvRoleUsers } : {}),
    } as never),
    durableKv: memorydbKv({
      region: "us-east-1",
      vpc,
      ...(options.durableRoleUsers
        ? { roleUsers: options.durableRoleUsers }
        : {}),
    } as never),
  }) as StackConfig;
const messages = (stack: StackConfig) =>
  validateStack(stack).map((issue) => `${issue.path}: ${issue.message}`);
const KV_NAMES = [
  "ERRTRAQ_KV_REDIS_CACHE_NAME",
  "ERRTRAQ_KV_REDIS_HOST",
  "ERRTRAQ_KV_REDIS_PORT",
  "ERRTRAQ_KV_REDIS_USER",
];
const DURABLE_NAMES = KV_NAMES.map((name) =>
  name.replace("ERRTRAQ_", "ERRTRAQ_DURABLE_"),
);
type FunctionJson = { roles: string[]; environment: Record<string, string> };
function generated(stack: StackConfig) {
  const resolved = resolveStack(stack);
  const view = deriveDeployment(resolved);
  const result = generate(resolved, {
    outputDirectory: "infra/generated/example",
    modulesDirectory: "infra/modules",
    generationEnv: {},
    artifactPaths: Object.fromEntries(
      view.functions.map((fn) => [fn.id, `build/${fn.id}.mjs`]),
    ),
  });
  if (result.kind !== "terraform") throw new Error("expected terraform");
  const json = JSON.parse(result.files["main.tf.json"] ?? "{}") as {
    module: Record<string, Record<string, unknown>>;
  };
  return {
    json,
    functions: Object.values(
      json.module.platform?.functions as Record<string, FunctionJson>,
    ),
  };
}

describe("two kv-redis selections, one per KV slot", () => {
  const stack = both({});
  it("validates and does not warn: MemoryDB persists", () => {
    expect(messages(stack)).toEqual([]);
    expect(otherWarnings(stack)).toEqual([]);
    expect(stack.kv.manifest.capabilities.kvPersistence).toBe("volatile");
    expect(stack.durableKv?.manifest.capabilities.kvPersistence).toBe(
      "persistent",
    );
  });
  it("delivers the durable slot's bindings under scoped names and the volatile slot's unchanged", () => {
    const { json, functions } = generated(stack);
    expect(Object.keys(json.module)).toEqual(
      expect.arrayContaining(["kv", "durable_kv"]),
    );
    expect(String(json.module.kv?.source)).toMatch(/elasticache$/);
    expect(String(json.module.durable_kv?.source)).toMatch(/memorydb$/);
    // Every function that holds both caches gets both sets, each from its own module.
    const holders = functions.filter(
      (fn) => fn.environment.ERRTRAQ_KV_REDIS_HOST,
    );
    const bothHolders = holders.filter(
      (fn) => fn.environment.ERRTRAQ_DURABLE_KV_REDIS_HOST,
    );
    expect(bothHolders.length).toBeGreaterThan(0);
    for (const fn of bothHolders) {
      expect(fn.environment).toMatchObject({
        ERRTRAQ_KV_REDIS_HOST: "$" + "{module.kv.endpoint_address}",
        ERRTRAQ_KV_REDIS_PORT: "$" + "{module.kv.port}",
        ERRTRAQ_KV_REDIS_CACHE_NAME: "$" + "{module.kv.cache_name}",
        ERRTRAQ_KV_REDIS_USER: "$" + "{module.kv.user_name}",
        ERRTRAQ_DURABLE_KV_REDIS_HOST:
          "$" + "{module.durable_kv.endpoint_address}",
        ERRTRAQ_DURABLE_KV_REDIS_PORT: "$" + "{module.durable_kv.port}",
        ERRTRAQ_DURABLE_KV_REDIS_CACHE_NAME:
          "$" + "{module.durable_kv.cluster_name}",
        ERRTRAQ_DURABLE_KV_REDIS_USER: "$" + "{module.durable_kv.user_name}",
      });
    }
    for (const fn of functions)
      for (const name of Object.keys(fn.environment))
        if (name.startsWith("ERRTRAQ_DURABLE_KV_REDIS_"))
          expect(DURABLE_NAMES).toContain(name);
  });
  it("keeps the names of a stack with one kv-redis selection, in either slot", () => {
    const volatileOnly = generated(durable).functions;
    expect(
      volatileOnly.some((fn) => fn.environment.ERRTRAQ_KV_REDIS_HOST),
    ).toBe(true);
    const durableOnly = {
      ...copy(durable),
      kv: dynamoKv(),
      durableKv: memorydbKv({ region: "us-east-1", vpc }),
    } as StackConfig;
    expect(messages(durableOnly)).toEqual([]);
    const names = generated(durableOnly).functions.flatMap((fn) =>
      Object.keys(fn.environment),
    );
    expect(names).toContain("ERRTRAQ_KV_REDIS_HOST");
    expect(names.some((name) => name.startsWith("ERRTRAQ_DURABLE_"))).toBe(
      false,
    );
  });
  it("hands each adapter its own names at runtime, so each connects to its own server", async () => {
    const resolved = resolveStack(stack);
    const fn = deriveDeployment(resolved).functions.find(
      (item) =>
        item.envBindings.some((b) => b.selection === "kv") &&
        item.envBindings.some((b) => b.selection === "durableKv"),
    );
    expect(fn).toBeDefined();
    const plan = deployedPlan(resolved, fn?.id ?? "");
    plan.selections = plan.selections.filter((selection) =>
      ["kv", "durableKv"].includes(selection.path),
    );
    const delivered = (path: string) =>
      plan.selections
        .find((selection) => selection.path === path)
        ?.bindings.map((binding) => binding.name)
        .sort();
    expect(delivered("kv")).toEqual(KV_NAMES);
    expect(delivered("durableKv")).toEqual(DURABLE_NAMES.sort());
    const environment = {
      AWS_ACCESS_KEY_ID: "AKIDEXAMPLE",
      AWS_SECRET_ACCESS_KEY: "secret-example",
      AWS_SESSION_TOKEN: "session-example",
      ERRTRAQ_KV_REDIS_HOST: "cache.example.test",
      ERRTRAQ_KV_REDIS_PORT: "6379",
      ERRTRAQ_KV_REDIS_CACHE_NAME: "volatile-cache",
      ERRTRAQ_KV_REDIS_USER: "volatile-user",
      ERRTRAQ_DURABLE_KV_REDIS_HOST: "memorydb.example.test",
      ERRTRAQ_DURABLE_KV_REDIS_PORT: "6380",
      ERRTRAQ_DURABLE_KV_REDIS_CACHE_NAME: "durable-cluster",
      ERRTRAQ_DURABLE_KV_REDIS_USER: "durable-user",
    };
    const targets: Record<string, TcpTarget & { endpoint: TcpEndpoint }> = {};
    const client: TcpClientLike = {
      async connect() {},
      async sendCommand() {
        return "v";
      },
      on() {},
      async close() {},
      destroy() {},
    };
    const built = await constructDeployedPlan(plan, environment, async () => ({
      create: (context: Parameters<typeof create>[0]) => {
        const path = Object.hasOwn(context.bindings, "ERRTRAQ_KV_REDIS_HOST")
          ? String(context.bindings.ERRTRAQ_KV_REDIS_HOST)
          : "";
        return create(context, {
          connect: (target) => {
            targets[path] = target as never;
            return client;
          },
        });
      },
    }));
    const kv = built.instances.get("kv") as ReturnType<typeof create>;
    const durableKv = built.instances.get("durableKv") as ReturnType<
      typeof create
    >;
    expect(kv).not.toBe(durableKv);
    await kv.get("a");
    await durableKv.get("a");
    await built.close();
    // The adapter of each slot read the values of its own slot, never the other's.
    expect(Object.keys(targets).sort()).toEqual([
      "cache.example.test",
      "memorydb.example.test",
    ]);
    expect(targets["cache.example.test"]?.endpoint).toMatchObject({
      host: "cache.example.test",
      port: 6379,
    });
    expect(targets["memorydb.example.test"]?.endpoint).toMatchObject({
      host: "memorydb.example.test",
      port: 6380,
    });
    const token = async (
      target: (TcpTarget & { endpoint: TcpEndpoint }) | undefined,
    ) => {
      if (!target) throw new Error("no connection");
      return (
        target.endpoint.credentials as {
          credentials(): Promise<{ username: string; password: string }>;
        }
      ).credentials();
    };
    const volatile = await token(targets["cache.example.test"]);
    expect(volatile.username).toBe("volatile-user");
    expect(volatile.password).toMatch(/^volatile-cache\/\?Action=connect&/);
    expect(volatile.password).toContain("ResourceType=ServerlessCache");
    const durableToken = await token(targets["memorydb.example.test"]);
    expect(durableToken.username).toBe("durable-user");
    expect(durableToken.password).toMatch(
      /^durable-cluster\/\?Action=connect&/,
    );
    expect(durableToken.password).toContain("memorydb%2Faws4_request");
  });
});

describe("roleUsers are checked against the requirement rows of their slot", () => {
  it("rejects a role whose user lacks a capability its rows need on the volatile slot", () => {
    // ingest reads and writes the rate-limit windows.
    const stack = both({ kvRoleUsers: { ingest: ["read"] } });
    expect(messages(stack)).toEqual([
      "kv: The ingest role needs write on kv (its requirement rows), which its own user does not grant",
    ]);
  });
  it("counts write as read, since the write ACL includes GET", () => {
    expect(
      messages(
        both({
          kvRoleUsers: {
            ingest: ["write"],
            consumer: ["read", "write"],
            api: ["read"],
          },
        }),
      ),
    ).toEqual([]);
  });
  it("checks the durable rows against durableKv when the stack has one", () => {
    // The erasure rows give the api role read and write and the cron role read, write and delete.
    const stack = both({
      durableRoleUsers: { api: ["read"], cron: ["read", "write"] },
    });
    expect(messages(stack).sort()).toEqual([
      "durableKv: The api role needs write on durableKv (its requirement rows), which its own user does not grant",
      "durableKv: The cron role needs delete on durableKv (its requirement rows), which its own user does not grant",
    ]);
    expect(
      messages(
        both({
          durableRoleUsers: {
            api: ["write"],
            cron: ["read", "write", "delete"],
          },
        }),
      ),
    ).toEqual([]);
  });
  it("does not charge the durable rows to the volatile slot's users", () => {
    // The durable rows of api and cron belong to durableKv here, so kv's api user needs only what
    // the volatile rows ask for, and cron has no row on kv at all.
    expect(
      messages(both({ kvRoleUsers: { api: ["read"], cron: ["read"] } })),
    ).toEqual([]);
  });
});
