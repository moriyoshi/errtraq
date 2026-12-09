import {
  bootstrapDeployed,
  type EventId,
  type IssueId,
  type ProjectId,
  type Timestamp,
  UnsupportedQueryError,
} from "@moriyoshi/errtraq-core";
import {
  activeStoreContract,
  alertPipelineSuite,
  archivalSuite,
  federationSuite,
  housekeepingSuite,
  MemoryKV,
} from "@moriyoshi/errtraq-testing";
import { Kysely, sql } from "kysely";
import mysql from "mysql2/promise";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { mysqlDialect, mysqlStoreDialect } from "./mysql-dialect.js";
import type { SqlDatabase } from "./schema.js";
import { createSqlStore } from "./store.js";

// The server root, `mysql://root:password@127.0.0.1:port`; `pnpm test:mysql` provides it.
const connection = process.env.ERRTRAQ_TEST_MYSQL;
const suite = connection ? describe : describe.skip;
const PROJECT = "1" as ProjectId;
const ISSUE = "i" as IssueId;
const at = (n: number) =>
  new Date(Date.UTC(2024, 0, 1, 0, 0, n)).toISOString() as Timestamp;

suite(`MySQL ${process.env.ERRTRAQ_TEST_MYSQL_VERSION ?? ""}`, () => {
  const root = new URL(connection ?? "mysql://x");
  const databases: SqlDatabase[] = [];
  const names: string[] = [];
  let sequence = 0;
  let admin: mysql.Connection;
  const urlOf = (name: string) => {
    const url = new URL(root);
    url.pathname = `/${name}`;
    return url.toString();
  };
  async function database(existing?: string) {
    const name = existing ?? `t${process.pid}_${++sequence}`;
    if (!existing) {
      await admin.query(`create database \`${name}\``);
      names.push(name);
    }
    const db: SqlDatabase = new Kysely({ dialect: mysqlDialect(urlOf(name)) });
    databases.push(db);
    return { db, name };
  }
  const open = async () => {
    const { db } = await database();
    const store = createSqlStore({ db, dialect: mysqlStoreDialect });
    await store.migrate();
    return store;
  };
  beforeAll(async () => {
    admin = await mysql.createConnection(connection ?? "");
  });
  // Each contract case opens its own pool; close them as the case ends so the many cases
  // together never exceed the server's connection limit.
  afterEach(async () => {
    for (const db of databases.splice(0)) await db.destroy();
  });
  afterAll(async () => {
    for (const db of databases.splice(0)) await db.destroy();
    for (const name of names) await admin.query(`drop database \`${name}\``);
    await admin.end();
  });
  const occurrence = (eventId: string, receivedAt: Timestamp = at(0)) => ({
    projectId: PROJECT,
    issueId: ISSUE,
    eventId: eventId as EventId,
    receivedAt,
    timestamp: receivedAt,
    fingerprint: "fp",
    title: "x",
    culprit: "",
    level: "error" as const,
    type: "error",
    metadata: {},
  });
  const stored = (
    eventId: string,
    extra: Record<string, unknown> = {},
    receivedAt: Timestamp = at(0),
  ) => ({
    projectId: PROJECT,
    issueId: ISSUE,
    eventId: eventId as EventId,
    receivedAt,
    timestamp: receivedAt,
    level: "error" as const,
    tags: {},
    payload: {},
    ...extra,
  });

  activeStoreContract(open);
  federationSuite(open);
  archivalSuite(open);
  housekeepingSuite(open);
  alertPipelineSuite("MySQL", open);

  it("serializes grouped writes through separate pools", async () => {
    const { db: a, name } = await database();
    const { db: b } = await database(name);
    const left = createSqlStore({ db: a, dialect: mysqlStoreDialect });
    const right = createSqlStore({ db: b, dialect: mysqlStoreDialect });
    await left.migrate();
    const groups = Array.from({ length: 4 }, (_, n) =>
      Array.from({ length: 10 }, (_, i) => ({
        occurrence: occurrence(`${n}-${i}`),
        event: stored(`${n}-${i}`),
      })),
    );
    const results = (
      await Promise.all(
        groups.map((group, i) => (i % 2 ? left : right).recordEvents(group)),
      )
    ).flat();
    expect(results.filter((result) => result?.isNew)).toHaveLength(1);
    expect((await left.issues.get(PROJECT, ISSUE))?.count).toBe(40);
    const series = await right.stats.series(PROJECT, [ISSUE], {
      from: at(0),
      to: "2024-01-01T01:00:00.000Z" as Timestamp,
    });
    expect(series[0]?.buckets.reduce((sum, b) => sum + b.count, 0)).toBe(40);
  });

  it("migrates and bootstraps concurrently through separate pools", async () => {
    const { db: a, name } = await database();
    const { db: b } = await database(name);
    const left = createSqlStore({ db: a, dialect: mysqlStoreDialect }),
      right = createSqlStore({ db: b, dialect: mysqlStoreDialect });
    const kv = new MemoryKV();
    let secret: string | undefined;
    const vault = {
      async claim(_name: string, candidate: string) {
        secret ??= candidate;
        return { identifier: "arn:bootstrap", value: secret };
      },
    };
    const options = {
      stackName: "stack",
      kv,
      vault,
      secretName: "bootstrap",
      ingestUrl: "https://ingest.example/",
      orgSlug: "org",
      projectSlug: "project",
    };
    const results = await Promise.all([
      bootstrapDeployed({ ...options, store: left }),
      bootstrapDeployed({ ...options, store: right }),
    ]);
    expect(results).toEqual(["arn:bootstrap", "arn:bootstrap"]);
    const saved = JSON.parse(secret ?? "null");
    expect(await right.projects.getOrg(saved.orgId)).toMatchObject({
      id: saved.orgId,
    });
  });

  it("migrates many starters at once and records the schema version once", async () => {
    const { name } = await database();
    const stores = await Promise.all(
      Array.from({ length: 4 }, async () => {
        const { db } = await database(name);
        return createSqlStore({ db, dialect: mysqlStoreDialect });
      }),
    );
    await Promise.all(stores.map((store) => store.migrate()));
    await Promise.all(stores.map((store) => store.migrate()));
    const [rows] = await admin.query(
      `select count(*) as n, max(version) as latest from \`${name}\`.schema_version`,
    );
    expect((rows as Array<{ n: number; latest: number }>)[0]).toMatchObject({
      n: 13,
      latest: 13,
    });
    const [locks] = await admin.query(
      `select count(*) as n from \`${name}\`.errtraq_locks`,
    );
    expect((locks as Array<{ n: number }>)[0]?.n).toBe(1024);
    // The server-wide named lock is free again after every migration.
    const [free] = await admin.query(
      `select is_free_lock(sha2(concat('errtraq:schema:', '${name}'), 256)) as free`,
    );
    expect((free as Array<{ free: number }>)[0]?.free).toBe(1);
  });

  it("adds the FULLTEXT search over existing issues at version 11 and can resume it", async () => {
    const { db, name } = await database();
    const store = createSqlStore({ db, dialect: mysqlStoreDialect });
    await store.migrate();
    const record = (id: string, title: string, culprit: string) =>
      store.recordEvent(
        {
          ...occurrence(id),
          issueId: id as IssueId,
          fingerprint: id,
          title,
          culprit,
        },
        stored(id, { issueId: id }),
      );
    await record("alpha", "ValueError: Needle not found", "lib/search.py");
    await record("beta", "Timeout", "worker/needle.js in run");
    // A database at version 10: no search column or index, the version row absent.
    await admin.query(
      `alter table \`${name}\`.issues drop index issues_search`,
    );
    await admin.query(`alter table \`${name}\`.issues drop column search_text`);
    await admin.query(
      `delete from \`${name}\`.schema_version where version in (11, 12, 13)`,
    );
    await store.migrate();
    const ids = async (text: string) =>
      (
        await store.issues.list({ projectId: PROJECT, sort: "lastSeen", text })
      ).items
        .map((issue) => issue.id)
        .sort();
    expect(store.capabilities.textSearch).toBe(true);
    expect(await ids("needle")).toEqual(["alpha", "beta"]);
    expect(await ids("NEEDLE worker")).toEqual(["beta"]);
    expect(await ids("nee")).toEqual(["alpha", "beta"]);
    // A step that stopped after the column resumes: only the index is missing.
    await admin.query(
      `alter table \`${name}\`.issues drop index issues_search`,
    );
    await admin.query(
      `delete from \`${name}\`.schema_version where version in (11, 12, 13)`,
    );
    await store.migrate();
    expect(await ids("lookup needle")).toEqual([]);
    expect(await ids("search")).toEqual(["alpha"]);
    // Words InnoDB does not index are rejected, and operators in the text are inert.
    for (const text of ["to", "the", "id needle"])
      await expect(ids(text)).rejects.toBeInstanceOf(UnsupportedQueryError);
    expect(await ids('needle -worker "+*')).toEqual(["beta"]);
    // The title of a new issue is searchable at once (the column is generated).
    await record("gamma", "Gamma exploded", "boom.js");
    expect(await ids("exploded")).toEqual(["gamma"]);
  });

  it("drops the event user columns at version 12 and resumes an interrupted step", async () => {
    const { db, name } = await database();
    const store = createSqlStore({ db, dialect: mysqlStoreDialect });
    await store.migrate();
    const columns = ["user_id", "user_email", "user_name", "user_ip"];
    // Back to version 11, the step interrupted after its first column: three columns left.
    for (const column of columns.slice(1)) {
      await admin.query(
        `alter table \`${name}\`.events add column ${column} varchar(255) null`,
      );
      await admin.query(
        `create index events_${column} on \`${name}\`.events (project_id, ${column}, received_at, event_id)`,
      );
    }
    await admin.query(
      `insert into \`${name}\`.events(pk,project_id,event_id,issue_id,received_at,user_email,data) values('old','1','old','i','2024-01-01T00:00:00.000Z','someone@example.com','{}')`,
    );
    await admin.query(
      `delete from \`${name}\`.schema_version where version in (12, 13)`,
    );
    await store.migrate();
    const [left] = await admin.query(
      "select column_name from information_schema.columns where table_schema = ? and table_name = 'events' and column_name like 'user%'",
      [name],
    );
    expect(left).toEqual([]);
    const [indexes] = await admin.query(
      "select index_name from information_schema.statistics where table_schema = ? and table_name = 'events' and index_name like 'events_user%'",
      [name],
    );
    expect(indexes).toEqual([]);
    const [rows] = await admin.query(
      `select cast(pk as char) as pk from \`${name}\`.events`,
    );
    expect(rows).toEqual([{ pk: "old" }]);
  });
  it("serializes concurrent writers and duplicate event ids on separate pools", async () => {
    const { db: a, name } = await database();
    const { db: b } = await database(name);
    const left = createSqlStore({ db: a, dialect: mysqlStoreDialect });
    const right = createSqlStore({ db: b, dialect: mysqlStoreDialect });
    await Promise.all([left.migrate(), right.migrate()]);
    await Promise.all(
      Array.from({ length: 40 }, (_, i) =>
        (i % 2 ? left : right).recordEvent(
          occurrence(`e${i}`),
          stored(`e${i}`),
        ),
      ),
    );
    const duplicates = await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        (i % 2 ? left : right).recordEvent(
          occurrence("duplicate"),
          stored("duplicate"),
        ),
      ),
    );
    expect(duplicates.filter((result) => result.inserted)).toHaveLength(1);
    expect((await left.issues.get(PROJECT, ISSUE))?.count).toBe(41);
    expect(
      (await sql<{ n: number }>`select count(*) as n from events`.execute(a))
        .rows[0],
    ).toMatchObject({ n: 41 });
  });

  it("applies concurrent issue updates through both pools without a lost update", async () => {
    const { db: a, name } = await database();
    const { db: b } = await database(name);
    const left = createSqlStore({ db: a, dialect: mysqlStoreDialect });
    const right = createSqlStore({ db: b, dialect: mysqlStoreDialect });
    await left.migrate();
    await left.recordEvent(occurrence("one"), stored("one"));
    // An update that changes nothing still matches the row: found-rows semantics, no conflict.
    const same = await Promise.all([
      left.issues.update(PROJECT, ISSUE, { status: "unresolved" }),
      right.issues.update(PROJECT, ISSUE, { status: "unresolved" }),
    ]);
    expect(same.map((issue) => issue.status)).toEqual([
      "unresolved",
      "unresolved",
    ]);
    await Promise.all([
      left.recordEvent(occurrence("two", at(1)), stored("two", {}, at(1))),
      right.issues.update(PROJECT, ISSUE, { status: "resolved" }),
    ]);
    expect((await left.issues.get(PROJECT, ISSUE))?.count).toBe(2);
  });

  describe("changed versus matched rows", () => {
    async function updateCounts(foundRows: boolean) {
      const { name } = await database();
      const db: SqlDatabase = new Kysely({
        dialect: mysqlDialect(urlOf(name), { foundRows }),
      });
      databases.push(db);
      await createSqlStore({ db, dialect: mysqlStoreDialect }).migrate();
      await db
        .insertInto("orgs")
        .values({ pk: "o", version: 1, data: "{}" })
        .execute();
      const noChange = await db
        .updateTable("orgs")
        .set({ version: 1, data: "{}" })
        .where("pk", "=", "o")
        .executeTakeFirst();
      const change = await db
        .updateTable("orgs")
        .set({ version: 2 })
        .where("pk", "=", "o")
        .executeTakeFirst();
      const none = await db
        .updateTable("orgs")
        .set({ version: 3 })
        .where("pk", "=", "absent")
        .executeTakeFirst();
      return [noChange, change, none].map((r) => r.numUpdatedRows);
    }
    it("counts matched rows when the found-rows flag is pinned (the dialect default)", async () => {
      const [noChange, change, none] = await updateCounts(true);
      expect(noChange).toBe(1n);
      expect(change).toBe(1n);
      expect(none).toBe(0n);
      expect(mysqlStoreDialect.didUpdate(noChange)).toBe(true);
      expect(mysqlStoreDialect.didUpdate(none)).toBe(false);
    });
    it("would report an unchanged row as not updated without the flag", async () => {
      // Why the flag is pinned: this is the behaviour it prevents (an idempotent CAS would
      // read as a version conflict).
      const [noChange, change] = await updateCounts(false);
      expect(noChange).toBe(0n);
      expect(change).toBe(1n);
      expect(mysqlStoreDialect.didUpdate(noChange)).toBe(false);
    });
    it("reports an idempotent compare-and-set as a success, not a conflict", async () => {
      const store = await open();
      const org = {
        id: "o1",
        slug: "org",
        name: "Org",
        createdAt: at(0),
        version: 0,
      } as never;
      await store.projects.putOrg(org);
      await store.projects.putOrg(org);
      expect(await store.projects.getOrg("o1" as never)).toMatchObject({
        id: "o1",
      });
    });
  });

  it("creates indexes through information_schema and tolerates a repeat", async () => {
    const { db } = await database();
    await createSqlStore({ db, dialect: mysqlStoreDialect }).migrate();
    // A second call on an existing name is a no-op rather than a duplicate-key-name error.
    await mysqlStoreDialect.createIndex(db, "events_scan", "events", [
      "project_id",
      "received_at",
      "event_id",
    ]);
    await mysqlStoreDialect.dropIndex?.(db, "events_scan", "events");
    await mysqlStoreDialect.dropIndex?.(db, "events_scan", "events");
    await mysqlStoreDialect.createIndex(
      db,
      "events_scan",
      "events",
      ["project_id", "received_at desc", "event_id asc"],
      false,
    );
    const rows = await sql<{
      Column_name: string;
      Collation: string;
    }>`select column_name as Column_name, collation as Collation from information_schema.statistics where table_schema = database() and table_name = 'events' and index_name = 'events_scan' order by seq_in_index`.execute(
      db,
    );
    expect(rows.rows.map((row) => row.Collation)).toEqual(["A", "D", "A"]);
  });

  it("stores keys as byte strings: trailing spaces, case and non-ASCII values stay distinct", async () => {
    const store = await open();
    const values = ["a", "a ", "B", "é", "z", "😀", "ａ"];
    // Each value is one release facet and one user email, on its own event.
    for (const [i, value] of values.entries())
      await store.recordEvent(
        occurrence(`e${i}`, at(i)),
        stored(`e${i}`, { release: value, user: { email: value } }, at(i)),
      );
    const page = await store.stats.tagValues(PROJECT, ISSUE, "release", {
      limit: 50,
    });
    // Byte order: "B" (0x42) < "a" < "a " < "z" < "é" (0xC3) < "ａ" (0xEF) < emoji (0xF0).
    expect(page.items.map((item) => item.value)).toEqual([
      "B",
      "a",
      "a ",
      "z",
      "é",
      "ａ",
      "😀",
    ]);
    // The remaining query on free-form keys is the facet read above (a `group by` on the key
    // column): a PAD SPACE collation would fold "a" and "a " into one row. Event ids cannot hold
    // a space, so point lookups and `deleteBatch` are not affected. This replaces the check that
    // `deleteBySubject` used to carry ("removing a must not remove a with a trailing space").
  });

  it("round-trips non-ASCII documents and rejects values over the key bound", async () => {
    const store = await open();
    await store.recordEvent(
      occurrence("x"),
      stored("x", {
        payload: { message: "日本語 😀" },
        release: "é".repeat(100),
      }),
    );
    expect((await store.events.get(PROJECT, "x" as EventId))?.payload).toEqual({
      message: "日本語 😀",
    });
    // 256 bytes into varbinary(255): strict mode refuses instead of truncating.
    await expect(
      store.recordEvent(
        occurrence("y"),
        stored("y", { release: "é".repeat(128) }),
      ),
    ).rejects.toThrow();
    expect(await store.events.get(PROJECT, "y" as EventId)).toBeNull();
  });

  it("stores event documents beyond 64 KB", async () => {
    const store = await open();
    const big = "x".repeat(500_000);
    await store.recordEvent(
      occurrence("big"),
      stored("big", { payload: { big } }),
    );
    const saved = await store.events.get(PROJECT, "big" as EventId);
    expect((saved?.payload as { big?: string } | undefined)?.big).toBe(big);
  });

  it("rolls back a failed record group and leaves the lock free", async () => {
    const { db } = await database();
    let issueWrites = 0;
    const dialect = {
      ...mysqlStoreDialect,
      async upsert(...args: Parameters<typeof mysqlStoreDialect.upsert>) {
        if (args[1] === "issues" && ++issueWrites === 2)
          throw new Error("injected group failure");
        return mysqlStoreDialect.upsert(...args);
      },
    };
    const store = createSqlStore({ db, dialect });
    await store.migrate();
    await expect(
      store.recordEvents(
        ["first", "second"].map((id) => ({
          occurrence: occurrence(id),
          event: stored(id),
        })),
      ),
    ).rejects.toThrow("injected group failure");
    expect(await store.issues.get(PROJECT, ISSUE)).toBeNull();
    expect(await store.events.get(PROJECT, "first" as EventId)).toBeNull();
    // The row lock went with the rollback: the next write does not wait for it.
    await store.recordEvent(occurrence("third"), stored("third"));
    expect((await store.issues.get(PROJECT, ISSUE))?.count).toBe(1);
  });

  it("raises a conflict, not an overwrite, when another row owns the natural key", async () => {
    const store = await open();
    const org = (id: string, slug: string) =>
      ({ id, slug, name: slug, createdAt: at(0), version: 0 }) as never;
    await store.projects.putOrg(org("o1", "taken"));
    await expect(store.projects.putOrg(org("o2", "taken"))).rejects.toThrow(
      /Natural key|Conflict|exists/i,
    );
    expect(await store.projects.getOrg("o1" as never)).toMatchObject({
      id: "o1",
      slug: "taken",
    });
  });

  it("uses ordered indexes for issue, event, erasure and debug lookups", async () => {
    const { db } = await database();
    await createSqlStore({ db, dialect: mysqlStoreDialect }).migrate();
    await sql`set session cte_max_recursion_depth = 100000`.execute(db);
    const numbers = `(with recursive s(n) as (select 1 union all select n + 1 from s where n < 20000) select n from s) numbers`;
    await sql
      .raw(
        `insert into issues(pk,project_id,issue_id,fingerprint,status,first_seen,last_seen,count,data)
         select concat('i', n), n % 4, concat('issue', n), concat('f', n),
           if(n % 2 = 0, 'resolved', 'unresolved'),
           '2024-01-01T00:00:00.000Z', '2024-01-01T00:00:00.000Z', n, '{}' from ${numbers}`,
      )
      .execute(db);
    await sql
      .raw(
        `insert into events(pk,project_id,event_id,issue_id,received_at,data)
         select concat('e', n), n % 4, concat('event', n), concat('issue', n % 10),
           '2024-01-01T00:00:00.000Z', '{}' from ${numbers}`,
      )
      .execute(db);
    for (const table of [
      "orgs",
      "projects",
      "keys",
      "releases",
      "bundles",
      "archive_states",
      "erasures",
    ])
      await sql
        .raw(
          `insert into \`${table}\`(pk,project_id,lookup,scope,state,data) select concat('id', n), n % 4, concat('lookup', n), concat('scope', n % 100), if(n % 2 = 0, 'received', 'done'), '{}' from ${numbers}`,
        )
        .execute(db);
    await sql
      .raw(
        `insert into bundle_debug_ids(project_id,debug_id,bundle_pk) select n % 4, concat('debug', n), concat('id', n) from ${numbers}`,
      )
      .execute(db);
    for (const table of [
      "issues",
      "events",
      "orgs",
      "projects",
      "keys",
      "releases",
      "bundles",
      "erasures",
      "bundle_debug_ids",
    ])
      await sql.raw(`analyze table \`${table}\``).execute(db);
    const queries = ["select * from issues where issue_id = 'issue1'"];
    for (const sort of ["first_seen", "last_seen", "count"])
      for (const status of [false, true])
        queries.push(
          `select * from issues where project_id = '1' ${status ? "and status = 'resolved'" : ""} order by ${sort} desc, issue_id asc limit 20`,
        );
    for (const direction of ["asc", "desc"])
      queries.push(
        `select * from events where project_id = '1' and issue_id = 'issue1' order by received_at ${direction}, event_id ${direction} limit 20`,
      );
    queries.push(
      "select * from events where project_id = '1' and received_at < '2025' order by received_at, event_id limit 20",
    );
    queries.push(
      "select * from events where pk in ('event-key') and received_at <= '2025'",
      "select bundles.data from bundle_debug_ids join bundles on bundles.pk = bundle_debug_ids.bundle_pk where bundle_debug_ids.project_id = '1' and bundle_debug_ids.debug_id = 'debug1'",
      "select * from erasures where state = 'received' order by pk limit 20",
      "select * from erasures where project_id = '1' order by pk limit 20",
      "select * from erasures where project_id = '1' and state = 'received' order by pk limit 20",
      "select * from orgs where lookup = 'lookup1'",
      "select * from projects where scope = 'scope1' and lookup = 'lookup1'",
      "select * from projects order by pk limit 20",
      "select * from keys where project_id = '1'",
      "select * from keys where lookup = 'lookup1'",
      "select * from releases where project_id = '1' and lookup = 'lookup1'",
      "select * from releases where project_id = '1' order by pk limit 20",
      "select * from bundles where project_id = '1' and scope = 'scope1' order by pk limit 20",
    );
    for (const table of [
      "orgs",
      "projects",
      "keys",
      "releases",
      "bundles",
      "archive_states",
      "erasures",
      "issues",
      "events",
    ])
      queries.push(`select * from ${table} where pk = 'id1'`);
    for (const raw of queries) {
      // `keys` is a reserved word.
      const query = raw.replace(/from keys\b/, "from `keys`");
      const plan = (await sql
        .raw(`explain ${query}`)
        .execute(db)) as unknown as {
        rows: Array<{ type: string | null; key: string | null; Extra: string }>;
      };
      for (const step of plan.rows) {
        // A primary-key probe that matches nothing is resolved at planning time.
        if (/no matching row/i.test(step.Extra ?? "")) continue;
        expect(step.type, `${query} ${JSON.stringify(plan.rows)}`).not.toBe(
          "ALL",
        );
        expect(
          step.key,
          `${query} ${JSON.stringify(plan.rows)}`,
        ).not.toBeNull();
        expect(
          step.Extra ?? "",
          `${query} ${JSON.stringify(plan.rows)}`,
        ).not.toMatch(/filesort|temporary/i);
      }
    }
  }, 120000);
});
