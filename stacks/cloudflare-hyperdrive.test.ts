import {
  deriveDeployment,
  type StackConfig,
  validateStack,
  variable,
} from "@moriyoshi/errtraq-core";
import { mysql } from "@moriyoshi/errtraq-store-sql/mysql/stack";
import { describe, expect, it } from "vitest";
import { generate } from "../packages/infra-gen/src/index.js";
import { ACCOUNT_ID } from "./cloudflare.ts";
import stack from "./cloudflare-hyperdrive.ts";

const issues = (change: Partial<StackConfig>): string[] =>
  validateStack({
    ...(Object.fromEntries(Object.entries(stack)) as StackConfig),
    ...change,
  }).map((issue) => `${issue.path}: ${issue.message}`);
const view = deriveDeployment(stack);
/** A Terraform reference as the generator writes it. */
const ref = (path: string) => `$\u007b${path}}`;

describe("the Cloudflare Hyperdrive MySQL stack", () => {
  it("validates: the Hyperdrive mode runs on Workers", () => {
    expect(issues({})).toEqual([]);
    expect(stack.store.manifest.runtimes).toEqual(["workers"]);
    expect(stack.store.manifest.capabilities.textSearch).toBe(true);
    expect(stack.store.runtimeModule).toBe(
      "@moriyoshi/errtraq-store-sql/mysql/hyperdrive",
    );
  });
  it("rejects the other MySQL modes on Workers", () => {
    expect(issues({ store: mysql(variable("mysql_url")) }).join("\n")).toMatch(
      /runtime workers/,
    );
  });
  it("delivers the Hyperdrive binding to every Worker that holds the store, and only those", () => {
    const holders = view.functions
      .filter((fn) =>
        fn.platformBindings.some(
          (item) => item.binding.name === "ERRTRAQ_STORE_HYPERDRIVE",
        ),
      )
      .map((fn) => fn.id)
      .sort();
    expect(holders).toEqual(["api", "consumer", "cron", "ingest"]);
    for (const fn of view.functions)
      for (const item of fn.platformBindings.filter(
        (b) => b.binding.name === "ERRTRAQ_STORE_HYPERDRIVE",
      ))
        expect(item.binding.platformType).toBe("hyperdrive");
  });
  it("generates the module with the password from a sensitive variable, never a value", () => {
    const options = {
      outputDirectory: "infra/generated/example",
      modulesDirectory: "infra/modules",
      generationEnv: {},
      artifactPaths: Object.fromEntries(
        view.functions.map((item) => [item.id, `build/${item.id}.mjs`]),
      ),
    };
    const generated = generate(stack, options);
    if (generated.kind !== "terraform") throw new Error(generated.reason);
    const text = Object.values(generated.files).join("\n");
    expect(text).toContain("cloudflare/hyperdrive");
    expect(text).toContain("origin_password");
    expect(text).toContain("mysql.example.com");
    const variables = JSON.parse(
      generated.files["variables.tf.json"] ?? "{}",
    ) as { variable?: Record<string, { sensitive?: boolean }> };
    expect(variables.variable?.mysql_password?.sensitive).toBe(true);
    expect(text).not.toMatch(
      /"origin_password":\s*"(?!\$\{var\.mysql_password\})/,
    );
  });
  it("hands the configuration id to the Workers through the worker-app module", () => {
    const generated = generate(stack, {
      outputDirectory: "infra/generated/example",
      modulesDirectory: "infra/modules",
      generationEnv: {},
      artifactPaths: Object.fromEntries(
        view.functions.map((item) => [item.id, `build/${item.id}.mjs`]),
      ),
    });
    if (generated.kind !== "terraform") throw new Error(generated.reason);
    const main = JSON.parse(generated.files["main.tf.json"] ?? "{}") as {
      module: {
        platform: { functions: Record<string, { hyperdrive?: unknown }> };
        store: { origin_password?: string; origin_host?: string };
      };
    };
    expect(main.module.store.origin_password).toBe(ref("var.mysql_password"));
    expect(main.module.store.origin_host).toBe("mysql.example.com");
    for (const id of ["api", "consumer", "cron", "ingest"])
      expect(main.module.platform.functions[id]?.hyperdrive).toEqual({
        ERRTRAQ_STORE_HYPERDRIVE: ref("module.store.hyperdrive_id"),
      });
  });
  it("validates the origin and the account", () => {
    for (const origin of [
      { host: "db..example.com", database: "d", user: "u" },
      { host: "db.example.com", database: "", user: "u" },
      { host: "db.example.com", database: "d", user: "u", port: 70000 },
    ])
      expect(() =>
        mysql({
          mode: "hyperdrive",
          accountId: ACCOUNT_ID,
          origin: { ...origin, password: variable("p") },
        } as never),
      ).toThrow();
    expect(() =>
      mysql({
        mode: "hyperdrive",
        accountId: "nope",
        origin: {
          host: "db.example.com",
          database: "d",
          user: "u",
          password: variable("p"),
        },
      }),
    ).toThrow();
    expect(() =>
      mysql({
        mode: "hyperdrive",
        accountId: ACCOUNT_ID,
        origin: {
          host: "db.example.com",
          database: "d",
          user: "u",
          password: "literal" as never,
        },
      }),
    ).toThrow();
  });
});
