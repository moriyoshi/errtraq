import { createClient } from "@libsql/client/http";
import { afterAll, describe, expect, it } from "vitest";
import { createLibsqlStore } from "./libsql/store.js";
import { libsqlStoreSuite } from "./libsql/suite.js";
import { create } from "./libsql.js";

// A libSQL server over HTTP (`pnpm test:libsql` starts sqld and sets the URL). The server holds one
// database, so every case starts by dropping what the previous one created.
const url = process.env.ERRTRAQ_TEST_LIBSQL_URL;
// A server that needs a token (a real Turso database) takes it from ERRTRAQ_TEST_LIBSQL_TOKEN.
const token = process.env.ERRTRAQ_TEST_LIBSQL_TOKEN;
const auth = token ? { authToken: token } : {};
// Every case drops all tables, so a server that is not loopback must be a throwaway: say so.
if (
  url &&
  !["127.0.0.1", "localhost"].includes(new URL(url).hostname) &&
  process.env.ERRTRAQ_TEST_LIBSQL_WIPE !== "1"
)
  throw new Error(
    "The libSQL lane drops every table in the database: set ERRTRAQ_TEST_LIBSQL_WIPE=1 to run it on a server that is not loopback",
  );
const suite = url ? describe : describe.skip;
const clients: Array<{ close(): void }> = [];
afterAll(() => {
  for (const client of clients.splice(0)) client.close();
});

async function reset(client: ReturnType<typeof createClient>) {
  const objects = await client.execute(
    "SELECT type, name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' AND type IN ('trigger', 'view', 'table')",
  );
  const order = { trigger: 0, view: 1, table: 2 } as const;
  const rows = objects.rows
    .map((row) => ({
      type: String(row[0]) as keyof typeof order,
      name: String(row[1]),
    }))
    .sort((a, b) => order[a.type] - order[b.type]);
  if (rows.length)
    await client.batch(
      rows.map(
        ({ type, name }) => `DROP ${type.toUpperCase()} IF EXISTS "${name}"`,
      ),
      "write",
    );
}

suite("libSQL server", () => {
  libsqlStoreSuite("libSQL server", async () => {
    const client = createClient({
      url: url ?? "http://127.0.0.1:8080",
      ...auth,
    });
    clients.push(client);
    await reset(client);
    const store = createLibsqlStore(client);
    await store.migrate();
    return { store, client };
  });
  it("builds through the runtime module and migrates twice", async () => {
    await reset(createClient({ url: url ?? "", ...auth }));
    const store = await create({
      config: { url: url ?? "", secretDelivery: "value" },
      bindings: token ? { ERRTRAQ_LIBSQL_AUTH_TOKEN: token } : {},
      dependencies: {},
    });
    try {
      await store.migrate();
      await store.migrate();
      expect((await store.projects.list()).items).toEqual([]);
    } finally {
      await store.close();
    }
  });
});
