import { Kysely } from "kysely";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createD1Proxy } from "../../../../../scripts/d1-proof/d1-proxy.mjs";
import { createInitialSchema, upgradeIndexes } from "../schema.ts";
import { D1Dialect } from "./kysely.ts";
import { d1StoreDialect, migrateD1 } from "./migrate.ts";
import { migrateRecordSchema } from "./record-schema.ts";

describe.skipIf(process.env.ERRTRAQ_D1 !== "1")(
  "Kysely D1 proof driver",
  () => {
    let binding;
    let db;
    beforeAll(async () => {
      binding = createD1Proxy();
      db = new Kysely({ dialect: new D1Dialect(binding) });
      await db.schema
        .createTable("rows")
        .addColumn("id", "text", (c) => c.primaryKey())
        .addColumn("n", "integer")
        .execute();
    });
    afterAll(async () => {
      await db?.destroy();
      await binding?.dispose();
    });
    it("compiles and runs shared SQLite CRUD", async () => {
      await db.insertInto("rows").values({ id: "a", n: 1 }).execute();
      const update = await db
        .updateTable("rows")
        .set({ n: 2 })
        .where("id", "=", "a")
        .executeTakeFirst();
      expect(update.numUpdatedRows).toBe(1n);
      expect(await db.selectFrom("rows").selectAll().execute()).toEqual([
        { id: "a", n: 2 },
      ]);
    });
    it("rejects interactive transactions before any mutation", async () => {
      await expect(
        db.transaction().execute((trx) => trx.deleteFrom("rows").execute()),
      ).rejects.toThrow(/interactive transactions/);
      expect(await db.selectFrom("rows").selectAll().execute()).toHaveLength(1);
    });
    it("applies the numbered shared schema and allows a repeat migration", async () => {
      await migrateD1(binding);
      await migrateD1(binding);
      const version = await binding
        .prepare("SELECT max(version) AS version FROM schema_version")
        .first("version");
      expect(version).toBe(7);
      const tables = await binding
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name",
        )
        .all();
      expect(tables.results.map((row) => row.name)).toEqual(
        expect.arrayContaining([
          "issues",
          "events",
          "bundle_debug_ids",
          "issue_stats_hourly",
          "issue_tag_counts",
          "issue_tag_totals",
        ]),
      );
      expect(tables.results.some((row) => row.name === "tokens")).toBe(false);
    });
    it("upgrades a legacy schema and backfills legacy bundles", async () => {
      const legacy = createD1Proxy();
      const oldDb = new Kysely({ dialect: new D1Dialect(legacy) });
      try {
        await createInitialSchema(oldDb, d1StoreDialect);
        await upgradeIndexes(oldDb, d1StoreDialect);
        await d1StoreDialect.createIndex(oldDb, "issues_global_id", "issues", [
          "issue_id",
        ]);
        await legacy.batch([
          legacy.prepare(
            "CREATE TABLE schema_version(version INTEGER PRIMARY KEY)",
          ),
          legacy.prepare("INSERT INTO schema_version VALUES(1),(2),(3)"),
          legacy
            .prepare(
              "INSERT INTO bundles(pk,project_id,state,data) VALUES(?,?,?,?)",
            )
            .bind(
              "legacy",
              "1",
              null,
              JSON.stringify({
                id: "legacy",
                blobKey: "blob",
                debugIds: ["a", "b"],
              }),
            ),
          legacy
            .prepare("INSERT INTO tokens(pk,data) VALUES(?,?)")
            .bind("token", JSON.stringify({ orgId: "org" })),
        ]);
        await migrateD1(legacy);
        const row = await legacy
          .prepare("SELECT state,data FROM bundles WHERE pk='legacy'")
          .first();
        expect(row.state).toBe("active");
        expect(JSON.parse(row.data)).toMatchObject({
          state: "active",
          manifest: { blobKey: "blob", digest: "legacy", debugIdCount: 2 },
        });
        expect(
          await legacy
            .prepare("SELECT max(version) AS v FROM schema_version")
            .first("v"),
        ).toBe(7);
      } finally {
        await oldDb.destroy();
        await legacy.dispose();
      }
    });
    it("rejects future shared and D1 proof schema versions", async () => {
      await binding.prepare("INSERT INTO schema_version VALUES(8)").run();
      await expect(migrateD1(binding)).rejects.toThrow(
        /Unsupported schema version/,
      );
      await binding.prepare("DELETE FROM schema_version WHERE version=8").run();
      await migrateRecordSchema(binding);
      await binding.prepare("INSERT INTO d1_proof_version VALUES(2)").run();
      await expect(migrateRecordSchema(binding)).rejects.toThrow(
        /Unsupported D1 proof schema version/,
      );
    });
    it("rejects stale concurrent migration steps without partial schema versions", async () => {
      const race = createD1Proxy();
      try {
        const results = await Promise.allSettled([
          migrateD1(race),
          migrateD1(race),
        ]);
        expect(results.some((result) => result.status === "fulfilled")).toBe(
          true,
        );
        for (const result of results)
          if (result.status === "rejected")
            expect(String(result.reason)).toContain(
              "migration version changed",
            );
        await migrateD1(race);
        const rows = await race
          .prepare("SELECT version FROM schema_version ORDER BY version")
          .all();
        expect(rows.results.map((row) => row.version)).toEqual([
          1, 2, 3, 4, 5, 6, 7,
        ]);
      } finally {
        await race.dispose();
      }
    });
  },
);
