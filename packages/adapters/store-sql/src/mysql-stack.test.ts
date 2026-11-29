import {
  deriveDeployment,
  resolveStack,
  validateStack,
  variable,
} from "@moriyoshi/errtraq-core";
import { expect, it } from "vitest";
import local from "../../../../stacks/local.js";
import { constructStack } from "../../../cli/src/construction.js";
import { mysql } from "./mysql-stack.js";

const stackOf = (store: ReturnType<typeof mysql>) => ({
  ...Object.fromEntries(Object.entries(local)),
  variables: {
    connection_secret: {
      type: "string" as const,
      sensitive: false,
      default: "MYSQL_URL",
    },
  },
  store,
});

it("selects an external MySQL database through a secret reference", async () => {
  const stack = stackOf(mysql(variable("connection_secret")));
  expect(validateStack(stack)).toEqual([]);
  expect(stack.store.manifest).toMatchObject({
    id: "mysql",
    kind: "store",
    runtimes: ["node"],
    capabilities: {
      recordEvents: true,
      textSearch: false,
      deleteStrategy: "explicit",
    },
  });
  // An external database: no module, no resources, one secret binding for every role.
  expect(stack.store.infra.resources).toEqual({ primary: "external" });
  expect(stack.store.infra.bindings).toEqual([
    expect.objectContaining({
      name: "ERRTRAQ_MYSQL_SECRET",
      kind: "secret",
      value: variable("connection_secret"),
    }),
  ]);
  const view = deriveDeployment(resolveStack(stack));
  expect(
    view.functions.some((fn) =>
      fn.secretBindings.some((item) => item.selection === "store"),
    ),
  ).toBe(true);
  const constructed = await constructStack(
    resolveStack(stack),
    ["ingest", "api", "consumer", "cron"],
    { MYSQL_URL: "mysql://user:password@127.0.0.1:3306/errtraq" },
    async (module) =>
      module === "@moriyoshi/errtraq-store-sql/mysql"
        ? import("./mysql.js")
        : { create: () => ({}) },
  );
  // The pool connects lazily, so constructing needs no server.
  expect(constructed.instances.get("store")).toHaveProperty("recordEvent");
  await constructed.close();
});

it("accepts the explicit secret form and rejects anything else", () => {
  expect(
    mysql({ mode: "secret", secret: variable("connection_secret") }).config,
  ).toEqual({ mode: "secret" });
  expect(() => mysql("MYSQL_URL" as never)).toThrow();
  expect(() =>
    mysql({
      mode: "secret",
      secret: variable("s"),
      host: "db.example",
    } as never),
  ).toThrow();
  expect(() => mysql({ mode: "iam" } as never)).toThrow();
});
