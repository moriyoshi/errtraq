import {
  deriveDeployment,
  env,
  resolveStack,
  validateStack,
  variable,
} from "@moriyoshi/errtraq-core";
import { describe, expect, it } from "vitest";
import { assertSafeStackImports } from "../../../../scripts/adapter-stack-check.js";
import local from "../../../../stacks/local.js";
import { create } from "./libsql.js";
import { LIBSQL_TOKEN_BINDING, libsql } from "./libsql-stack.js";

const url = "libsql://errtraq-example.turso.io";
const stackOf = (store: ReturnType<typeof libsql>) => ({
  ...Object.fromEntries(Object.entries(local)),
  variables: {
    token_secret: {
      type: "string" as const,
      sensitive: false,
      default: "TURSO_TOKEN",
    },
  },
  store,
});

describe("libsql selection", () => {
  it("selects an external database with the token as a secret reference", () => {
    const stack = stackOf(libsql({ url, authToken: variable("token_secret") }));
    expect(validateStack(stack)).toEqual([]);
    expect(stack.store).toMatchObject({
      existing: {},
      runtimeModule: "@moriyoshi/errtraq-store-sql/libsql",
      manifest: {
        id: "store-libsql",
        kind: "store",
        runtimes: ["node", "workers"],
        capabilities: { recordEvents: true, textSearch: false },
      },
      config: { url, secretDelivery: "identifier" },
    });
    // An external database: no module, no resources, one secret binding.
    expect(stack.store.infra.resources).toEqual({ primary: "external" });
    expect(stack.store.infra.bindings).toEqual([
      expect.objectContaining({
        name: LIBSQL_TOKEN_BINDING,
        kind: "secret",
        value: variable("token_secret"),
      }),
    ]);
    const view = deriveDeployment(resolveStack(stack));
    expect(
      view.functions.some((fn) =>
        fn.secretBindings.some((item) => item.selection === "store"),
      ),
    ).toBe(true);
  });
  it("delivers the value of a runtime environment reference", () => {
    const selection = libsql({ url, authToken: env("TURSO_TOKEN") });
    expect(selection.config).toMatchObject({ secretDelivery: "value" });
    expect(selection.infra.bindings[0]).toMatchObject({
      secretDelivery: "value",
    });
  });
  it("needs no binding for an unauthenticated server", () => {
    expect(libsql({ url: "http://127.0.0.1:8080" }).infra.bindings).toEqual([]);
  });
  it("rejects a literal token, embedded credentials and other schemes", () => {
    expect(() => libsql({ url, authToken: "literal" as never })).toThrow();
    expect(() => libsql({ url: "https://user:pw@db.example.com" })).toThrow();
    for (const bad of ["file:local.db", ":memory:", "db.example.com", ""])
      expect(() => libsql({ url: bad })).toThrow();
  });
  it("keeps the stack helper's import graph free of runtime code", async () => {
    await assertSafeStackImports(new URL("./libsql-stack.ts", import.meta.url));
  });
});

describe("libsql runtime module", () => {
  const context = (config: unknown, bindings: Record<string, unknown>) =>
    ({ config, bindings, dependencies: {} }) as never;
  it("resolves an identifier through the secret source and builds without connecting", async () => {
    const reads: string[] = [];
    const store = await create({
      config: {
        url: "https://db.example.invalid",
        secretDelivery: "identifier",
      },
      bindings: { [LIBSQL_TOKEN_BINDING]: "secret-id" },
      dependencies: {},
      secretSource: {
        read: async (id: string) => {
          reads.push(id);
          return "token";
        },
      },
    } as never);
    expect(reads).toEqual(["secret-id"]);
    expect(store).toHaveProperty("migrate");
    await store.close();
  });
  it("uses a delivered value as is and needs no source", async () => {
    const store = await create(
      context(
        { url: "https://db.example.invalid", secretDelivery: "value" },
        { [LIBSQL_TOKEN_BINDING]: "token" },
      ),
    );
    await store.close();
  });
  it("rejects an identifier without a secret source and a bad binding", async () => {
    await expect(
      create(
        context(
          { url: "https://db.example.invalid" },
          { [LIBSQL_TOKEN_BINDING]: "secret-id" },
        ),
      ),
    ).rejects.toThrow(/secret source/);
    await expect(
      create(
        context(
          { url: "https://db.example.invalid" },
          { [LIBSQL_TOKEN_BINDING]: 1 },
        ),
      ),
    ).rejects.toThrow(/binding/);
  });
});
