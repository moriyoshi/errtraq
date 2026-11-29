import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient } from "@libsql/client";
import { afterAll, describe, expect, it } from "vitest";
import { libsqlBinding } from "./libsql/binding.js";
import { createLibsqlStore } from "./libsql/store.js";
import { libsqlStoreSuite } from "./libsql/suite.js";

// The offline path: the Node build of the client over a local `file:` database (native `libsql`,
// no network, no server), one file per case. The remote path is `pnpm test:libsql`.
const directory = mkdtempSync(join(tmpdir(), "errtraq-libsql-"));
const clients: Array<{ close(): void }> = [];
let sequence = 0;
afterAll(() => {
  for (const client of clients.splice(0)) client.close();
  rmSync(directory, { recursive: true, force: true });
});
libsqlStoreSuite("libSQL file", async () => {
  const client = createClient({
    url: `file:${join(directory, `db-${sequence++}.sqlite`)}`,
  });
  clients.push(client);
  const store = createLibsqlStore(client);
  await store.migrate();
  return { store, client };
});

describe("libSQL executor", () => {
  it("runs a batch as one transaction and rolls it back on the first failure", async () => {
    const client = createClient({ url: ":memory:" });
    clients.push(client);
    const binding = libsqlBinding(client);
    await binding.batch([binding.prepare("CREATE TABLE t (a INTEGER UNIQUE)")]);
    await expect(
      binding.batch([
        binding.prepare("INSERT INTO t VALUES (?)").bind(1),
        binding.prepare("INSERT INTO t VALUES (?)").bind(1),
      ]),
    ).rejects.toThrow(/unique constraint/i);
    const rows = await binding.prepare("SELECT count(*) AS n FROM t").all();
    expect(rows.results).toEqual([{ n: 0 }]);
  });
  it("returns column-named rows and the change count", async () => {
    const client = createClient({ url: ":memory:" });
    clients.push(client);
    const binding = libsqlBinding(client);
    await binding.exec("CREATE TABLE t (a INTEGER, b TEXT)");
    const inserted = await binding
      .prepare("INSERT INTO t VALUES (?, ?)")
      .bind(1, "x")
      .all();
    expect(inserted.meta.changes).toBe(1);
    const returned = await binding
      .prepare("INSERT INTO t VALUES (?, ?) RETURNING b")
      .bind(2, "y")
      .all();
    // The row comes back by column name. Unlike D1, a RETURNING statement may report no change.
    expect(returned.results).toEqual([{ b: "y" }]);
  });
  it("refuses a statement it did not prepare", async () => {
    const client = createClient({ url: ":memory:" });
    clients.push(client);
    const binding = libsqlBinding(client);
    await expect(
      binding.batch([{ bind: () => ({}) } as never]),
    ).rejects.toThrow(TypeError);
  });
});
