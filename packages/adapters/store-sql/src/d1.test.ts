import { describe, expect, it } from "vitest";
import { assertSafeStackImports } from "../../../../scripts/adapter-stack-check.js";
import { create } from "./d1.js";
import { configSchema, infra, manifest } from "./d1-stack.js";

const accountId = "0123456789abcdef0123456789abcdef";
describe("D1 store adapter", () => {
  it("keeps the stack helper's import graph free of runtime code", async () => {
    await assertSafeStackImports(new URL("./d1-stack.ts", import.meta.url));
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
  it("advertises exactly what the contract run proved, for Workers", () => {
    expect(manifest).toMatchObject({
      id: "store-d1",
      kind: "store",
      runtimes: ["workers"],
      requires: [],
      capabilities: {
        deleteStrategy: "explicit",
        textSearch: false,
        lastSeenRangeOnOtherSort: false,
        recordEvents: true,
        issueStats: true,
        tagFacets: true,
      },
    });
  });
  it("describes one whole-database platform binding and the module outputs", () => {
    expect(infra.module).toEqual({
      provider: "cloudflare",
      component: "d1",
      outputs: { database_id: "string", database_name: "string" },
    });
    expect(infra.bindings).toHaveLength(1);
    expect(infra.bindings[0]).toMatchObject({
      name: "ERRTRAQ_STORE_D1",
      kind: "platform",
      platformType: "d1",
      purpose: "primary",
    });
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
      purpose: "store",
      primary_location_hint: null,
      jurisdiction: "eu",
    });
  });
  it("requires the delivered binding and never touches it on construction", () => {
    expect(() =>
      create({ config: { accountId }, bindings: {}, dependencies: {} }),
    ).toThrow(/Missing D1 binding ERRTRAQ_STORE_D1/);
    expect(() =>
      create({
        config: { accountId },
        bindings: { ERRTRAQ_STORE_D1: "not a binding" },
        dependencies: {},
      }),
    ).toThrow(/Missing D1 binding/);
    const calls: string[] = [];
    const record = (name: string) => () => {
      calls.push(name);
      throw new Error(`unexpected ${name}`);
    };
    const store = create({
      config: { accountId },
      bindings: {
        ERRTRAQ_STORE_D1: {
          prepare: record("prepare"),
          batch: record("batch"),
          exec: record("exec"),
        },
      },
      dependencies: {},
    });
    expect(calls).toEqual([]);
    expect(typeof store.migrate).toBe("function");
  });
});
