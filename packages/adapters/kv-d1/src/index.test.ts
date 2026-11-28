import { describe, expect, it } from "vitest";
import { assertSafeStackImports } from "../../../../scripts/adapter-stack-check.js";
import { create, type D1KvBinding } from "./runtime.js";
import { configSchema, d1Kv, infra, manifest } from "./stack.js";

const accountId = "0123456789abcdef0123456789abcdef";
describe("D1 KV adapter", () => {
  it("keeps the stack helper's import graph free of runtime code", async () => {
    await assertSafeStackImports(new URL("./stack.ts", import.meta.url));
  });
  it("accepts account and placement and rejects anything else", () => {
    expect(
      configSchema.parse({ accountId, primaryLocationHint: "weur" }),
    ).toEqual({ accountId, primaryLocationHint: "weur" });
    for (const bad of [
      {},
      { accountId: "ABC" },
      { accountId, primaryLocationHint: "mars" },
      { accountId, jurisdiction: "moon" },
      { accountId, extra: 1 },
    ])
      expect(configSchema.safeParse(bad).success).toBe(false);
  });
  it("declares a Workers KV adapter", () => {
    expect(manifest).toMatchObject({
      id: "kv-d1",
      kind: "kv",
      runtimes: ["workers"],
      requires: [],
    });
    expect(d1Kv({ accountId })).toMatchObject({
      manifest,
      infra,
      config: { accountId },
      runtimeModule: "@moriyoshi/errtraq-kv-d1/runtime",
    });
  });
  it("describes one whole-database platform binding on its own database", () => {
    expect(infra.module).toEqual({
      provider: "cloudflare",
      component: "d1",
      outputs: { database_id: "string", database_name: "string" },
    });
    expect(infra.bindings).toHaveLength(1);
    expect(infra.bindings[0]).toMatchObject({
      name: "ERRTRAQ_KV_D1",
      kind: "platform",
      platformType: "d1",
      purpose: "primary",
    });
    expect(Object.keys(infra.capabilities).sort()).toEqual([
      "delete",
      "read",
      "write",
    ]);
    expect(
      Object.values(infra.capabilities).every(
        (row) => row.primary === null && Object.keys(row).length === 1,
      ),
    ).toBe(true);
    expect(
      infra.inputs(
        { accountId, jurisdiction: "eu" },
        { functions: [], triggers: [] },
      ),
    ).toMatchObject({
      account_id: accountId,
      purpose: "kv",
      primary_location_hint: null,
      jurisdiction: "eu",
    });
  });
  it("requires the delivered binding and never touches it on construction", () => {
    const context = { config: { accountId }, dependencies: {}, topics: {} };
    expect(() => create({ ...context, bindings: {} })).toThrow(
      /Missing D1 binding ERRTRAQ_KV_D1/,
    );
    expect(() =>
      create({ ...context, bindings: { ERRTRAQ_KV_D1: "nope" } }),
    ).toThrow(/Missing D1 binding/);
    expect(() =>
      create({ ...context, config: {} as never, bindings: {} }),
    ).toThrow();
    const calls: string[] = [];
    const record = (name: string) => () => {
      calls.push(name);
      throw new Error(`unexpected ${name}`);
    };
    const binding = {
      prepare: record("prepare"),
      batch: record("batch"),
    } as unknown as D1KvBinding;
    const kv = create({ ...context, bindings: { ERRTRAQ_KV_D1: binding } });
    expect(calls).toEqual([]);
    expect(typeof kv.migrate).toBe("function");
  });
});
