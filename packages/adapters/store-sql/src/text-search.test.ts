import { UnsupportedQueryError } from "@moriyoshi/errtraq-core";
import { activeStoreContract } from "@moriyoshi/errtraq-testing";
import {
  DummyDriver,
  Kysely,
  MysqlAdapter,
  MysqlIntrospector,
  MysqlQueryCompiler,
  sql,
} from "kysely";
import { afterEach, describe, expect, it } from "vitest";
import type { SqlStoreDialect } from "./dialect.js";
import { mysqlStoreDialect, mysqlTextSearch } from "./mysql-dialect.js";
import { migrate, type SqlDatabase } from "./schema.js";
import { sqliteDialect, sqliteStoreDialect } from "./sqlite.js";
import { createSqlStore } from "./store.js";

/**
 * A SQLite dialect with a LIKE-based text search, so the shared store code (the capability, the
 * cursor scope, the migration step) and the contract's search cases run without a MySQL server.
 * The MySQL FULLTEXT form itself runs in `mysql.integration.test.ts` (opt-in).
 */
const searching: SqlStoreDialect = {
  ...sqliteStoreDialect,
  textSearch: {
    async createIndex() {},
    predicate: (words) =>
      sql<boolean>`${sql.join(
        words.map(
          (word) =>
            sql`(' ' || lower(coalesce(json_extract(data, '$.title'), '') || ' ' || coalesce(json_extract(data, '$.culprit'), '')) || ' ') like ${`%${word}%`}`,
        ),
        sql` and `,
      )}`,
  },
};
const opened: SqlDatabase[] = [];
afterEach(async () => {
  for (const db of opened.splice(0)) await db.destroy();
});
const open = (): SqlDatabase => {
  const db: SqlDatabase = new Kysely({ dialect: sqliteDialect(":memory:") });
  opened.push(db);
  return db;
};

describe("a SQL store whose dialect has a text index", () => {
  activeStoreContract(async () => {
    const store = createSqlStore({ db: open(), dialect: searching });
    await store.migrate();
    return store;
  });
  it("declares textSearch and applies the migration hook once", async () => {
    let created = 0;
    const db = open();
    const store = createSqlStore({
      db,
      dialect: {
        ...searching,
        textSearch: {
          predicate: searching.textSearch?.predicate as never,
          createIndex: async () => {
            created++;
          },
        },
      },
    });
    expect(store.capabilities.textSearch).toBe(true);
    await store.migrate();
    await store.migrate();
    expect(created).toBe(1);
  });
});

describe("a SQL store whose dialect has no text index", () => {
  it("declares no textSearch and rejects the filter", async () => {
    const db = open();
    const store = createSqlStore({ db, dialect: sqliteStoreDialect });
    await store.migrate();
    expect(store.capabilities.textSearch).toBe(false);
    await expect(
      store.issues.list({
        projectId: "1" as never,
        sort: "lastSeen",
        text: "needle",
      }),
    ).rejects.toBeInstanceOf(UnsupportedQueryError);
    // Migration 11 changes nothing for it.
    await migrate(db, sqliteStoreDialect);
  });
});

describe("the MySQL text search", () => {
  const recorded: string[] = [];
  const dummy: SqlDatabase = new Kysely({
    dialect: {
      createAdapter: () => new MysqlAdapter(),
      createDriver: () => new DummyDriver(),
      createIntrospector: (db) => new MysqlIntrospector(db),
      createQueryCompiler: () => new MysqlQueryCompiler(),
    },
    log: (event) => {
      recorded.push(event.query.sql);
    },
  });
  afterEach(() => {
    recorded.length = 0;
  });

  it("is declared by the MySQL dialect only", () => {
    expect(mysqlStoreDialect.textSearch).toBe(mysqlTextSearch);
  });
  it("builds a boolean-mode match with a bound parameter, one required prefix per word", () => {
    const compiled = mysqlTextSearch
      .predicate(["needle", "worker_1", "日本語"])
      .compile(dummy);
    expect(compiled.sql).toBe(
      "match(`search_text`) against (? in boolean mode)",
    );
    expect(compiled.parameters).toEqual(["+needle* +worker_1* +日本語*"]);
  });
  it("rejects a word InnoDB cannot index instead of matching nothing", () => {
    for (const word of ["ab", "id", "the", "with", "é"])
      expect(() => mysqlTextSearch.predicate([word])).toThrow(
        UnsupportedQueryError,
      );
    expect(() => mysqlTextSearch.predicate(["needle", "to"])).toThrow(
      UnsupportedQueryError,
    );
    // Three characters of any script is enough.
    expect(() => mysqlTextSearch.predicate(["日本語"])).not.toThrow();
  });
  it("adds the generated column and the FULLTEXT index when absent", async () => {
    await mysqlTextSearch.createIndex(dummy);
    const statements = recorded.filter((text) => /^(alter|create)/i.test(text));
    expect(statements).toHaveLength(2);
    expect(statements[0]).toMatch(
      /^alter table `issues` add column `search_text` longtext character set utf8mb4 collate utf8mb4_0900_ai_ci generated always as \(concat_ws\(' ', json_unquote\(json_extract\(`data`, '\$\.title'\)\), json_unquote\(json_extract\(`data`, '\$\.culprit'\)\)\)\) stored$/,
    );
    expect(statements[1]).toBe(
      "create fulltext index `issues_search` on `issues` (`search_text`)",
    );
  });
  it("skips what already exists", async () => {
    const existing: SqlDatabase = new Kysely({
      dialect: {
        createAdapter: () => new MysqlAdapter(),
        createDriver: () =>
          new (class extends DummyDriver {
            override async acquireConnection() {
              return {
                executeQuery: async () => ({ rows: [{ n: 1 }] }),
                streamQuery: async function* () {},
              } as never;
            }
          })(),
        createIntrospector: (db) => new MysqlIntrospector(db),
        createQueryCompiler: () => new MysqlQueryCompiler(),
      },
      log: (event) => {
        recorded.push(event.query.sql);
      },
    });
    await mysqlTextSearch.createIndex(existing);
    expect(recorded.filter((text) => /^(alter|create)/i.test(text))).toEqual(
      [],
    );
  });
});
