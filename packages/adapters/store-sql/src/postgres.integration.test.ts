import { bootstrapDeployed } from "@moriyoshi/errtraq-core";
import { activeStoreContract, MemoryKV } from "@moriyoshi/errtraq-testing";
import { Kysely, sql } from "kysely";
import pg from "pg";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { ensureIamUser } from "./postgres-admin.js";
import {
  postgresDialect,
  postgresStoreDialect,
  rdsIamPoolConfig,
} from "./postgres-dialect.js";
import { createInitialSchema, type SqlDatabase } from "./schema.js";
import { createSqlStore } from "./store.js";

const connection = process.env.ERRTRAQ_TEST_POSTGRES;
const suite = connection ? describe : describe.skip;
suite("Postgres", () => {
  const admin = new pg.Pool({ connectionString: connection });
  const databases: SqlDatabase[] = [];
  const schemas: string[] = [];
  let sequence = 0;
  async function database(schema?: string) {
    const name = schema ?? `test_${process.pid}_${++sequence}`;
    if (!schema) {
      await admin.query(`create schema "${name}"`);
      schemas.push(name);
    }
    if (!connection) throw new Error("Postgres test connection missing");
    const url = new URL(connection);
    url.searchParams.set("options", `-csearch_path=${name}`);
    const db: SqlDatabase = new Kysely({
      dialect: postgresDialect(url.toString()),
    });
    databases.push(db);
    return { db, name };
  }
  // Each contract case opens its own pool; close them as the case ends so the many cases
  // together never exceed the server's connection limit.
  afterEach(async () => {
    for (const db of databases.splice(0)) await db.destroy();
  });
  afterAll(async () => {
    for (const db of databases.splice(0)) await db.destroy();
    for (const schema of schemas)
      await admin.query(`drop schema "${schema}" cascade`);
    await admin.end();
  });
  activeStoreContract(async () => {
    const { db } = await database();
    const store = createSqlStore({ db, dialect: postgresStoreDialect });
    await store.migrate();
    return store;
  });
  it("drops the event user columns at version 12 in its own schema, rows kept", async () => {
    const { db, name } = await database();
    const store = createSqlStore({ db, dialect: postgresStoreDialect });
    await store.migrate();
    // Back to version 11 in this schema only; another schema keeps an "events" table too.
    for (const column of ["user_id", "user_email", "user_name", "user_ip"]) {
      await admin.query(
        `alter table "${name}".events add column ${column} text`,
      );
      await admin.query(
        `create index events_${column} on "${name}".events (project_id, ${column}, received_at, event_id)`,
      );
    }
    await admin.query(
      `insert into "${name}".events(pk,project_id,event_id,issue_id,received_at,user_email,data) values('old','1','old','i','2024-01-01T00:00:00.000Z','someone@example.com','{}')`,
    );
    await admin.query(
      `delete from "${name}".schema_version where version in (12, 13)`,
    );
    await store.migrate();
    const columns = await admin.query(
      "select column_name from information_schema.columns where table_schema = $1 and table_name = 'events' and column_name like 'user%'",
      [name],
    );
    expect(columns.rows).toEqual([]);
    const indexes = await admin.query(
      "select indexname from pg_indexes where schemaname = $1 and indexname like 'events_user%'",
      [name],
    );
    expect(indexes.rows).toEqual([]);
    const rows = await admin.query(`select pk from "${name}".events`);
    expect(rows.rows).toEqual([{ pk: "old" }]);
  });
  it("serializes grouped writes through separate Postgres pools", async () => {
    const { db: a, name } = await database();
    const { db: b } = await database(name);
    const left = createSqlStore({ db: a, dialect: postgresStoreDialect });
    const right = createSqlStore({ db: b, dialect: postgresStoreDialect });
    await left.migrate();
    const projectId = "1" as import("@moriyoshi/errtraq-core").ProjectId;
    const issueId = "issue" as import("@moriyoshi/errtraq-core").IssueId;
    const time =
      "2025-01-01T00:00:00.000Z" as import("@moriyoshi/errtraq-core").Timestamp;
    const groups = Array.from({ length: 4 }, (_, n) =>
      Array.from({ length: 10 }, (_, i) => {
        const eventId =
          `${n}-${i}` as import("@moriyoshi/errtraq-core").EventId;
        const common = {
          projectId,
          issueId,
          eventId,
          timestamp: time,
          receivedAt: time,
        };
        return {
          occurrence: {
            ...common,
            fingerprint: "fp",
            title: "title",
            culprit: "",
            level: "error" as const,
            type: "error",
            metadata: {},
          },
          event: { ...common, level: "error" as const, tags: {}, payload: {} },
        };
      }),
    );
    const results = (
      await Promise.all(
        groups.map((group, i) => (i % 2 ? left : right).recordEvents(group)),
      )
    ).flat();
    expect(results.filter((result) => result?.isNew)).toHaveLength(1);
    expect((await left.issues.get(projectId, issueId))?.count).toBe(40);
  });
  it("migrates and bootstraps concurrently through separate Postgres pools", async () => {
    const { db: a, name } = await database();
    const { db: b } = await database(name);
    const left = createSqlStore({ db: a, dialect: postgresStoreDialect }),
      right = createSqlStore({ db: b, dialect: postgresStoreDialect });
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
    expect(saved).not.toHaveProperty("token");
    expect(await right.projects.getOrg(saved.orgId)).toMatchObject({
      id: saved.orgId,
    });
    expect(await bootstrapDeployed({ ...options, store: left })).toBe(
      "arn:bootstrap",
    );
  });
  it("upgrades existing bundle markers without losing active lookups", async () => {
    const { db } = await database();
    await db.schema
      .createTable("schema_version")
      .addColumn("version", "integer", (c) => c.primaryKey())
      .execute();
    await createInitialSchema(db, postgresStoreDialect);
    await db.insertInto("schema_version").values({ version: 1 }).execute();
    const legacy = {
      id: "old",
      projectId: "1",
      releaseId: "release",
      blobKey: "old-blob",
      debugIds: ["debug"],
    };
    const key = JSON.stringify(["1", "old"]);
    await db
      .insertInto("bundles")
      .values({
        pk: key,
        project_id: "1",
        scope: "release",
        data: JSON.stringify(legacy),
      })
      .execute();
    await db
      .insertInto("bundle_debug_ids")
      .values({ project_id: "1", debug_id: "debug", bundle_pk: key })
      .execute();
    const store = createSqlStore({ db, dialect: postgresStoreDialect });
    await store.migrate();
    expect(
      await store.releases.findBundleByDebugId(
        "1" as import("@moriyoshi/errtraq-core").ProjectId,
        "debug",
      ),
    ).toMatchObject({
      id: "old",
      state: "active",
      manifest: { blobKey: "old-blob", digest: "legacy", debugIdCount: 1 },
    });
  });
  it("serializes concurrent starters and concurrent writers on separate pools", async () => {
    const { db: a, name } = await database();
    const { db: b } = await database(name);
    const left = createSqlStore({ db: a, dialect: postgresStoreDialect });
    const right = createSqlStore({ db: b, dialect: postgresStoreDialect });
    await Promise.all([left.migrate(), right.migrate()]);
    const receivedAt =
      "2024-01-01T00:00:00.000Z" as import("@moriyoshi/errtraq-core").Timestamp;
    const projectId = "1" as import("@moriyoshi/errtraq-core").ProjectId;
    const issueId = "i" as import("@moriyoshi/errtraq-core").IssueId;
    await Promise.all(
      Array.from({ length: 40 }, async (_, i) => {
        const eventId = `e${i}` as import("@moriyoshi/errtraq-core").EventId;
        await (i % 2 ? left : right).recordEvent(
          {
            projectId,
            issueId,
            eventId,
            receivedAt,
            timestamp: receivedAt,
            fingerprint: "fp",
            title: "x",
            culprit: "",
            level: "error",
            type: "error",
            metadata: {},
          },
          {
            projectId,
            issueId,
            eventId,
            receivedAt,
            timestamp: receivedAt,
            level: "error",
            tags: {},
            payload: {},
          },
        );
      }),
    );
    const eventId = "duplicate" as import("@moriyoshi/errtraq-core").EventId;
    const occurrence = {
      projectId,
      issueId,
      eventId,
      receivedAt,
      timestamp: receivedAt,
      fingerprint: "fp",
      title: "x",
      culprit: "",
      level: "error" as const,
      type: "error",
      metadata: {},
    };
    const event = {
      projectId,
      issueId,
      eventId,
      receivedAt,
      timestamp: receivedAt,
      level: "error" as const,
      tags: {},
      payload: {},
    };
    const duplicateResults = await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        (i % 2 ? left : right).recordEvent(occurrence, event),
      ),
    );
    expect(duplicateResults.filter((result) => result.inserted)).toHaveLength(
      1,
    );
    expect((await left.issues.get(projectId, issueId))?.count).toBe(41);
    expect(
      (await sql`select count(*) as n from events`.execute(a)).rows[0],
    ).toMatchObject({ n: 41 });
  });
  it("asks the IAM password callback on each new pg connection", async () => {
    if (!connection) throw new Error("Postgres test connection missing");
    const url = new URL(connection);
    const iam = rdsIamPoolConfig({
      host: "db.example.rds.amazonaws.com",
      port: 5432,
      database: "errtraq",
      user: "errtraq",
      region: "us-east-1",
      ca: "-----BEGIN CERTIFICATE-----\nfixture\n-----END CERTIFICATE-----",
      environment: {
        AWS_ACCESS_KEY_ID: "AKID",
        AWS_SECRET_ACCESS_KEY: "secret",
      },
    });
    if (typeof iam.password !== "function")
      throw new Error("Expected password callback");
    const sign = iam.password;
    const tokens: string[] = [];
    // Local Postgres has no RDS IAM support: generate a token on the real pg callback,
    // then substitute its local password, using the existing local test TLS setting.
    const pool = new pg.Pool({
      ...iam,
      host: url.hostname,
      port: Number(url.port),
      database: url.pathname.slice(1),
      ssl: false,
      password: async () => {
        tokens.push(await sign());
        return decodeURIComponent(url.password);
      },
    });
    try {
      const [first, second] = await Promise.all([
        pool.connect(),
        pool.connect(),
      ]);
      first.release();
      second.release();
      expect(tokens).toHaveLength(2);
      expect(tokens.every((token) => token.includes("Action=connect"))).toBe(
        true,
      );
    } finally {
      await pool.end();
    }
  });
  it("releases connections after server-side statement timeouts", async () => {
    if (!connection) throw new Error("Postgres test connection missing");
    const url = new URL(connection);
    const app = `timeout_${process.pid}`;
    url.searchParams.set("application_name", app);
    const db: SqlDatabase = new Kysely({
      dialect: postgresDialect(url.toString(), 100),
    });
    databases.push(db);
    const attempts = await Promise.allSettled(
      Array.from({ length: 8 }, () => sql`select pg_sleep(0.3)`.execute(db)),
    );
    expect(attempts.every((result) => result.status === "rejected")).toBe(true);
    expect((await sql`select 1 as n`.execute(db)).rows[0]).toMatchObject({
      n: 1,
    });
    const count = await admin.query(
      "select count(*)::int as n from pg_stat_activity where application_name = $1",
      [app],
    );
    expect(count.rows[0].n).toBeLessThanOrEqual(4);
  });

  it("uses byte order for event ties and the latest-event pointer", async () => {
    const { db } = await database();
    const store = createSqlStore({ db, dialect: postgresStoreDialect });
    await store.migrate();
    const projectId = "1" as import("@moriyoshi/errtraq-core").ProjectId;
    const issueId = "i" as import("@moriyoshi/errtraq-core").IssueId;
    const receivedAt =
      "2024-01-01T00:00:00.000Z" as import("@moriyoshi/errtraq-core").Timestamp;
    // Identifiers are ASCII-only; byte order still differs from locale collation ("B" < "a").
    for (const id of ["a", "B"]) {
      const eventId = id as import("@moriyoshi/errtraq-core").EventId;
      await store.recordEvent(
        {
          projectId,
          issueId,
          eventId,
          receivedAt,
          timestamp: receivedAt,
          fingerprint: "fp",
          title: "x",
          culprit: "",
          level: "error",
          type: "error",
          metadata: {},
        },
        {
          projectId,
          issueId,
          eventId,
          receivedAt,
          timestamp: receivedAt,
          level: "error",
          tags: {},
          payload: {},
        },
      );
    }
    expect(
      (
        await store.events.listByIssue({ projectId, issueId, order: "asc" })
      ).items.map((item) => item.eventId),
    ).toEqual(["B", "a"]);
    expect((await store.issues.get(projectId, issueId))?.lastEventId).toBe("a");
  });

  it("uses ordered indexes for issue, event, erasure and debug lookups", async () => {
    const { db } = await database();
    await createSqlStore({ db, dialect: postgresStoreDialect }).migrate();
    await sql`insert into issues(pk,project_id,issue_id,fingerprint,status,first_seen,last_seen,count,data)
      select 'i' || n, (n % 100)::text, 'issue' || n, 'f' || n,
        case when n % 2 = 0 then 'resolved' else 'unresolved' end,
        '2024-01-01T00:00:00.000Z', '2024-01-01T00:00:00.000Z', n, '{}'
      from generate_series(1, 20000) n`.execute(db);
    await sql`insert into events(pk,project_id,event_id,issue_id,received_at,data)
      select 'e' || n, (n % 100)::text, 'event' || n, 'issue' || (n % 10),
        '2024-01-01T00:00:00.000Z', '{}' from generate_series(1, 20000) n`.execute(
      db,
    );
    for (const table of [
      "orgs",
      "projects",
      "keys",
      "releases",
      "bundles",
      "archive_states",
      "erasures",
    ]) {
      await sql
        .raw(
          `insert into ${table}(pk,project_id,lookup,scope,state,data) select 'id' || n, (n % 100)::text, 'lookup' || n, 'scope' || (n % 100), case when n % 2 = 0 then 'received' else 'done' end, '{}' from generate_series(1,20000) n`,
        )
        .execute(db);
    }
    await sql`insert into bundle_debug_ids(project_id,debug_id,bundle_pk)
      select (n % 100)::text, 'debug' || n, 'id' || n from generate_series(1,20000) n`.execute(
      db,
    );
    await sql`analyze`.execute(db);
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
    );
    queries.push(
      "select bundles.data from bundle_debug_ids join bundles on bundles.pk = bundle_debug_ids.bundle_pk where bundle_debug_ids.project_id = '1' and bundle_debug_ids.debug_id = 'debug1'",
    );
    queries.push(
      "select * from erasures where state = 'received' order by pk limit 20",
      "select * from erasures where project_id = '1' order by pk limit 20",
      "select * from erasures where project_id = '1' and state = 'received' order by pk limit 20",
    );
    queries.push(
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
    ]) {
      queries.push(`select * from ${table} where pk = 'id1'`);
    }
    for (const query of queries) {
      const result = await sql
        .raw(`explain (format json) ${query}`)
        .execute(db);
      const plan = JSON.stringify(result.rows);
      expect(plan, query).not.toMatch(/Seq Scan|"Node Type":"Sort"/);
      expect(plan, query).toMatch(
        /Index Scan|Index Only Scan|Bitmap Index Scan/,
      );
    }
  }, 30000);
  it("re-provisions after the migration as an administrator that is not a superuser", async () => {
    // Cloud SQL's cloudsqlsuperuser and RDS's rds_superuser can create roles but cannot grant on
    // tables another user owns; after the first migration the runtime user owns every table, so
    // the next bootstrap's provisioning must not grant on them (G8 run 2: SQLSTATE 42501).
    const database = `reprovision_${process.pid}`;
    const limited = `limited_admin_${process.pid}`;
    const user = `iam_user2_${process.pid}`;
    const hadRdsIam =
      (await admin.query("select 1 from pg_roles where rolname = 'rds_iam'"))
        .rowCount === 1;
    if (!hadRdsIam) await admin.query("create role rds_iam");
    await admin.query(
      `create role "${limited}" login createrole password 'limited-pw'`,
    );
    await admin.query(`grant rds_iam to "${limited}" with admin option`);
    await admin.query(`create database "${database}" owner "${limited}"`);
    if (!connection) throw new Error("Postgres test connection missing");
    const url = new URL(connection);
    url.pathname = `/${database}`;
    const asLimited = new URL(url);
    asLimited.username = limited;
    asLimited.password = "limited-pw";
    const adminClient = new pg.Client({
      connectionString: asLimited.toString(),
    });
    await adminClient.connect();
    let db: SqlDatabase | undefined;
    try {
      // A table the administrator created earlier still gets granted to the runtime user.
      await adminClient.query("create table legacy (id int)");
      await ensureIamUser(adminClient, user, database);
      await adminClient.query(`alter role "${user}" password 'iam-user-pw'`);
      const asUser = new URL(url);
      asUser.username = user;
      asUser.password = "iam-user-pw";
      db = new Kysely({ dialect: postgresDialect(asUser.toString()) });
      await createSqlStore({ db, dialect: postgresStoreDialect }).migrate();
      await ensureIamUser(adminClient, user, database);
      const legacy = await adminClient.query(
        "select has_table_privilege($1, 'public.legacy', 'insert') as ok",
        [user],
      );
      expect(legacy.rows).toEqual([{ ok: true }]);
    } finally {
      await db?.destroy();
      await adminClient.end();
      await admin.query(`drop database "${database}" with (force)`);
      await admin.query(`drop role if exists "${user}"`);
      await admin.query(`drop role if exists "${limited}"`);
      if (!hadRdsIam) await admin.query("drop role if exists rds_iam");
    }
  }, 60000);
  it("creates the IAM user as an administrator, then migrates and bootstraps as that user", async () => {
    const database = `bootstrap_${process.pid}`;
    const user = `iam_user_${process.pid}`;
    const hadRdsIam =
      (await admin.query("select 1 from pg_roles where rolname = 'rds_iam'"))
        .rowCount === 1;
    // RDS provides rds_iam; a plain server needs a stand-in for the grant to succeed.
    if (!hadRdsIam) await admin.query("create role rds_iam");
    await admin.query(`create database "${database}"`);
    if (!connection) throw new Error("Postgres test connection missing");
    const url = new URL(connection);
    url.pathname = `/${database}`;
    const adminClient = new pg.Client({ connectionString: url.toString() });
    await adminClient.connect();
    let db: SqlDatabase | undefined;
    try {
      await ensureIamUser(adminClient, user, database);
      await ensureIamUser(adminClient, user, database);
      await adminClient.query(`alter role "${user}" password 'iam-user-pw'`);
      const asUser = new URL(url);
      asUser.username = user;
      asUser.password = "iam-user-pw";
      db = new Kysely({ dialect: postgresDialect(asUser.toString()) });
      const store = createSqlStore({ db, dialect: postgresStoreDialect });
      await store.migrate();
      let secret: string | undefined;
      await bootstrapDeployed({
        stackName: "stack",
        store,
        kv: new MemoryKV(),
        vault: {
          async claim(_name, candidate) {
            secret ??= candidate;
            return { identifier: "arn", value: secret };
          },
        },
        secretName: "bootstrap",
        ingestUrl: "https://ingest.example/",
        orgSlug: "org",
        projectSlug: "project",
      });
      // The runtime user owns what it created, so later migrations need no further grants.
      const owners = await adminClient.query(
        "select distinct tableowner from pg_tables where schemaname = 'public'",
      );
      expect(owners.rows).toEqual([{ tableowner: user }]);
      expect(
        (
          await adminClient.query(
            "select 1 from pg_auth_members m join pg_roles r on r.oid = m.roleid join pg_roles u on u.oid = m.member where r.rolname = 'rds_iam' and u.rolname = $1",
            [user],
          )
        ).rowCount,
      ).toBe(1);
    } finally {
      await db?.destroy();
      await adminClient.end();
      await admin.query(`drop database "${database}" with (force)`);
      await admin.query(`drop role if exists "${user}"`);
      if (!hadRdsIam) await admin.query("drop role if exists rds_iam");
    }
  }, 30000);
});
