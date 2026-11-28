import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createD1Proxy } from "./d1-proxy.mjs";

describe.skipIf(process.env.ERRTRAQ_D1 !== "1")(
  "local D1 binding proxy",
  () => {
    let db;
    beforeAll(async () => {
      db = createD1Proxy();
      await db.exec(
        "CREATE TABLE items (id TEXT PRIMARY KEY, value TEXT NOT NULL)",
      );
    });
    afterAll(async () => {
      await db?.dispose();
    });

    it("supports prepared statements and preserves ordered D1 results", async () => {
      const result = await db.batch([
        db
          .prepare("INSERT INTO items VALUES (?, ?) RETURNING id")
          .bind("a", "one"),
        db.prepare("SELECT value FROM items WHERE id = ?").bind("a"),
      ]);
      expect(result[0].results).toEqual([{ id: "a" }]);
      expect(result[1].results).toEqual([{ value: "one" }]);
      expect(
        await db
          .prepare("SELECT value FROM items WHERE id = ?")
          .bind("a")
          .first("value"),
      ).toBe("one");
    });
    it("executes a batch atomically and reports failures", async () => {
      await expect(
        db.batch([
          db.prepare("INSERT INTO items VALUES (?, ?)").bind("rollback", "x"),
          db.prepare("INSERT INTO items VALUES (?, ?)").bind("a", "duplicate"),
        ]),
      ).rejects.toThrow();
      expect(
        await db
          .prepare("SELECT id FROM items WHERE id = ?")
          .bind("rollback")
          .first(),
      ).toBeNull();
    });
  },
);
