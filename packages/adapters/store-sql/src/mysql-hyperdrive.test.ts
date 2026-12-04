import { UnsupportedSchemaVersionError } from "@moriyoshi/errtraq-core";
import { afterEach, describe, expect, it } from "vitest";
import {
  create,
  hyperdriveConnectionOptions,
  isHyperdriveBinding,
} from "./mysql-hyperdrive.js";
import { MYSQL_HYPERDRIVE_BINDING } from "./mysql-stack.js";
import {
  type FakeMysql,
  type FakeReply,
  startFakeMysql,
} from "./test-support/fake-mysql-server.js";

const servers: FakeMysql[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) await server.close();
});
async function fake(handler: (statement: string) => FakeReply) {
  const server = await startFakeMysql(handler);
  servers.push(server);
  return server;
}
const binding = (server: FakeMysql) => ({
  host: "127.0.0.1",
  port: server.port,
  user: "errtraq",
  password: "secret",
  database: "errtraq",
});
const open = (item: ReturnType<typeof binding>) =>
  create({
    config: { mode: "hyperdrive" },
    bindings: { [MYSQL_HYPERDRIVE_BINDING]: item },
  } as never);
const project = (version: number) =>
  ({
    id: "1",
    orgId: "org",
    slug: "p",
    name: "p",
    createdAt: "2024-01-01T00:00:00.000Z",
    alertRulesVersion: version,
  }) as never;
const updates = (server: FakeMysql) =>
  server.statements.filter((statement) => /^\s*update\b/i.test(statement));

describe("the Hyperdrive binding", () => {
  it("is recognised by its connection fields", () => {
    expect(isHyperdriveBinding(binding({ port: 3306 } as never))).toBe(true);
    expect(
      isHyperdriveBinding({
        host: "h",
        user: "u",
        password: "p",
        database: "d",
        port: "3306",
      }),
    ).toBe(true);
    for (const value of [
      null,
      "x",
      {},
      { host: "h", user: "u", password: "p", database: "d" },
      { host: "", user: "u", password: "p", database: "d", port: 1 },
      { host: "h", user: "u", password: 1, database: "d", port: 1 },
    ])
      expect(isHyperdriveBinding(value)).toBe(false);
  });
  it("turns the binding into connection options with eval disabled", () => {
    const options = hyperdriveConnectionOptions({
      host: "h",
      port: "3307",
      user: "u",
      password: "p",
      database: "d",
    });
    expect(options).toMatchObject({
      host: "h",
      port: 3307,
      user: "u",
      password: "p",
      database: "d",
      disableEval: true,
      charset: "utf8mb4",
      multipleStatements: false,
    });
    expect(() =>
      hyperdriveConnectionOptions({
        host: "h",
        port: 70000,
        user: "u",
        password: "p",
        database: "d",
      }),
    ).toThrow("Invalid Hyperdrive port");
  });
  it("is required by the store", () => {
    expect(() =>
      create({ config: { mode: "hyperdrive" }, bindings: {} } as never),
    ).toThrow(`Missing Hyperdrive binding ${MYSQL_HYPERDRIVE_BINDING}`);
  });
});

describe("the MySQL store over a Hyperdrive binding", () => {
  it("reads the binding when it connects and opens a connection for each statement", async () => {
    const server = await fake(() => ({
      kind: "rows",
      columns: ["data"],
      rows: [],
    }));
    const store = open(binding(server));
    expect(server.accepted()).toBe(0);
    expect(await store.projects.getOrg("org" as never)).toBeNull();
    expect(await store.projects.getOrg("org" as never)).toBeNull();
    expect(server.accepted()).toBe(2);
    expect(server.logins).toEqual([
      { user: "errtraq", database: "errtraq" },
      { user: "errtraq", database: "errtraq" },
    ]);
    await store.close();
  });
  it("follows the binding when its address changes between requests", async () => {
    const first = await fake(() => ({
      kind: "rows",
      columns: ["data"],
      rows: [],
    }));
    const second = await fake(() => ({
      kind: "rows",
      columns: ["data"],
      rows: [],
    }));
    const live = { ...binding(first) };
    const store = open(live);
    await store.projects.getOrg("org" as never);
    live.port = second.port;
    await store.projects.getOrg("org" as never);
    expect([first.accepted(), second.accepted()]).toEqual([1, 1]);
    await store.close();
  });
  it("sets no session state and takes no named lock", async () => {
    const server = await fake((statement) =>
      /^\s*update\b/i.test(statement)
        ? {
            kind: "ok",
            affectedRows: 1,
            info: "Rows matched: 1  Changed: 1  Warnings: 0",
          }
        : /^\s*select\b/i.test(statement)
          ? { kind: "rows", columns: ["data"], rows: [] }
          : { kind: "ok" },
    );
    const store = open(binding(server));
    await store.projects.put(project(2), { expectedVersion: 1 });
    await store.projects.getOrg("org" as never);
    const text = server.statements.join("\n").toLowerCase();
    expect(text).not.toMatch(/\bset\s+(session|@@|transaction)/);
    expect(text).not.toMatch(/get_lock|release_lock/);
    expect(text).not.toMatch(
      /transaction_isolation|sql_mode|max_execution_time/,
    );
    await store.close();
  });
  it("counts the rows an UPDATE matched, not the rows it changed", async () => {
    // Zero changed rows (the same values written again) still matched the row: not a conflict.
    const same = await fake((statement) =>
      /^\s*update\b/i.test(statement)
        ? {
            kind: "ok",
            affectedRows: 0,
            info: "Rows matched: 1  Changed: 0  Warnings: 0",
          }
        : { kind: "ok" },
    );
    const store = open(binding(same));
    await store.projects.put(project(2), { expectedVersion: 1 });
    expect(updates(same)).toHaveLength(1);
    await store.close();
    // No row matched the expected version: a conflict, as with any other dialect.
    const none = await fake((statement) =>
      /^\s*update\b/i.test(statement)
        ? {
            kind: "ok",
            affectedRows: 0,
            info: "Rows matched: 0  Changed: 0  Warnings: 0",
          }
        : { kind: "ok" },
    );
    const other = open(binding(none));
    await expect(
      other.projects.put(project(2), { expectedVersion: 1 }),
    ).rejects.toMatchObject({ name: "VersionConflictError" });
    await other.close();
  });
  it("fails loudly when the server's UPDATE message is missing", async () => {
    const server = await fake((statement) =>
      /^\s*update\b/i.test(statement)
        ? { kind: "ok", affectedRows: 1 }
        : { kind: "ok" },
    );
    const store = open(binding(server));
    await expect(
      store.projects.put(project(2), { expectedVersion: 1 }),
    ).rejects.toThrow(/did not report the matched rows/);
    await store.close();
  });
  it("closes the connection of each transaction when it ends", async () => {
    const server = await fake((statement) =>
      /^\s*select\b/i.test(statement)
        ? { kind: "rows", columns: ["data"], rows: [] }
        : { kind: "ok" },
    );
    const store = open(binding(server));
    await expect(
      store.issues.update("1" as never, "i" as never, { status: "resolved" }),
    ).rejects.toMatchObject({ name: "NotFoundError" });
    expect(server.statements.map((s) => s.toLowerCase().split(" ")[0])).toEqual(
      expect.arrayContaining(["begin", "select", "rollback"]),
    );
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(server.open()).toBe(0);
    await store.close();
  });
  it("only checks the schema version instead of migrating", async () => {
    const at =
      (version: number | null): ((s: string) => FakeReply) =>
      (statement) =>
        /schema_version/i.test(statement)
          ? {
              kind: "rows",
              columns: ["version"],
              rows: version === null ? [] : [[String(version)]],
            }
          : { kind: "ok" };
    const current = await fake(at(11));
    const ready = open(binding(current));
    await expect(ready.migrate()).resolves.toBeUndefined();
    expect(current.statements.join("\n")).not.toMatch(/create|alter|get_lock/i);
    await ready.close();
    const behind = await fake(at(10));
    const old = open(binding(behind));
    await expect(old.migrate()).rejects.toThrow(
      /schema is at version 10 and this code needs version 11: migrate it over a direct connection/,
    );
    await old.close();
    const empty = await fake(at(null));
    const fresh = open(binding(empty));
    await expect(fresh.migrate()).rejects.toThrow(/at version 0/);
    await fresh.close();
    const ahead = await fake(at(12));
    const future = open(binding(ahead));
    await expect(future.migrate()).rejects.toBeInstanceOf(
      UnsupportedSchemaVersionError,
    );
    await future.close();
  });
  it("reports a connection failure", async () => {
    const server = await fake(() => ({ kind: "ok" }));
    const item = binding(server);
    await server.close();
    servers.pop();
    const store = open(item);
    await expect(store.projects.getOrg("org" as never)).rejects.toThrow();
    await store.close();
  });
});
