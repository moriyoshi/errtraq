import {
  type ArchiveStore,
  ArchiveWorker,
  type ArtifactBundle,
  type ArtifactBundleId,
  type BootstrapVault,
  bootstrapDeployed,
  bundleDebugIdsDigest,
  createLeaseHolder,
  type Day,
  deleteExpiredEvents,
  deleteExpiredStats,
  type ErasureId,
  type ErasureRequest,
  type EventId,
  type IssueId,
  leaseTokenOf,
  type ProjectId,
  type Release,
  type ReleaseId,
  runBundleCleanup,
  type SecretSource,
  type Timestamp,
  toTimestamp,
} from "@moriyoshi/errtraq-core";
import {
  MemoryArchiveStore,
  MemoryBlobStore,
  MemoryKV,
  MemoryQueue,
} from "@moriyoshi/errtraq-testing";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { create } from "./postgres.js";
import {
  ensureRoleUsers,
  parseRoleConnectionString,
} from "./postgres-admin.js";
import {
  ROLE_USER_ROLES,
  rolePrivileges,
  type StackShape,
} from "./postgres-roles.js";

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
  api: `rt_api_${tag}`,
  cron: `rt_cron_${tag}`,
  archive: `rt_archive_${tag}`,
  release: `rt_release_${tag}`,
} as const;
const hardeningDatabase = `${database}_h`;
const archiveDatabase = `${database}_a`;
const hardeningUser = `rt_hard_${tag}`;
const password = "pw-for-the-role-lane";
const urlFor = (user: string, name = database) => {
  const url = new URL(connection ?? "postgres://x@127.0.0.1/x");
  url.username = user;
  url.password = password;
  url.pathname = `/${name}`;
  return url.toString();
};
const secrets: Record<string, string> = {
  SHARED: "",
  INGEST: "",
  CONSUMER: "",
  RECORD: "",
  NOTIFIER: "",
  API: "",
  CRON: "",
  ARCHIVE: "",
};
const secretSource: SecretSource = {
  async read(identifier) {
    const value = secrets[identifier];
    if (!value) throw new Error("missing");
    return value;
  },
};
const ALL_ROLE_BINDINGS = {
  ERRTRAQ_POSTGRES_SECRET_INGEST: "INGEST",
  ERRTRAQ_POSTGRES_SECRET_CONSUMER: "CONSUMER",
  ERRTRAQ_POSTGRES_SECRET_RECORD: "RECORD",
  ERRTRAQ_POSTGRES_SECRET_NOTIFIER: "NOTIFIER",
  ERRTRAQ_POSTGRES_SECRET_API: "API",
  ERRTRAQ_POSTGRES_SECRET_CRON: "CRON",
  ERRTRAQ_POSTGRES_SECRET_ARCHIVE: "ARCHIVE",
  ERRTRAQ_POSTGRES_SECRET_RELEASE: "RELEASE",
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
  const open = async (
    names: Record<string, string>,
    archive?: boolean,
    release?: boolean,
  ) => {
    const store = await create({
      config: { mode: "secret" },
      bindings: bindingsOf(names),
      secretSource,
      ...(archive === undefined ? {} : { archive }),
      ...(release === undefined ? {} : { release }),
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
  /** A superuser connection to another database of the server. */
  const adminOn = (name: string) => {
    const url = new URL(connection ?? "postgres://x@127.0.0.1/x");
    url.pathname = `/${name}`;
    return new pg.Pool({ connectionString: url.toString(), max: 1 });
  };
  let projectId = "" as ProjectId;
  let publicKey = "";

  beforeAll(async () => {
    secrets.SHARED = urlFor(users.owner);
    secrets.INGEST = urlFor(users.ingest);
    secrets.CONSUMER = urlFor(users.consumer);
    secrets.RECORD = urlFor(users.record);
    secrets.NOTIFIER = urlFor(users.notifier);
    secrets.API = urlFor(users.api);
    secrets.CRON = urlFor(users.cron);
    secrets.ARCHIVE = urlFor(users.archive);
    secrets.RELEASE = urlFor(users.release);
    await admin.query(
      `create role "${users.owner}" login createrole password '${password}'`,
    );
    await admin.query(`create database "${database}" owner "${users.owner}"`);
    // On a server older than 15 the schema belongs to the bootstrap superuser and PUBLIC may
    // create in it, so the operator closes it once; bootstrap refuses to run otherwise (below).
    const setup = adminOn(database);
    await setup.query(`grant create on schema public to "${users.owner}"`);
    await setup.query("revoke create on schema public from public");
    await setup.end();
    // The bootstrap workload: the shared credential and every role credential.
    const store = await open({
      ERRTRAQ_POSTGRES_SECRET: "SHARED",
      ...ALL_ROLE_BINDINGS,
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
    for (const name of [database, hardeningDatabase, archiveDatabase])
      await admin.query(`drop database if exists "${name}"`).catch(() => {});
    for (const user of [...Object.values(users), hardeningUser])
      await admin.query(`drop role if exists "${user}"`).catch(() => {});
    await admin.end();
  });

  it("created non-privileged login users, and grants only the matrix", async () => {
    const owner = await as(users.owner);
    const attributes = await owner.query(
      "select rolname, rolsuper, rolcreaterole, rolcreatedb, rolbypassrls, rolcanlogin from pg_roles where rolname = any($1)",
      [Object.values(users).filter((user) => user !== users.owner)],
    );
    expect(attributes.rows).toHaveLength(ROLE_USER_ROLES.length);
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
    for (const role of ROLE_USER_ROLES)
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
            rolePrivileges(role, { archive: false, release: false })[table] as
              | readonly string[]
              | undefined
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
    // The one write it holds: a rule's last-fired time in the durable KV facet (`alert:last:`).
    await store.kv.put("alert:last:r1", "2024-01-01T00:00:00.000Z", {
      ttlSec: 60,
    });
    expect(await store.kv.get("alert:last:r1")).toBe(
      "2024-01-01T00:00:00.000Z",
    );
    const pool = await as(users.notifier);
    for (const text of [
      "insert into issues default values",
      "update events set level = 'x'",
      "delete from events",
      "select 1 from keys",
    ])
      expect(await attempt(pool, text)).toBe("42501");
  });

  /** A record of one event for the issue, through the record user's store. */
  const record = async (issue: string, event: string, at = time) => {
    const store = await open({ ERRTRAQ_POSTGRES_SECRET_RECORD: "RECORD" });
    const common = {
      projectId,
      issueId: issue as IssueId,
      eventId: event as EventId,
      timestamp: at,
      receivedAt: at,
    };
    await store.recordEvents([
      {
        occurrence: {
          ...common,
          fingerprint: `fp-${issue}`,
          title: "title",
          culprit: "",
          level: "error",
          type: "error",
          metadata: {},
        },
        event: {
          ...common,
          level: "error",
          tags: { environment: "prod" },
          payload: {},
        },
      },
    ]);
  };
  const bundleOf = async (
    id: string,
    releaseId: ReleaseId,
    ids: string[],
    pendingExpiresAt: Timestamp,
  ) => {
    const manifest = {
      blobKey: `manifests/${id}`,
      digest: await bundleDebugIdsDigest(ids),
      debugIdCount: ids.length,
    };
    const bundle: ArtifactBundle = {
      id: id as ArtifactBundleId,
      projectId,
      releaseId,
      blobKey: `bundles/${id}`,
      state: "pending",
      pendingExpiresAt,
      manifest,
    };
    return { bundle, manifest, ids };
  };
  const erasureOf = (
    id: string,
    version: number,
    state: "received" | "active-purged" = "received",
  ): ErasureRequest => ({
    id: id as ErasureId,
    projectId,
    version,
    requestedAt: time,
    stateChangedAt: time,
    state,
    selector: { kind: "eventIds", eventIds: ["e2" as EventId] },
  });

  it("lets the api user run every route's repository calls and refuses the rest", async () => {
    const store = await open({ ERRTRAQ_POSTGRES_SECRET_API: "API" });
    // Projects, organizations, keys (the listings, the lookups, the alert rules write).
    const project = await store.projects.get(projectId);
    expect(project?.id).toBe(projectId);
    const orgId = project?.orgId as NonNullable<typeof project>["orgId"];
    expect((await store.projects.getOrg(orgId))?.id).toBe(orgId);
    expect((await store.projects.getOrgBySlug("org"))?.id).toBe(orgId);
    expect((await store.projects.getProjectBySlug(orgId, "project"))?.id).toBe(
      projectId,
    );
    expect((await store.projects.list(undefined, 10)).items).toHaveLength(1);
    expect(
      (await store.projects.listByOrg(orgId, undefined, 10)).items,
    ).toHaveLength(1);
    const [ownKey] = await store.projects.listKeys(projectId);
    expect(ownKey).toBeDefined();
    // The DELETE request revokes the DSN keys: `putKey` is an upsert (INSERT and UPDATE, never DELETE).
    await store.projects.putKey(ownKey as NonNullable<typeof ownKey>);
    await store.projects.put({
      ...(project as NonNullable<typeof project>),
      alertRulesVersion: 1,
    });
    expect((await store.projects.get(projectId))?.alertRulesVersion).toBe(1);
    // Issues and events (reads) and the status change.
    const issueId = "issue-2" as IssueId;
    expect(await store.issues.getById(issueId)).toHaveLength(1);
    expect((await store.issues.get(projectId, issueId))?.status).toBe(
      "unresolved",
    );
    expect(
      (await store.issues.list({ projectId, sort: "lastSeen", limit: 10 }))
        .items.length,
    ).toBeGreaterThan(0);
    expect(
      (await store.issues.update(projectId, issueId, { status: "resolved" }))
        .status,
    ).toBe("resolved");
    expect((await store.events.get(projectId, "e2" as EventId))?.eventId).toBe(
      "e2",
    );
    expect(
      (await store.events.listByIssue({ projectId, issueId, limit: 10 })).items,
    ).toHaveLength(1);
    // Statistics (reads).
    const stats = store.stats;
    expect(stats).toBeDefined();
    const window = {
      from: "2024-12-31T00:00:00.000Z" as Timestamp,
      to: "2025-01-02T00:00:00.000Z" as Timestamp,
    };
    await stats?.series(projectId, [issueId], window);
    await stats?.tagFacets(projectId, issueId, { limit: 3 });
    await stats?.tagValues(projectId, issueId, "environment", { limit: 5 });
    // Releases and the bundle upload protocol: begin, chunk, activate, read.
    const release: Release = {
      id: "rel-1" as ReleaseId,
      projectId,
      version: "1.0.0",
      createdAt: time,
    };
    await store.releases.put(release);
    await store.releases.put({ ...release, finalizedAt: time });
    expect((await store.releases.get(projectId, release.id))?.finalizedAt).toBe(
      time,
    );
    expect(
      (await store.releases.getReleaseByVersion(projectId, "1.0.0"))?.id,
    ).toBe(release.id);
    expect(
      (await store.releases.list(projectId, undefined, 10)).items,
    ).toHaveLength(1);
    const active = await bundleOf(
      "b-active",
      release.id,
      ["d1", "d2"],
      "2999-01-01T00:00:00.000Z" as Timestamp,
    );
    await store.releases.beginBundle(active.bundle, active.manifest);
    await store.releases.putBundleDebugIds(
      projectId,
      active.bundle.id,
      active.ids,
      active.ids,
    );
    await store.releases.verifyAndActivateBundle(
      projectId,
      active.bundle.id,
      active.ids,
    );
    expect(
      (await store.releases.getBundle(projectId, active.bundle.id))?.state,
    ).toBe("active");
    expect(
      (await store.releases.listBundles(projectId, release.id, undefined, 10))
        .items,
    ).toHaveLength(1);
    expect(
      (await store.releases.findBundleByDebugId(projectId, "d1"))?.id,
    ).toBe(active.bundle.id);
    // Bundle deletion (`DELETE .../files/artifact-bundles`): the row and its markers.
    const doomed = await bundleOf(
      "b-doomed",
      release.id,
      ["x1"],
      "2999-01-01T00:00:00.000Z" as Timestamp,
    );
    await store.releases.beginBundle(doomed.bundle, doomed.manifest);
    await store.releases.putBundleDebugIds(
      projectId,
      doomed.bundle.id,
      doomed.ids,
      doomed.ids,
    );
    await store.releases.verifyAndActivateBundle(
      projectId,
      doomed.bundle.id,
      doomed.ids,
    );
    await store.releases.deleteBundle(projectId, doomed.bundle.id);
    expect(
      await store.releases.findBundleByDebugId(projectId, "x1"),
    ).toBeNull();
    // An expired pending bundle with a marker, left for the cron role's cleanup.
    const stale = await bundleOf(
      "b-stale",
      release.id,
      ["s1", "s2"],
      "2025-01-01T00:00:00.000Z" as Timestamp,
    );
    await store.releases.beginBundle(stale.bundle, stale.manifest);
    await store.releases.putBundleDebugIds(
      projectId,
      stale.bundle.id,
      ["s1"],
      stale.ids,
    );
    // The erasure ledger: the API creates the requests, and reads and lists them. Two of them,
    // one each for the cron and the archive role to advance.
    await store.meta.compareAndSetErasureRequest(
      projectId,
      "er-cron" as ErasureId,
      null,
      erasureOf("er-cron", 0),
    );
    await store.meta.compareAndSetErasureRequest(
      projectId,
      "er-archive" as ErasureId,
      null,
      erasureOf("er-archive", 0),
    );
    expect(
      (await store.meta.getErasureRequest(projectId, "er-cron" as ErasureId))
        ?.version,
    ).toBe(0);
    expect(
      (
        await store.meta.listErasureRequests({
          projectId,
          state: "received",
          limit: 10,
        })
      ).items,
    ).toHaveLength(2);
    // Without an archive the federated query never reads the watermark: no grant for it.
    await expect(store.meta.getArchiveState(projectId)).rejects.toMatchObject({
      code: "42501",
    });

    const pool = await as(users.api);
    for (const text of [
      "select 1 from archive_states",
      "delete from keys",
      "delete from projects",
      "delete from orgs",
      "update orgs set data = '{}'",
      "insert into orgs (pk, data) values ('x', '{}')",
      "delete from issues",
      "insert into issues default values",
      "delete from events",
      "update events set level = 'x'",
      "update issue_stats_hourly set count = 0",
      "delete from issue_tag_counts",
      "update issue_tag_totals set total_count = 0",
      "delete from releases",
      "update bundle_debug_ids set debug_id = 'x'",
      "insert into archive_states (pk, data) values ('x', '{}')",
      "update archive_states set data = '{}'",
      "update erasures set data = '{}'",
      "delete from erasures",
      "select 1 from subject_manifests",
      "select 1 from schema_version",
      "create table intruder (x int)",
    ])
      expect(await attempt(pool, text), text).toBe("42501");
  });

  it("lets the cron user run the erasure worker's, the retention sweep's and the bundle cleanup's calls", async () => {
    await record("issue-3", "e3");
    const store = await open({ ERRTRAQ_POSTGRES_SECRET_CRON: "CRON" });
    const logger = { info() {}, warn() {}, error() {} };
    const blobs = new MemoryBlobStore();
    const now = toTimestamp(new Date());
    // Bundle cleanup: the expired pending bundle goes, with its marker and manifest blob.
    await blobs.put(
      "manifests/b-stale",
      new TextEncoder().encode(JSON.stringify(["s1", "s2"])),
    );
    expect(
      await runBundleCleanup(
        {
          projects: store.projects,
          releases: store.releases,
          blobs,
          logger,
          persistCursor: true,
        },
        now,
      ),
    ).toBe(1);
    expect(await store.projects.get(projectId)).not.toBeNull();
    // The erasure worker's lease (archive_states), its purge of the subject's events (events,
    // issues), its ledger transition (erasures) and a subject-index manifest.
    const leases = createLeaseHolder({
      store,
      clock: { now: () => toTimestamp(new Date()) },
    });
    const lease = await leases.acquire(projectId);
    expect(lease).not.toBeNull();
    if (!lease) return;
    await leases.renew(lease);
    const listed = await store.meta.listErasureRequests({
      projectId,
      state: "received",
      limit: 10,
    });
    expect(listed.items.length).toBe(2);
    await store.meta.compareAndSetErasureRequest(
      projectId,
      "er-cron" as ErasureId,
      0,
      erasureOf("er-cron", 1, "active-purged"),
    );
    expect(await store.events.get(projectId, "e2" as EventId)).not.toBeNull();
    await store.events.deleteBatch(projectId, ["e2" as EventId]);
    expect(
      (await store.issues.repairAfterErasure(projectId, "issue-2" as IssueId))
        .id,
    ).toBe("issue-2");
    const token = leaseTokenOf(lease);
    expect(token).not.toBeNull();
    const day = "2025-01-01" as Day;
    const ref = { projectId, day, version: 0, blobKey: "subject-index/x" };
    if (token) {
      await store.meta.compareAndSetSubjectManifest(
        projectId,
        day,
        null,
        ref,
        token,
      );
      await store.meta.compareAndSetSubjectManifest(
        projectId,
        day,
        0,
        { ...ref, version: 1 },
        token,
      );
    }
    expect((await store.meta.getSubjectManifest(projectId, day))?.version).toBe(
      1,
    );
    expect((await store.meta.getArchiveState(projectId))?.lease?.owner).toBe(
      lease.owner,
    );
    await leases.release(lease);
    // The retention sweep: expired events and expired statistics buckets.
    const swept = await deleteExpiredEvents({
      store,
      blobs,
      logger,
      projectId,
      retentionDays: 1,
      now,
    });
    expect(swept.deleted).toBe(1);
    expect(
      (await deleteExpiredStats({ store, projectId, now })).deleted,
    ).toBeGreaterThan(0);

    // The project purge (hosted by cron without an archive). Its "keys" and "meta" families are
    // exercised by the archive user below: the ledger rows of the next test live in this project.
    for (const family of ["issues", "bundles", "releases"] as const)
      await expect(
        store.purge.deleteFamily(projectId, family, { limit: 100 }),
      ).resolves.toMatchObject({ hasMore: false });

    const pool = await as(users.cron);
    for (const text of [
      "select 1 from orgs",
      "select 1 from schema_version",
      "insert into events default values",
      "update events set level = 'x'",
      "update issue_stats_hourly set count = 0",
      "insert into issue_stats_hourly default values",
      "delete from projects",
      "delete from orgs",
      "insert into bundles (pk, data) values ('x', '{}')",
      "update bundle_debug_ids set debug_id = 'x'",
      "insert into bundle_debug_ids default values",
      "insert into erasures (pk, data) values ('x', '{}')",
      "create table intruder (x int)",
    ])
      expect(await attempt(pool, text), text).toBe("42501");
  });

  it("lets the archive user archive, delete the archived rows, run the erasure ledger and refuses the rest", async () => {
    await record("issue-4", "e4");
    const store = await open({ ERRTRAQ_POSTGRES_SECRET_ARCHIVE: "ARCHIVE" });
    const logger = { info() {}, warn() {}, error() {} };
    const blobs = new MemoryBlobStore();
    const archive: ArchiveStore = new MemoryArchiveStore();
    const worker = new ArchiveWorker({
      store,
      blobs,
      archive,
      queue: new MemoryQueue().producer,
      logger,
      clock: { now: () => toTimestamp(new Date()) },
    });
    // The archival worker: lease, scan, mark, commit, delete the archived rows.
    expect((await store.projects.list(undefined, 10)).items).toHaveLength(1);
    expect((await store.projects.get(projectId))?.id).toBe(projectId);
    expect(await worker.run(projectId)).toMatchObject({
      status: "done",
      rows: 1,
    });
    expect(await store.events.get(projectId, "e4" as EventId)).toBeNull();
    const lease = await worker.acquire(projectId);
    expect(lease).not.toBeNull();
    if (!lease) return;
    expect((await store.meta.getArchiveState(projectId))?.seq).toBeGreaterThan(
      0,
    );
    // Housekeeping's scan and the erasure host's purge, repair and ledger.
    await store.events.scanOlderThan(projectId, toTimestamp(new Date()), {
      limit: 1,
    });
    expect(await store.events.get(projectId, "e4" as EventId)).toBeNull();
    await expect(
      store.issues.repairAfterErasure(projectId, "issue-4" as IssueId),
    ).resolves.toMatchObject({ id: "issue-4" });
    await store.meta.compareAndSetErasureRequest(
      projectId,
      "er-archive" as ErasureId,
      0,
      erasureOf("er-archive", 1, "active-purged"),
    );
    expect(
      (await store.meta.getErasureRequest(projectId, "er-archive" as ErasureId))
        ?.version,
    ).toBe(1);
    const token = leaseTokenOf(lease);
    const day = "2025-01-02" as Day;
    if (token)
      await store.meta.compareAndSetSubjectManifest(
        projectId,
        day,
        null,
        { projectId, day, version: 0, blobKey: "subject-index/y" },
        token,
      );
    expect((await store.meta.getSubjectManifest(projectId, day))?.version).toBe(
      0,
    );
    await worker.release(lease);
    expect(
      (
        await deleteExpiredStats({
          store,
          projectId,
          now: toTimestamp(new Date()),
        })
      ).hasMore,
    ).toBe(false);

    // The project purge (hosted by the archive role in a stack with an archive).
    for (const family of [
      "issues",
      "bundles",
      "releases",
      "keys",
      "meta",
    ] as const)
      await expect(
        store.purge.deleteFamily(projectId, family, { limit: 100 }),
      ).resolves.toMatchObject({ hasMore: false });

    const pool = await as(users.archive);
    for (const text of [
      "select 1 from orgs",
      "select 1 from schema_version",
      "insert into events default values",
      "update events set level = 'x'",
      "delete from projects",
      "delete from orgs",
      "update issue_stats_hourly set count = 0",
      "insert into erasures (pk, data) values ('x', '{}')",
      "insert into bundles (pk, data) values ('x', '{}')",
      "create table intruder (x int)",
    ])
      expect(await attempt(pool, text), text).toBe("42501");
  });

  it("derives cron's and api's grants from the stack's shape, and converges when the shape changes", async () => {
    await admin.query(
      `create database "${archiveDatabase}" owner "${users.owner}"`,
    );
    const setup = adminOn(archiveDatabase);
    await setup.query(`grant create on schema public to "${users.owner}"`);
    await setup.query("revoke create on schema public from public");
    await setup.end();
    const names: Record<string, string> = {
      ERRTRAQ_POSTGRES_SECRET: "A_SHARED",
    };
    secrets.A_SHARED = urlFor(users.owner, archiveDatabase);
    for (const role of ROLE_USER_ROLES) {
      secrets[`A_${role.toUpperCase()}`] = urlFor(users[role], archiveDatabase);
      names[`ERRTRAQ_POSTGRES_SECRET_${role.toUpperCase()}`] =
        `A_${role.toUpperCase()}`;
    }
    const ownerPool = new pg.Pool({
      connectionString: urlFor(users.owner, archiveDatabase),
      max: 1,
    });
    closers.push(() => ownerPool.end());
    const asHere = (user: string) => {
      const pool = new pg.Pool({
        connectionString: urlFor(user, archiveDatabase),
        max: 1,
      });
      pool.on("error", () => {});
      closers.push(() => pool.end());
      return pool;
    };
    const matrixIsExactly = async (shape: StackShape) => {
      const tables = (
        await ownerPool.query(
          "select tablename from pg_tables where schemaname = 'public'",
        )
      ).rows.map((row) => row.tablename as string);
      for (const role of ROLE_USER_ROLES)
        for (const table of tables)
          for (const operation of ["select", "insert", "update", "delete"]) {
            const granted = (
              await ownerPool.query(
                "select has_table_privilege($1, $2, $3) as ok",
                [users[role], `public.${table}`, operation],
              )
            ).rows[0].ok as boolean;
            const expected = (
              rolePrivileges(role, shape)[table] as
                | readonly string[]
                | undefined
            )?.includes(operation);
            expect(
              granted,
              `${shape.archive ? "archive" : "no archive"}: ${role} ${operation} on ${table}`,
            ).toBe(expected ?? false);
          }
    };
    // A stack with an archive: the erasure worker, the retention sweep and the index maintenance
    // belong to the archive role, so cron keeps bundle cleanup only and api may read the watermark.
    const withArchive = await open(names, true);
    await withArchive.migrate();
    await matrixIsExactly({ archive: true, release: false });
    const cron = asHere(users.cron);
    for (const text of [
      "select 1 from events",
      "select 1 from issues",
      "select 1 from issue_stats_hourly",
      "select 1 from archive_states",
      "select 1 from erasures",
      "select 1 from subject_manifests",
      "delete from events",
      "update issues set status = status",
    ])
      expect(await attempt(cron, text), text).toBe("42501");
    for (const text of [
      "select 1 from projects",
      "select 1 from bundles",
      "delete from bundles where false",
      "update bundles set pk = pk where false",
      "delete from bundle_debug_ids where false",
    ])
      expect(await attempt(cron, text), text).toBe("ok");
    const cronStore = await open(
      { ERRTRAQ_POSTGRES_SECRET_CRON: "A_CRON" },
      true,
    );
    expect(
      await runBundleCleanup(
        {
          projects: cronStore.projects,
          releases: cronStore.releases,
          blobs: new MemoryBlobStore(),
          logger: { info() {}, warn() {}, error() {} },
          persistCursor: true,
        },
        toTimestamp(new Date()),
      ),
    ).toBe(0);
    const api = asHere(users.api);
    expect(await attempt(api, "select 1 from archive_states")).toBe("ok");
    expect(await attempt(api, "update archive_states set data = '{}'")).toBe(
      "42501",
    );
    // The shape changes (the archive is removed): the next bootstrap grants cron its erasure and
    // retention tables again and takes the watermark away from api.
    const withoutArchive = await open(names, false);
    await withoutArchive.migrate();
    await matrixIsExactly({ archive: false, release: false });
    expect(await attempt(cron, "select 1 from erasures")).toBe("ok");
    expect(await attempt(api, "select 1 from archive_states")).toBe("42501");
    // And back.
    await (await open(names, true)).migrate();
    await matrixIsExactly({ archive: true, release: false });
    expect(await attempt(cron, "select 1 from erasures")).toBe("42501");
    // A stack that deploys the release role: the release user writes releases and bundles and the
    // api user is left with SELECT on them (R2a).
    await (await open(names, false, true)).migrate();
    await matrixIsExactly({ archive: false, release: true });
    const release = asHere(users.release);
    for (const text of [
      "select 1 from orgs",
      "select 1 from projects",
      "select 1 from releases",
      "delete from bundles where false",
      "delete from bundle_debug_ids where false",
    ])
      expect(await attempt(release, text), text).toBe("ok");
    for (const text of [
      "select 1 from keys",
      "select 1 from events",
      "select 1 from issues",
      "select 1 from kv_entries",
      "delete from releases where false",
      "update projects set data = data",
    ])
      expect(await attempt(release, text), text).toBe("42501");
    for (const text of [
      "delete from bundles where false",
      "delete from bundle_debug_ids where false",
      "update releases set pk = pk where false",
    ])
      expect(await attempt(api, text), text).toBe("42501");
    expect(await attempt(api, "select 1 from bundles")).toBe("ok");
  }, 60_000);

  it("closes CREATE on the schema to PUBLIC, whichever the server's default, and re-running is a no-op", async () => {
    await admin.query(
      `create database "${hardeningDatabase}" owner "${users.owner}"`,
    );
    const target = new URL(urlFor(users.owner, hardeningDatabase));
    const asAdmin = adminOn(hardeningDatabase);
    closers.push(() => asAdmin.end());
    // The state an older server starts in: PUBLIC may create tables.
    await asAdmin.query("grant create on schema public to public");
    const owner = new pg.Pool({ connectionString: target.toString(), max: 1 });
    closers.push(() => owner.end());
    const queryable = {
      query: async (text: string, values?: unknown[]) => ({
        rows: (await owner.query(text, values)).rows as unknown[],
      }),
    };
    const credential = parseRoleConnectionString(
      "ingest",
      urlFor(hardeningUser, hardeningDatabase),
    );
    const version = Number(
      (await owner.query("show server_version_num")).rows[0].server_version_num,
    );
    if (version < 150000) {
      // On 14 and older the schema belongs to the bootstrap superuser, so the owner's REVOKE does
      // nothing; bootstrap refuses instead of leaving the role users able to create tables.
      await expect(
        ensureRoleUsers(
          queryable,
          users.owner,
          [credential],
          hardeningDatabase,
          { archive: false, release: false },
        ),
      ).rejects.toMatchObject({ reason: "public-create-open" });
      await asAdmin.query(`grant create on schema public to "${users.owner}"`);
      await asAdmin.query("revoke create on schema public from public");
    }
    await ensureRoleUsers(
      queryable,
      users.owner,
      [credential],
      hardeningDatabase,
      { archive: false, release: false },
    );
    await ensureRoleUsers(
      queryable,
      users.owner,
      [credential],
      hardeningDatabase,
      { archive: false, release: false },
    );
    const roleUser = new pg.Pool({
      connectionString: urlFor(hardeningUser, hardeningDatabase),
      max: 1,
    });
    roleUser.on("error", () => {});
    closers.push(() => roleUser.end());
    expect(await attempt(roleUser, "create table intruder (x int)")).toBe(
      "42501",
    );
  });

  it("converges after a later migration: a new table stays closed until the matrix names it", async () => {
    const owner = await as(users.owner);
    await owner.query("create table later_migration (x int)");
    await owner.query("insert into later_migration values (1)");
    const store = await open({
      ERRTRAQ_POSTGRES_SECRET: "SHARED",
      ...ALL_ROLE_BINDINGS,
    });
    await store.migrate();
    await store.migrate();
    for (const user of Object.values(users).filter((u) => u !== users.owner))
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
