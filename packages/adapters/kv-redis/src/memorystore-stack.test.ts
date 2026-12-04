import { variable } from "@moriyoshi/errtraq-core";
import { describe, expect, it } from "vitest";
import { assertSafeStackImports } from "../../../../scripts/adapter-stack-check.js";
import { memorystoreKv } from "./memorystore-stack.js";
import { configSchema } from "./stack.js";

const created = {
  region: "europe-west1",
  network: "vpc",
  subnetwork: variable("SUBNETWORK"),
};
const PEM = "-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----";

describe("memorystoreKv", () => {
  it("keeps the stack helper's import graph free of runtime code", async () => {
    await assertSafeStackImports(
      new URL("./memorystore-stack.ts", import.meta.url),
    );
  });
  it("declares a node-only IAM selection on ambient credentials with no secret", () => {
    const selection = memorystoreKv(created);
    expect(selection.manifest).toMatchObject({
      id: "kv-redis",
      kind: "kv",
      runtimes: ["node"],
      requires: ["ambient-credentials", "vpc"],
    });
    expect(selection.manifest.adapterAuthorization).toBeUndefined();
    expect(selection.manifest.capabilities.authorizationScope).toMatch(
      /only gate/,
    );
    expect(selection.infra.bindings.map((b) => [b.name, b.kind])).toEqual([
      ["ERRTRAQ_KV_REDIS_HOST", "env"],
      ["ERRTRAQ_KV_REDIS_PORT", "env"],
      ["ERRTRAQ_KV_REDIS_CA", "env"],
    ]);
    expect(configSchema.safeParse(selection.config).success).toBe(true);
    expect(JSON.stringify(selection.config)).not.toMatch(/password/i);
    expect(selection.infra.bindings.some((b) => b.kind === "secret")).toBe(
      false,
    );
  });
  it("grants read, write and delete through the one module policy", () => {
    const { infra } = memorystoreKv(created);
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
  it("creates a Valkey instance module with the network, and the existing form only the grant", () => {
    const selection = memorystoreKv({
      ...created,
      project: "example-project",
      shards: 2,
      replicas: 1,
      keyPrefix: "k:",
    });
    expect(selection.infra.module).toMatchObject({
      provider: "google",
      component: "memorystore",
    });
    expect(
      selection.infra.inputs(selection.config as never, {
        functions: [],
        triggers: [],
      }),
    ).toMatchObject({
      project: "example-project",
      region: "europe-west1",
      network: "vpc",
      subnetwork: variable("SUBNETWORK"),
      create_connection_policy: true,
      shard_count: 2,
      replica_count: 1,
      node_type: "SHARED_CORE_NANO",
    });
    const existing = memorystoreKv({
      existing: {
        host: "10.0.0.5",
        project: "example-project",
        region: "europe-west1",
        instanceId: "kv-existing",
        caPem: PEM,
      },
    });
    expect(existing.infra.module.component).toBe("memorystore-iam-access");
    expect(existing.infra.bindings).toEqual([]);
    expect(Object.keys(existing.infra.module.outputs)).toEqual(["policies"]);
    expect(existing.infra.resources.primary).toBe("external");
  });
  it("passes the request and open time limits to the runtime config, created or existing, and bounds them", () => {
    const timeouts = { requestTimeoutMs: 2500, openTimeoutMs: 8000 };
    expect(memorystoreKv({ ...created, ...timeouts }).config).toMatchObject(
      timeouts,
    );
    expect(
      memorystoreKv({
        existing: {
          host: "10.0.0.5",
          project: "example-project",
          region: "europe-west1",
          instanceId: "kv-existing",
          caPem: PEM,
          ...timeouts,
        },
      }).config,
    ).toMatchObject(timeouts);
    const plain = memorystoreKv(created).config;
    expect(plain).not.toHaveProperty("requestTimeoutMs");
    expect(plain).not.toHaveProperty("openTimeoutMs");
    expect(() => memorystoreKv({ ...created, openTimeoutMs: 0 })).toThrow();
    expect(() =>
      memorystoreKv({ ...created, openTimeoutMs: 120001 }),
    ).toThrow();
    expect(() =>
      memorystoreKv({ ...created, requestTimeoutMs: 60001 }),
    ).toThrow();
  });
  it("creates a network through the instance module, never together with the operator's", () => {
    const base = { region: "europe-west1" };
    const inputs = (options: object) =>
      memorystoreKv({ ...base, ...options } as never).infra.inputs(
        {} as never,
        {} as never,
      );
    expect(inputs({ vpc: { created: {} } })).toMatchObject({
      create_network: true,
      network_nat: false,
    });
    expect(inputs({ vpc: { created: {} } })).not.toHaveProperty("network");
    expect(
      inputs({ vpc: { created: { cidr: "10.9.0.0/26", nat: true } } }),
    ).toMatchObject({
      create_network: true,
      network_nat: true,
      network_cidr: "10.9.0.0/26",
    });
    expect(inputs({ network: "vpc", subnetwork: "run" })).toMatchObject({
      network: "vpc",
      subnetwork: "run",
    });
    expect(inputs({ network: "vpc", subnetwork: "run" })).not.toHaveProperty(
      "create_network",
    );
    for (const bad of [
      {},
      { network: "vpc" },
      { vpc: { created: {} }, network: "vpc", subnetwork: "run" },
      { vpc: { created: { cidr: "10.9.0.0/27" } } },
    ])
      expect(() => memorystoreKv({ ...base, ...bad } as never)).toThrow();
  });
});
