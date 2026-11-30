import { describe, expect, it, vi } from "vitest";
import {
  constructDeployedPlan,
  type DeployedPlan,
} from "./deployed-runtime.js";

describe("deployed secret delivery", () => {
  it("passes a secret source and the identifier binding to adapter construction", async () => {
    const read = vi.fn(async (id: string) => `resolved:${id}`);
    const plan: DeployedPlan = {
      variables: {},
      selections: [
        {
          path: "store",
          id: "example",
          kind: "store",
          runtimeModule: "example",
          config: {},
          dependsOn: {},
          bindings: [{ name: "SECRET_ID", kind: "secret" }],
        },
      ],
      topics: {},
      queueConsumers: [],
    };
    const built = await constructDeployedPlan(
      plan,
      { SECRET_ID: "secret-identifier" },
      async () => ({
        create: async (ctx: {
          bindings: Record<string, string>;
          secretSource: { read(id: string): Promise<string> };
        }) => ctx.secretSource.read(ctx.bindings.SECRET_ID ?? ""),
      }),
      undefined,
      { read },
    );
    expect(built.instances.get("store")).toBe("resolved:secret-identifier");
    expect(read).toHaveBeenCalledWith("secret-identifier");
    await built.close();
  });
});

describe("deployed platform bindings", () => {
  const plan: DeployedPlan = {
    variables: {},
    selections: [
      {
        path: "store",
        id: "example",
        kind: "store",
        runtimeModule: "example",
        config: {},
        dependsOn: {},
        bindings: [
          { name: "DB", kind: "platform" },
          { name: "NAME", kind: "env" },
        ],
      },
    ],
    topics: {},
    queueConsumers: [],
  };
  const loader = async () => ({
    create: async (ctx: { bindings: Record<string, unknown> }) => ctx.bindings,
  });
  it("takes a host-supplied object for a platform binding", async () => {
    const db = { prepare() {} };
    const built = await constructDeployedPlan(
      plan,
      { NAME: "value" },
      loader,
      undefined,
      undefined,
      () => ({ DB: db }),
    );
    expect(built.instances.get("store")).toEqual({ DB: db, NAME: "value" });
    await built.close();
  });
  it("refuses a platform binding the host did not supply", async () => {
    await expect(
      constructDeployedPlan(plan, { NAME: "value" }, loader),
    ).rejects.toThrow("Platform bindings require");
    await expect(
      constructDeployedPlan(
        plan,
        { NAME: "value" },
        loader,
        undefined,
        undefined,
        () => ({}),
      ),
    ).rejects.toThrow("Platform bindings require");
  });
});

describe("the stack's archive reaches the store only", () => {
  const selection = (kind: string) => ({
    path: kind,
    id: "example",
    kind,
    runtimeModule: kind,
    config: {},
    dependsOn: {},
    bindings: [],
  });
  const seen = new Map<string, unknown>();
  const loader = async (name: string) => ({
    create: async (ctx: { archive?: boolean }) => {
      seen.set(name, ctx.archive);
      return {};
    },
  });
  it("tells the store whether the stack has an archive, as a stack fact", async () => {
    for (const archive of [true, undefined]) {
      seen.clear();
      const built = await constructDeployedPlan(
        {
          variables: {},
          ...(archive ? { archive } : {}),
          selections: [selection("store"), selection("kv")],
          topics: {},
          queueConsumers: [],
        } as DeployedPlan,
        {},
        loader,
      );
      expect(seen.get("store")).toBe(archive === true);
      expect(seen.get("kv")).toBeUndefined();
      await built.close();
    }
  });
});
