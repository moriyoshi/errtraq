import {
  type BootstrapVault,
  bootstrapDeployed,
  type EventId,
  type IssueId,
  type ProjectId,
  type SecretSource,
  type Timestamp,
} from "@moriyoshi/errtraq-core";
import { MemoryKV } from "@moriyoshi/errtraq-testing";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { create } from "./postgres.js";
import { ROLE_PRIVILEGES } from "./postgres-roles.js";

// Opt-in lane (`pnpm test:postgres`): a real server and a schema owner that is NOT a superuser
// (CREATEROLE only, as on a managed service), proving what each role user can do and is refused.
const connection = process.env.ERRTRAQ_TEST_POSTGRES;
const suite = connection ? describe : describe.skip;
const tag = `${process.pid}_${Date.now().toString(36)}`;
const database = `roles_${tag}`;
const users = {
  owner: `rt_owner_${tag}`,
  ingest: `rt_ingest_${tag}`,
  consumer: `rt_consumer_${tag}`,
  record: `rt_record_${tag}`,
  notifier: `rt_notifier_${tag}`,
} as const;
const password = "pw-for-the-role-lane";
const urlFor = (user: string) => {
  const url = new URL(connection ?? "postgres://x@127.0.0.1/x");
  url.username = user;
  url.password = password;
  url.pathname = `/${database}`;
  return url.toString();
};
const secrets: Record<string, string> = {
  SHARED: "",
  INGEST: "",
  CONSUMER: "",
  RECORD: "",
  NOTIFIER: "",
};
const secretSource: SecretSource = {
  async read(identifier) {
    const value = secrets[identifier];
    if (!value) throw new Error("missing");
    return value;
  },
};
const bindingsOf = (names: Record<string, string>) => names;
const time = "2025-01-01T00:00:00.000Z" as Timestamp;

suite("Postgres per-role users", () => {
  const admin = new pg.Pool({ connectionString: connection });
  const closers: Array<() => Promise<void>> = [];
  const as = async (user: string) => {
    const pool = new pg.Pool({ connectionString: urlFor(user), max: 1 });
    pool.on("error", () => {});
    closers.push(() => pool.end());
    return pool;
  };
  const open = async (names: Record<string, string>) => {
    const store = await create({
      config: { mode: "secret" },
      bindings: bindingsOf(names),
      secretSource,
    } as never);
    closers.push(() => store.close());
    return store;
  };
  /** The SQLSTATE of a refused statement, or "ok". */
  const attempt = async (pool: pg.Pool, text: string) => {
    try {
      await pool.query(text);
      return "ok";
    } catch (error) {
      return (error as { code?: string }).code ?? "error";
    }
  };
  let projectId = "" as ProjectId;
  let publicKey = "";

  beforeAll(async () => {
    secrets.SHARED = urlFor(users.owner);
    secrets.INGEST = urlFor(users.ingest);
    secrets.CONSUMER = urlFor(users.consumer);
    secrets.RECORD = urlFor(users.record);
    secrets.NOTIFIER = urlFor(users.notifier);
    await admin.query(
      `create role "${users.owner}" login createrole password '${password}'`,
    );
    await admin.query(`create database "${database}" owner "${users.owner}"`);
    // The bootstrap workload: the shared credential and every role credential.
    const store = await open({
      ERRTRAQ_POSTGRES_SECRET: "SHARED",
      ERRTRAQ_POSTGRES_SECRET_INGEST: "INGEST",
      ERRTRAQ_POSTGRES_SECRET_CONSUMER: "CONSUMER",
      ERRTRAQ_POSTGRES_SECRET_RECORD: "RECORD",
      ERRTRAQ_POSTGRES_SECRET_NOTIFIER: "NOTIFIER",
    });
    await store.migrate();
    let saved: string | undefined;
    const vault: BootstrapVault = {
      async claim(_name, candidate) {
        saved ??= candidate;
        return { identifier: "bootstrap", value: saved };
      },
    };
    await bootstrapDeployed({
      store,
      kv: new MemoryKV(),
      vault,
      stackName: "stack",
      secretName: "bootstrap",
      ingestUrl: "https://ingest.example/",
      orgSlug: "org",
      projectSlug: "project",
    });
    const owner = await as(users.owner);
    const keys = await owner.query("select data from keys");
    const key = JSON.parse(keys.rows[0].data as string);
    projectId = key.projectId;
    publicKey = key.publicKey;
  }, 60_000);
  afterAll(async () => {
    for (const close of closers.splice(0)) await close().catch(() => {});
    await admin.query(`drop database if exists "${database}"`).catch(() => {});
    for (const user of Object.values(users))
      await admin.query(`drop role if exists "${user}"`).catch(() => {});
    await admin.end();
  });

  it("created non-privileged login users, and grants only the matrix", async () => {
    const owner = await as(users.owner);
    const attributes = await owner.query(
      "select rolname, rolsuper, rolcreaterole, rolcreatedb, rolbypassrls, rolcanlogin from pg_roles where rolname = any($1)",
      [Object.values(users).filter((user) => user !== users.owner)],
    );
    expect(attributes.rows).toHaveLength(4);
    for (const row of attributes.rows)
      expect(row).toMatchObject({
        rolsuper: false,
        rolcreaterole: false,
        rolcreatedb: false,
        rolbypassrls: false,
        rolcanlogin: true,
      });
    const tables = (
      await owner.query(
        "select tablename from pg_tables where schemaname = 'public'",
      )
    ).rows.map((row) => row.tablename as string);
    for (const role of ["ingest", "consumer", "record", "notifier"] as const)
      for (const table of tables)
        for (const operation of [
          "select",
          "insert",
          "update",
          "delete",
          "truncate",
          "references",
          "trigger",
        ]) {
          const granted = (
            await owner.query("select has_table_privilege($1, $2, $3) as ok", [
              users[role],
              `public.${table}`,
              operation,
            ])
          ).rows[0].ok as boolean;
          const expected = (
            ROLE_PRIVILEGES[role][table] as readonly string[] | undefined
          )?.includes(operation);
          expect(granted, `${role} ${operation} on ${table}`).toBe(
            expected ?? false,
          );
        }
  });

  it("lets the ingest user read keys and nothing else", async () => {
    const pool = await as(users.ingest);
    const found = await pool.query("select data from keys where lookup = $1", [
      publicKey,
    ]);
    expect(found.rows).toHaveLength(1);
    expect(await attempt(pool, "select 1 from projects")).toBe("42501");
    expect(await attempt(pool, "select 1 from events")).toBe("42501");
    expect(await attempt(pool, "select 1 from schema_version")).toBe("42501");
    expect(await attempt(pool, "delete from keys")).toBe("42501");
    expect(
      await attempt(pool, "insert into keys (pk, data) values ('x', '{}')"),
    ).toBe("42501");
    expect(await attempt(pool, "update keys set data = '{}'")).toBe("42501");
    expect(await attempt(pool, "create table intruder (x int)")).toBe("42501");
    expect(await attempt(pool, "drop table keys")).toBe("42501");
    expect(await attempt(pool, "truncate keys")).toBe("42501");
    expect(await attempt(pool, "create role evil login")).toBe("42501");
  });

  it("serves the ingest workload end to end: its store reads the key and is ready", async () => {
    // Exactly what the ingest-only workload holds: its own credential, no shared one.
    const store = await open({ ERRTRAQ_POSTGRES_SECRET_INGEST: "INGEST" });
    expect((await store.projects.getKey(publicKey))?.projectId).toBe(projectId);
    expect(await store.projects.getKey("errtraq-readiness-probe")).toBeNull();
    await expect(store.projects.list(undefined, 1)).rejects.toMatchObject({
      code: "42501",
    });
  });

  it("lets the consumer user record events and repair, and refuses its neighbours' tables", async () => {
    const store = await open({ ERRTRAQ_POSTGRES_SECRET_CONSUMER: "CONSUMER" });
    const issueId = "issue-1" as IssueId;
    const eventId = "e1" as EventId;
    const common = {
      projectId,
      issueId,
      eventId,
      timestamp: time,
      receivedAt: time,
    };
    const result = await store.recordEvent(
      {
        ...common,
        fingerprint: "fp",
        title: "title",
        culprit: "",
        level: "error",
        type: "error",
        metadata: {},
      },
      {
        ...common,
        level: "error",
        tags: { environment: "prod" },
        payload: {},
      },
    );
    expect(result.inserted).toBe(true);
    expect(await store.events.get(projectId, eventId)).toMatchObject({
      eventId,
    });
    expect((await store.projects.get(projectId))?.id).toBe(projectId);
    expect(await store.releases.findBundleByDebugId(projectId, "none")).toBe(
      null,
    );
    await store.events.deleteBatch(projectId, [eventId]);
    expect(await store.events.get(projectId, eventId)).toBeNull();
    await store.issues.repairAfterErasure(projectId, issueId);
    const pool = await as(users.consumer);
    expect(await attempt(pool, "select 1 from keys")).toBe("42501");
    expect(await attempt(pool, "select 1 from orgs")).toBe("42501");
    expect(await attempt(pool, "delete from issues")).toBe("42501");
    expect(await attempt(pool, "delete from projects")).toBe("42501");
    expect(await attempt(pool, "update projects set data = '{}'")).toBe(
      "42501",
    );
    expect(await attempt(pool, "select 1 from erasures")).toBe("42501");
  });

  it("lets the record user write the record tables and read projects only", async () => {
    const store = await open({ ERRTRAQ_POSTGRES_SECRET_RECORD: "RECORD" });
    const issueId = "issue-2" as IssueId;
    const eventId = "e2" as EventId;
    const common = {
      projectId,
      issueId,
      eventId,
      timestamp: time,
      receivedAt: time,
    };
    const [result] = await store.recordEvents([
      {
        occurrence: {
          ...common,
          fingerprint: "fp2",
          title: "title",
          culprit: "",
          level: "error",
          type: "error",
          metadata: {},
        },
        event: { ...common, level: "error", tags: {}, payload: {} },
      },
    ]);
    expect(result?.inserted).toBe(true);
    expect((await store.issues.get(projectId, issueId))?.count).toBe(1);
    const pool = await as(users.record);
    expect(await attempt(pool, "delete from events")).toBe("42501");
    expect(await attempt(pool, "select 1 from keys")).toBe("42501");
    expect(await attempt(pool, "select 1 from bundles")).toBe("42501");
  });

  it("lets the notifier user read and refuses every write", async () => {
    const store = await open({ ERRTRAQ_POSTGRES_SECRET_NOTIFIER: "NOTIFIER" });
    expect((await store.projects.get(projectId))?.id).toBe(projectId);
    expect(await store.events.get(projectId, "e2" as EventId)).not.toBeNull();
    const pool = await as(users.notifier);
    for (const text of [
      "insert into issues (pk, project_id, issue_id, fingerprint, status, first_seen, last_seen, count, data) values ('p', 'p', 'p', 'p', 'p', 'p', 'p', 1, '{}')",
      "update events set level = 'x'",
      "delete from events",
      "select 1 from keys",
    ])
      expect(await attempt(pool, text)).toBe("42501");
  });

  it("converges after a later migration: a new table stays closed until the matrix names it", async () => {
    const owner = await as(users.owner);
    await owner.query("create table later_migration (x int)");
    await owner.query("insert into later_migration values (1)");
    const store = await open({
      ERRTRAQ_POSTGRES_SECRET: "SHARED",
      ERRTRAQ_POSTGRES_SECRET_INGEST: "INGEST",
      ERRTRAQ_POSTGRES_SECRET_CONSUMER: "CONSUMER",
      ERRTRAQ_POSTGRES_SECRET_RECORD: "RECORD",
      ERRTRAQ_POSTGRES_SECRET_NOTIFIER: "NOTIFIER",
    });
    await store.migrate();
    await store.migrate();
    for (const user of [users.ingest, users.consumer, users.notifier])
      expect(
        await attempt(await as(user), "select 1 from later_migration"),
      ).toBe("42501");
    // Re-granting repairs drift: a stray grant is revoked again.
    await owner.query(`grant select on keys to "${users.notifier}"`);
    await store.migrate();
    expect(await attempt(await as(users.notifier), "select 1 from keys")).toBe(
      "42501",
    );
  });

  it("refuses a role user that is the schema owner", async () => {
    const saved = secrets.INGEST;
    secrets.INGEST = urlFor(users.owner);
    try {
      const store = await open({
        ERRTRAQ_POSTGRES_SECRET: "SHARED",
        ERRTRAQ_POSTGRES_SECRET_INGEST: "INGEST",
      });
      await expect(store.migrate()).rejects.toMatchObject({
        reason: "same-as-owner",
      });
    } finally {
      secrets.INGEST = saved;
    }
  });
});
