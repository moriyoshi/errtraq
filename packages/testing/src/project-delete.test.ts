import { readdir, readFile } from "node:fs/promises";
import {
  type ActiveStore,
  type ArtifactBundleId,
  BLOB_KEY_SHAPES,
  bootstrapProject,
  bundleDebugIdsDigest,
  ConsumerService,
  CRON_JOBS,
  createCronHandler,
  type Day,
  type Delivery,
  type ErasureId,
  type EventId,
  type IssueId,
  normalizeEvent,
  type OrgId,
  type Project,
  ProjectDeletionUnsupportedError,
  ProjectDeletionWorker,
  type ProjectId,
  type ProjectKeyId,
  projectBlobPrefixes,
  RecordHandler,
  type ReleaseId,
  requestProjectDeletion,
  subjectIndexPrefix,
  type Timestamp,
} from "@moriyoshi/errtraq-core";
import { describe, expect, it, vi } from "vitest";
import { type Scenario, scenario } from "./archival.js";
import { type ErasureScenario, erasureScenario } from "./erasure.js";
import { MemoryActiveStore } from "./memory-active.js";
import {
  MemoryArchiveStore,
  MemoryBlobStore,
  MemoryKV,
} from "./memory-other.js";
import { DeterministicIdGen, FakeClock } from "./shared.js";

const ORG = "org" as OrgId;
const A = "1" as ProjectId;
const B = "2" as ProjectId;
const C = "3" as ProjectId;
const DAY = "2024-01-01" as Day;
const TIMEOUT_MS = 60_000;
const FAR_FUTURE = "9999-12-31T23:59:59.999Z" as Timestamp;
const SETTLE_MS = 3_600_000;
const TICK_MS = 300_000;
const ISSUE = "issue" as IssueId;

const factory = async () => new MemoryActiveStore();
const logger = () => ({
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
});
const messages = (log: ReturnType<typeof logger>["info"]) =>
  log.mock.calls.map((call) => call[0]);

const liveProject = (id: ProjectId, slug: string): Project => ({
  id,
  orgId: ORG,
  slug,
  name: slug,
  retentionDays: 1,
});

async function record(
  store: ActiveStore,
  projectId: ProjectId,
  eventId: string,
  receivedAt: string,
  options: { overflow?: BlobStore; email?: string } = {},
): Promise<void> {
  const key = options.overflow ? `payloads/${projectId}/${eventId}` : undefined;
  if (key && options.overflow)
    await options.overflow.put(key, new TextEncoder().encode('{"big":1}'));
  const event = {
    projectId,
    eventId: eventId as EventId,
    issueId: ISSUE,
    timestamp: receivedAt as Timestamp,
    receivedAt: receivedAt as Timestamp,
    level: "error" as const,
    tags: { env: "prod" },
    payload: key ? {} : { eventId },
    ...(key ? { payloadBlobKey: key } : {}),
    ...(options.email ? { user: { email: options.email } } : {}),
  };
  await store.recordEvent(
    {
      projectId,
      issueId: ISSUE,
      eventId: event.eventId,
      fingerprint: "fp",
      timestamp: event.timestamp,
      receivedAt: event.receivedAt,
      title: "title",
      culprit: "",
      level: "error",
      type: "error",
      metadata: {},
    },
    event,
  );
}
type BlobStore = MemoryBlobStore;

/**
 * Everything but the events (and the archive) of one project: keys, releases, bundles with their
 * blobs, the ledger, the archive state, a subject manifest and the blob families of the plan.
 * Returns the blob keys written.
 */
async function seedProject(
  store: ActiveStore,
  blobs: MemoryBlobStore,
  projectId: ProjectId,
  options: { putProject?: boolean } = {},
): Promise<string[]> {
  if (options.putProject !== false)
    await store.projects.put(liveProject(projectId, `slug-${projectId}`));
  for (const n of [1, 2])
    await store.projects.putKey({
      id: `key-${projectId}-${n}` as ProjectKeyId,
      projectId,
      publicKey: `pk-${projectId}-${n}`,
      ...(n === 2
        ? { revokedAt: "2024-01-01T00:00:03.000Z" as Timestamp }
        : {}),
    });
  const releaseId = `rel-${projectId}` as ReleaseId;
  await store.releases.put({
    id: releaseId,
    projectId,
    version: "1.0",
    createdAt: "2024-01-01T00:00:01.000Z" as Timestamp,
  });
  for (const n of [1, 2]) {
    const debug = `debug-${projectId}-${n}`;
    const bundle = {
      id: `bundle-${projectId}-${n}` as ArtifactBundleId,
      projectId,
      releaseId,
      blobKey: `artifacts/bundles/${projectId}/sum${n}`,
      state: "pending" as const,
      pendingExpiresAt: "2024-01-01T00:00:20.000Z" as Timestamp,
      manifest: {
        blobKey: `artifacts/manifests/${projectId}/sum${n}/exp`,
        digest: await bundleDebugIdsDigest([debug]),
        debugIdCount: 1,
      },
    };
    await store.releases.beginBundle(bundle, bundle.manifest);
    await store.releases.putBundleDebugIds(
      projectId,
      bundle.id,
      [debug],
      [debug],
    );
    if (n === 1)
      await store.releases.verifyAndActivateBundle(projectId, bundle.id, [
        debug,
      ]);
  }
  // The subject manifest is fenced by the archive lease: take it, write, release it again.
  const existing = await store.meta.getArchiveState(projectId);
  const base = existing ?? {
    projectId,
    version: 0,
    archivedThrough: "2024-01-01T00:00:00.000Z" as Timestamp,
    seq: 0,
  };
  if (!existing)
    await store.meta.compareAndSetArchiveState(projectId, null, base);
  const leased = {
    ...base,
    version: base.version + 1,
    lease: {
      owner: "seed",
      until: "2999-01-01T00:00:00.000Z" as Timestamp,
    },
  };
  await store.meta.compareAndSetArchiveState(projectId, base.version, leased);
  await store.meta.compareAndSetSubjectManifest(
    projectId,
    DAY,
    null,
    { projectId, day: DAY, version: 0, blobKey: `subject-${projectId}` },
    {
      projectId,
      owner: "seed",
      version: leased.version,
      until: "2999-01-01T00:00:00.000Z" as Timestamp,
    },
  );
  const { lease: _lease, ...unleased } = leased;
  await store.meta.compareAndSetArchiveState(projectId, leased.version, {
    ...unleased,
    version: leased.version + 1,
  });
  const requested = "2024-01-01T00:00:01.000Z" as Timestamp;
  await store.meta.compareAndSetErasureRequest(
    projectId,
    `erase-${projectId}-0` as ErasureId,
    null,
    {
      id: `erase-${projectId}-0` as ErasureId,
      projectId,
      version: 0,
      requestedAt: requested,
      stateChangedAt: requested,
      state: "received",
      selector: { kind: "userId", value: "u" },
    },
  );
  await store.meta.compareAndSetErasureRequest(
    projectId,
    `erase-${projectId}-1` as ErasureId,
    null,
    {
      id: `erase-${projectId}-1` as ErasureId,
      projectId,
      version: 0,
      requestedAt: requested,
      stateChangedAt: requested,
      state: "done",
      selectorHash: "hash",
      completedAt: requested,
    },
  );
  const keys = [
    `envelopes/${projectId}/2024/aa/bb`,
    `payloads/records/${projectId}/ev/1-x`,
    `artifacts/bundles/${projectId}/sum1`,
    `artifacts/bundles/${projectId}/sum2`,
    `artifacts/manifests/${projectId}/sum1/exp`,
    `artifacts/manifests/${projectId}/sum2/exp`,
    `artifacts/deploys/${projectId}/${releaseId}.json`,
    `archive-overflow/${projectId}/1-w1-1.json`,
    `archive-overflow/${projectId}%2F2-w1-1.json`,
    `erasure/${projectId}/erase-${projectId}-0/files.json`,
    `${subjectIndexPrefix(projectId)}d/${DAY}/append/seg.parquet`,
    `${subjectIndexPrefix(projectId)}d/${DAY}/manifest/m.json`,
  ];
  for (const key of keys) await blobs.put(key, new TextEncoder().encode("x"));
  return keys;
}

const allKeys = async (blobs: MemoryBlobStore): Promise<string[]> => {
  const keys: string[] = [];
  let cursor: string | undefined;
  do {
    const page = await blobs.list("", cursor as never, 100);
    keys.push(...page.items);
    cursor = (page.nextCursor ?? undefined) as string | undefined;
  } while (cursor);
  return keys.sort();
};

/** Everything of one project that deletion removes, in a comparable shape. */
async function snapshot(
  store: ActiveStore,
  blobs: MemoryBlobStore,
  archive: MemoryArchiveStore,
  projectId: ProjectId,
) {
  const events = await store.events.scanOlderThan(projectId, FAR_FUTURE, {
    limit: 100,
  });
  const issues = await store.issues.list({
    projectId,
    sort: "lastSeen",
    limit: 100,
  });
  const releases = await store.releases.list(projectId, undefined, 100);
  const bundles = [];
  for (const release of releases.items)
    bundles.push(
      ...(
        await store.releases.listBundles(projectId, release.id, undefined, 100)
      ).items,
    );
  const series = await store.stats.series(projectId, [ISSUE], {
    from: "2024-01-01T00:00:00.000Z" as Timestamp,
    to: "2024-01-01T02:00:00.000Z" as Timestamp,
  });
  const keyPrefix = new RegExp(`/${projectId}(/|%2F)`);
  return {
    events: events.items.map((e) => e.eventId),
    issues: issues.items.map((i) => i.id),
    byId: (await store.issues.getById(ISSUE)).filter(
      (i) => i.projectId === projectId,
    ),
    stats: series.reduce((n, s) => n + s.buckets.length, 0),
    facets: (await store.stats.tagFacets(projectId, ISSUE, { limit: 10 }))
      .length,
    releases: releases.items,
    byVersion: await store.releases.getReleaseByVersion(projectId, "1.0"),
    bundles,
    pendingBundles: (
      await store.releases.listPendingBundles(
        projectId,
        FAR_FUTURE,
        undefined,
        100,
      )
    ).items,
    byDebugId: await Promise.all(
      [1, 2].map((n) =>
        store.releases.findBundleByDebugId(
          projectId,
          `debug-${projectId}-${n}`,
        ),
      ),
    ),
    keys: await store.projects.listKeys(projectId),
    publicKeys: await Promise.all(
      [1, 2].map((n) => store.projects.getKey(`pk-${projectId}-${n}`)),
    ),
    erasures: (await store.meta.listErasureRequests({ projectId, limit: 100 }))
      .items,
    archiveState: await store.meta.getArchiveState(projectId),
    manifest: await store.meta.getSubjectManifest(projectId, DAY),
    blobs: (await allKeys(blobs)).filter(
      (key) =>
        keyPrefix.test(`/${key.replace(/^[^/]+\//, "")}`) ||
        key.includes(`/${projectId}/`) ||
        key.includes(`/${projectId}%2F`),
    ),
    archived: (
      await archive.query({ projectId, order: "asc", limit: 100 })
    ).items.map((e) => e.eventId),
  };
}
const EMPTY = {
  events: [],
  issues: [],
  byId: [],
  stats: 0,
  facets: 0,
  releases: [],
  byVersion: null,
  bundles: [],
  pendingBundles: [],
  byDebugId: [null, null],
  keys: [],
  publicKeys: [null, null],
  erasures: [],
  archiveState: null,
  manifest: null,
  blobs: [],
  archived: [],
};

function workerOver(
  s: Scenario,
  extra: Partial<ConstructorParameters<typeof ProjectDeletionWorker>[0]> = {},
  log = logger(),
) {
  return {
    log,
    worker: new ProjectDeletionWorker({
      store: s.store,
      blobs: s.blobs,
      logger: log,
      clock: s.clock,
      invocationTimeoutMs: TIMEOUT_MS,
      ...extra,
    }),
  };
}

const request = (s: Scenario, id: ProjectId) =>
  requestProjectDeletion(
    s.store,
    liveProjectOf(s, id),
    { issuer: "iss", subject: "sub" },
    s.clock.now(),
  );
const projectsById = new WeakMap<object, Map<string, Project>>();
function liveProjectOf(s: Scenario, id: ProjectId): Project {
  const found = projectsById.get(s.store)?.get(id);
  if (!found) throw new Error(`Unknown project ${id}`);
  return found;
}
async function add(s: Scenario, project: Project): Promise<void> {
  await s.store.projects.put(project);
  const known = projectsById.get(s.store) ?? new Map<string, Project>();
  known.set(project.id, project);
  projectsById.set(s.store, known);
}

describe("requestProjectDeletion", () => {
  const setup = async () => {
    const store = new MemoryActiveStore();
    const project = liveProject(A, "web");
    await store.projects.putOrg({ id: ORG, slug: "org", name: "org" });
    await store.projects.put(project);
    for (const n of [1, 2])
      await store.projects.putKey({
        id: `k${n}` as ProjectKeyId,
        projectId: A,
        publicKey: `pk${n}`,
        ...(n === 2
          ? { revokedAt: "2024-01-01T00:00:03.000Z" as Timestamp }
          : {}),
      });
    return { store, project };
  };
  const now = "2024-02-01T00:00:00.000Z" as Timestamp;

  it("revokes every key, then marks with the renamed slug and a bumped version", async () => {
    const { store, project } = await setup();
    const calls: string[] = [];
    const putKey = store.projects.putKey.bind(store.projects);
    const put = store.projects.put.bind(store.projects);
    store.projects.putKey = async (key) => {
      calls.push(`putKey:${key.id}`);
      return putKey(key);
    };
    store.projects.put = async (p, options) => {
      calls.push("put");
      return put(p, options);
    };
    expect(
      await requestProjectDeletion(
        store,
        project,
        { issuer: "i", subject: "s" },
        now,
      ),
    ).toEqual({ marked: true });
    // Only the unrevoked key is written, and before the mark.
    expect(calls).toEqual(["putKey:k1", "put"]);
    const stored = await store.projects.getAny(A);
    expect(stored).toMatchObject({
      slug: "web-deleted-1",
      alertRulesVersion: 1,
      deletion: {
        state: "pending",
        requestedAt: now,
        by: { issuer: "i", subject: "s" },
        originalSlug: "web",
      },
    });
    expect((await store.projects.listKeys(A)).every((k) => k.revokedAt)).toBe(
      true,
    );
    expect(await store.projects.get(A)).toBeNull();
    // The slug is free for a new project at once.
    await store.projects.put(liveProject("9" as ProjectId, "web"));
    expect((await store.projects.getProjectBySlug(ORG, "web"))?.id).toBe("9");
  });

  it("is idempotent, and a stale caller or a concurrent request still answers 'being deleted'", async () => {
    const { store, project } = await setup();
    expect(
      await requestProjectDeletion(store, project, undefined, now),
    ).toEqual({
      marked: true,
    });
    // The same stale live record again: the compare-and-set loses, the re-read shows the mark.
    expect(
      await requestProjectDeletion(store, project, undefined, now),
    ).toEqual({
      marked: false,
    });
    const marked = (await store.projects.getAny(A)) as Project;
    expect(await requestProjectDeletion(store, marked, undefined, now)).toEqual(
      {
        marked: false,
      },
    );
    expect((await store.projects.getAny(A))?.alertRulesVersion).toBe(1);
  });

  it("retries once on a concurrent rules write and keeps that write's version bump", async () => {
    const { store, project } = await setup();
    await store.projects.put(
      { ...project, alertRulesVersion: 1, alertRules: [] },
      { expectedVersion: 0 },
    );
    // `project` is stale (version 0): the first compare-and-set loses, the second wins.
    expect(
      await requestProjectDeletion(store, project, undefined, now),
    ).toEqual({
      marked: true,
    });
    expect(await store.projects.getAny(A)).toMatchObject({
      alertRulesVersion: 2,
      alertRules: [],
    });
  });

  it("refuses before revoking or marking anything when the store cannot purge", async () => {
    const { store, project } = await setup();
    const noPurge = new Proxy(store, {
      get: (target, property) =>
        property === "capabilities"
          ? { ...target.capabilities, projectPurge: false }
          : Reflect.get(target, property, target),
    });
    await expect(
      requestProjectDeletion(noPurge, project, undefined, now),
    ).rejects.toBeInstanceOf(ProjectDeletionUnsupportedError);
    expect(
      (await store.projects.listKeys(A)).filter((k) => !k.revokedAt),
    ).toHaveLength(1);
    expect((await store.projects.getAny(A))?.deletion).toBeUndefined();
  });
});

describe("ProjectDeletionWorker", () => {
  /** Project A (erasure scenario: archived and active events, an erasure request) plus B. */
  async function fixture() {
    const e = await erasureScenario(factory);
    const s = e.s;
    await s.store.projects.putOrg({ id: ORG, slug: "org", name: "org" });
    const projectA = liveProject(A, "slug-1");
    await add(s, projectA);
    const keysA = await seedProject(s.store, s.blobs, A, { putProject: false });
    // The scenario's overflow payload and an unrelated organization chunk.
    await s.blobs.put(
      "artifacts/chunks/org/chunk1",
      new TextEncoder().encode("c"),
    );
    await add(s, liveProject(B, "slug-2"));
    await s.store.projects.put(liveProject(B, "slug-2"));
    await record(s.store, B, "b-old1", "2024-01-01T00:00:00.000Z", {
      overflow: s.blobs,
    });
    await record(s.store, B, "b-old2", "2024-01-01T00:01:00.000Z");
    await record(s.store, B, "b-new", "2024-02-29T12:00:00.000Z");
    const keysB = await seedProject(s.store, s.blobs, B, { putProject: false });
    await s.archive.append({
      batchId: "batch-b",
      dayRange: [DAY, DAY],
      rows: [
        (await s.store.events.get(B, "b-old1" as EventId)) as never,
        (await s.store.events.get(B, "b-old2" as EventId)) as never,
      ],
    });
    // An unfinished erasure request: its suppression and drain markers are in KV.
    const requested = await e.service.request(A, {
      kind: "email",
      value: "pii@example.org",
    });
    await e.service.confirmDrain(A, requested.id);
    return { e, s, keysA, keysB, requested };
  }
  const subjects = (e: ErasureScenario) => ({
    suppression: e.suppression,
    kv: e.kv,
  });

  it("purges a seeded project completely and leaves a neighbour untouched", async () => {
    const { e, s, requested } = await fixture();
    const { worker, log } = workerOver(s, {
      archive: s.archive,
      leases: s.worker({ owner: "purge" }),
      subjects: subjects(e),
    });
    const beforeA = await snapshot(s.store, s.blobs, s.archive as never, A);
    const beforeB = await snapshot(s.store, s.blobs, s.archive as never, B);
    // The seed really holds what the plan lists.
    expect(beforeA.events.length).toBeGreaterThan(4);
    expect(beforeA.archived.length).toBeGreaterThan(0);
    expect(beforeA.blobs.length).toBeGreaterThan(10);
    expect(beforeA.stats + beforeA.facets).toBeGreaterThan(0);
    expect(beforeA.erasures).toHaveLength(3);
    expect(beforeB.events).toHaveLength(3);
    expect(
      await e.suppression.matches({
        projectId: A,
        eventId: "x" as EventId,
        receivedAt: "2024-01-01T00:00:00.000Z" as Timestamp,
        user: { email: "pii@example.org" },
      }),
    ).toBe(true);
    expect(await e.kv.get(`erasure-drain/${A}/${requested.id}`)).toBe("1");

    expect(await request(s, A)).toEqual({ marked: true });

    // First tick: everything but the archive and the key and metadata rows goes. The settle
    // delay has not elapsed, so the archive is not purged yet.
    const first = await worker.run(s.clock.now());
    expect(first).toMatchObject({ projects: 1, completed: 0, waiting: 1 });
    const mid = await snapshot(s.store, s.blobs, s.archive as never, A);
    expect(mid).toMatchObject({
      events: [],
      issues: [],
      byId: [],
      stats: 0,
      facets: 0,
      releases: [],
      bundles: [],
      pendingBundles: [],
    });
    expect(mid.archived).toEqual(beforeA.archived);
    expect(mid.blobs).toEqual([]);
    expect((await s.store.projects.listKeys(A)).every((k) => k.revokedAt)).toBe(
      true,
    );
    expect(await e.kv.get(`erasure-drain/${A}/${requested.id}`)).toBeNull();
    expect(
      await e.suppression.matches({
        projectId: A,
        eventId: "x" as EventId,
        receivedAt: "2024-01-01T00:00:00.000Z" as Timestamp,
        user: { email: "pii@example.org" },
      }),
    ).toBe(false);
    expect((await s.store.projects.getAny(A))?.deletion?.state).toBe("pending");

    // After the settle delay: the archive once, the keys and metadata, then the first clean pass.
    s.clock.advance(SETTLE_MS);
    expect(await worker.run(s.clock.now())).toMatchObject({
      completed: 0,
      waiting: 1,
    });
    const purge = (await s.store.projects.getAny(A))?.deletion?.purge;
    expect(purge?.archivePurgedAt).toBeDefined();
    expect(purge?.cleanPassAt).toBeDefined();
    expect(await snapshot(s.store, s.blobs, s.archive as never, A)).toEqual(
      EMPTY,
    );
    // The next tick's clean pass confirms and writes the tombstone.
    s.clock.advance(TICK_MS);
    expect(await worker.run(s.clock.now())).toMatchObject({ completed: 1 });
    expect(messages(log.info)).toContain("Project deleted");

    const tomb = await s.store.projects.getAny(A);
    expect(tomb).toMatchObject({
      id: A,
      orgId: ORG,
      slug: "slug-1-deleted-1",
      name: "slug-1-deleted-1",
      retentionDays: 1,
      deletion: {
        state: "deleted",
        originalSlug: "slug-1",
        by: { issuer: "iss", subject: "sub" },
      },
    });
    expect(tomb).not.toHaveProperty("alertRules");
    expect(tomb?.deletion?.completedAt).toBeDefined();
    expect(await s.store.projects.get(A)).toBeNull();
    expect((await s.store.projects.listPendingDeletion()).items).toEqual([]);
    expect(await snapshot(s.store, s.blobs, s.archive as never, A)).toEqual(
      EMPTY,
    );
    expect(
      (await allKeys(s.blobs)).filter((key) =>
        key.startsWith("artifacts/chunks/"),
      ),
    ).toEqual(["artifacts/chunks/org/chunk1"]);
    // The neighbour is byte for byte what it was.
    expect(await snapshot(s.store, s.blobs, s.archive as never, B)).toEqual(
      beforeB,
    );
    expect((await s.store.projects.get(B))?.slug).toBe("slug-2");

    // A finished project is not worked on again, and its id is never handed out again.
    expect(await worker.run(s.clock.now())).toMatchObject({ projects: 0 });
    const reset = await bootstrapProject({
      store: s.store,
      kv: new MemoryKV(),
      ids: new DeterministicIdGen(),
      orgSlug: "org",
      projectSlug: "fresh",
    });
    expect(reset.project.id).not.toBe(A);
    expect(Number(reset.project.id)).toBeGreaterThan(2);
  });

  it("holds the archive back until the settle delay and while its lease is busy", async () => {
    const { e, s } = await fixture();
    const { worker, log } = workerOver(s, {
      archive: s.archive,
      leases: s.worker({ owner: "purge" }),
      subjects: subjects(e),
    });
    await request(s, A);
    const archived = (await snapshot(s.store, s.blobs, s.archive as never, A))
      .archived;
    s.clock.advance(SETTLE_MS - 1_000);
    await worker.run(s.clock.now());
    await worker.run(s.clock.now());
    expect(
      (await s.store.projects.getAny(A))?.deletion?.purge?.archivePurgedAt,
    ).toBeUndefined();
    expect(
      (await snapshot(s.store, s.blobs, s.archive as never, A)).archived,
    ).toEqual(archived);
    // Past the delay, but another holder has the archive lease: retried, never forced.
    s.clock.advance(2_000);
    const holder = s.worker({ owner: "other" });
    const lease = await holder.acquire(A);
    expect(lease).not.toBeNull();
    expect(await worker.run(s.clock.now())).toMatchObject({
      completed: 0,
      waiting: 1,
    });
    expect(messages(log.info)).toContain(
      "Project archive is busy; purge retries next tick",
    );
    expect(
      (await snapshot(s.store, s.blobs, s.archive as never, A)).archived,
    ).toEqual(archived);
    if (lease) await holder.release(lease);
    // The holder released: the next ticks purge the archive and finish.
    for (let i = 0; i < 4; i++) {
      s.clock.advance(TICK_MS);
      await worker.run(s.clock.now());
    }
    expect((await s.store.projects.getAny(A))?.deletion?.state).toBe("deleted");
    expect(
      (await snapshot(s.store, s.blobs, s.archive as never, A)).archived,
    ).toEqual([]);
  });

  it("bounds each tick by rows, passes and projects, and resumes from the stored progress", async () => {
    const s = await scenario(factory, { old: 6 });
    await seedProject(s.store, s.blobs, A, { putProject: false });
    await add(s, liveProject(A, "slug-1"));
    await add(s, liveProject(C, "slug-3"));
    for (const n of [1, 2, 3, 4])
      await record(s.store, C, `c${n}`, `2024-01-01T00:0${n}:00.000Z`);
    await s.store.projects.putOrg({ id: ORG, slug: "org", name: "org" });
    const { worker } = workerOver(s, {
      rowBudget: 2,
      maxPassesPerTick: 1,
      maxProjectsPerTick: 1,
    });
    const countEvents = async (id: ProjectId) =>
      (await s.store.events.scanOlderThan(id, FAR_FUTURE, { limit: 100 })).items
        .length;
    // C is requested after A: A is the oldest and takes every tick until it is done.
    await request(s, A);
    s.clock.advance(1_000);
    await request(s, C);
    const startA = await countEvents(A);
    expect(startA).toBe(8);
    const cStart = await countEvents(C);

    let ticks = 0;
    let previous = startA;
    for (; ticks < 200; ticks++) {
      const result = await worker.run(s.clock.now());
      const now = await countEvents(A);
      // Rows per step per pass are bounded; a tick works on one project only.
      expect(previous - now).toBeLessThanOrEqual(2);
      expect(result.projects).toBe(1);
      if (ticks === 0) {
        expect(now).toBe(6);
        expect(
          (await s.store.projects.getAny(A))?.deletion?.purge?.passes,
        ).toBe(1);
        expect(await countEvents(C)).toBe(cStart);
      }
      previous = now;
      if ((await s.store.projects.getAny(A))?.deletion?.state === "deleted")
        break;
      // C waits while A, the older request, is not finished.
      expect(await countEvents(C)).toBe(cStart);
      s.clock.advance(TICK_MS);
    }
    expect(ticks).toBeGreaterThan(10);
    expect(ticks).toBeLessThan(200);
    // C then proceeds the same way.
    for (let i = 0; i < 200; i++) {
      if ((await s.store.projects.getAny(C))?.deletion?.state === "deleted")
        break;
      s.clock.advance(TICK_MS);
      await worker.run(s.clock.now());
    }
    expect((await s.store.projects.getAny(C))?.deletion?.state).toBe("deleted");
    expect(await countEvents(C)).toBe(0);
  });

  it("resumes after a failed step: the tick fails, the next one completes", async () => {
    const s = await scenario(factory, { old: 2 });
    await s.store.projects.putOrg({ id: ORG, slug: "org", name: "org" });
    await add(s, liveProject(A, "slug-1"));
    await s.blobs.put("envelopes/1/ts/id/u1", new TextEncoder().encode("x"));
    await s.blobs.put("envelopes/1/ts/id/u2", new TextEncoder().encode("x"));
    const { worker, log } = workerOver(s);
    await request(s, A);
    const real = s.blobs.delete.bind(s.blobs);
    let failed = false;
    s.blobs.delete = async (key: string) => {
      if (key.startsWith("envelopes/") && !failed) {
        failed = true;
        throw new Error("boom");
      }
      return real(key);
    };
    await expect(worker.run(s.clock.now())).rejects.toBeInstanceOf(
      AggregateError,
    );
    expect(messages(log.error)).toContain("Project purge failed");
    expect((await s.store.projects.getAny(A))?.deletion?.state).toBe("pending");
    for (let i = 0; i < 20; i++) {
      s.clock.advance(SETTLE_MS);
      await worker.run(s.clock.now());
      if ((await s.store.projects.getAny(A))?.deletion?.state === "deleted")
        break;
    }
    expect((await s.store.projects.getAny(A))?.deletion?.state).toBe("deleted");
    expect(
      (await allKeys(s.blobs)).filter((k) => k.startsWith("envelopes/")),
    ).toEqual([]);
  });

  it("does not lose a concurrent version when it records progress", async () => {
    const s = await scenario(factory, { old: 1 });
    await s.store.projects.putOrg({ id: ORG, slug: "org", name: "org" });
    await add(s, liveProject(A, "slug-1"));
    await request(s, A);
    const { worker } = workerOver(s);
    const put = s.store.projects.put.bind(s.store.projects);
    let raced = false;
    s.store.projects.put = async (project, options) => {
      if (!raced && project.deletion?.purge) {
        raced = true;
        // Another tick writes first: the compare-and-set loses once, is merged and retried.
        const stored = (await s.store.projects.getAny(A)) as Project;
        await put({
          ...stored,
          alertRulesVersion: (stored.alertRulesVersion ?? 0) + 1,
        });
      }
      return put(project, options);
    };
    await worker.run(s.clock.now());
    expect(raced).toBe(true);
    const stored = await s.store.projects.getAny(A);
    expect(stored?.deletion?.purge?.passes).toBeGreaterThan(0);
    expect(stored?.alertRulesVersion).toBeGreaterThanOrEqual(3);
  });

  it("skips with a warning, and deletes nothing, when the store cannot purge", async () => {
    const s = await scenario(factory, { old: 2 });
    await s.store.projects.putOrg({ id: ORG, slug: "org", name: "org" });
    await add(s, liveProject(A, "slug-1"));
    await request(s, A);
    const noPurge = new Proxy(s.store, {
      get: (target, property) =>
        property === "capabilities"
          ? { ...target.capabilities, projectPurge: false }
          : Reflect.get(target, property, target),
    });
    const log = logger();
    const worker = new ProjectDeletionWorker({
      store: noPurge,
      blobs: s.blobs,
      logger: log,
      clock: s.clock,
      invocationTimeoutMs: TIMEOUT_MS,
    });
    expect(await worker.run(s.clock.now())).toMatchObject({
      skipped: true,
      projects: 0,
    });
    expect(log.warn).toHaveBeenCalledWith(
      "Project deletion skipped: the store does not support purge",
    );
    expect(
      (await s.store.events.scanOlderThan(A, FAR_FUTURE, { limit: 100 })).items,
    ).not.toHaveLength(0);
  });

  it("requires a settle delay above the archive lease timeout", () => {
    const s = new MemoryActiveStore();
    expect(
      () =>
        new ProjectDeletionWorker({
          store: s,
          blobs: new MemoryBlobStore(),
          logger: logger(),
          clock: new FakeClock(),
          settleSec: 100,
          invocationTimeoutMs: 60_000,
        }),
    ).toThrow(/settleSec/);
    expect(
      () =>
        new ProjectDeletionWorker({
          store: s,
          blobs: new MemoryBlobStore(),
          logger: logger(),
          clock: new FakeClock(),
          archive: new MemoryArchiveStore(),
        }),
    ).toThrow(/lease/);
  });

  it("is hosted by the cron handler under the project-delete job", async () => {
    expect(CRON_JOBS.find((job) => job.name === "project-delete")).toEqual({
      name: "project-delete",
      schedule: "*/5 * * * *",
      role: "cron",
      archiveRole: "archive",
    });
    const fired = "2024-01-01T00:00:00.000Z" as Timestamp;
    const runs: Timestamp[] = [];
    const log = logger();
    const wired = createCronHandler(
      log,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      {
        run: async (at) => {
          runs.push(at as Timestamp);
          return { projects: 0, completed: 0, waiting: 0, skipped: false };
        },
      },
    );
    await wired("project-delete", fired);
    expect(runs).toEqual([fired]);
    await createCronHandler(log)("project-delete", fired);
    expect(log.warn).toHaveBeenCalledWith("Cron job not implemented", {
      job: "project-delete",
    });
  });
});

describe("drop-at-commit guards", () => {
  const log = () => ({ debug() {}, info: vi.fn(), warn() {}, error() {} });
  const envelope = (id: string) =>
    `${JSON.stringify({ event_id: id })}\n${JSON.stringify({ type: "event" })}\n${JSON.stringify({ event_id: id, message: "late" })}\n`;
  const ingestDelivery = (projectId: string, blobKey: string, id: string) =>
    ({
      id: `d-${projectId}`,
      topic: "ingest",
      attempt: 1,
      message: {
        key: id,
        body: {
          projectId,
          blobKey,
          receivedAt: "2024-03-01T00:00:00.000Z",
        },
      },
    }) as Delivery;
  async function marked(store: ActiveStore, id: ProjectId, slug: string) {
    const project = liveProject(id, slug);
    await store.projects.put(project);
    await requestProjectDeletion(
      store,
      project,
      undefined,
      "2024-03-01T00:00:00.000Z" as Timestamp,
    );
  }

  it("drops a direct-mode ingest delivery of a pending, tombstoned or unknown project with its staged blob", async () => {
    const store = new MemoryActiveStore();
    const blobs = new MemoryBlobStore();
    const logger = log();
    await marked(store, A, "pending");
    await marked(store, B, "tomb");
    const tomb = (await store.projects.getAny(B)) as Project;
    await store.projects.put({
      ...tomb,
      alertRulesVersion: 2,
      deletion: {
        ...(tomb.deletion as NonNullable<Project["deletion"]>),
        state: "deleted",
      },
    });
    await store.projects.put(liveProject(C, "live"));
    const consumer = new ConsumerService({ store, blobs, logger });
    const batch: Delivery[] = [];
    for (const [project, id] of [
      ["1", "00000000000000000000000000000001"],
      ["2", "00000000000000000000000000000002"],
      ["99", "00000000000000000000000000000003"],
      ["3", "00000000000000000000000000000004"],
    ] as const) {
      await blobs.put(
        `envelopes/${project}/x`,
        new TextEncoder().encode(envelope(id)),
      );
      batch.push(ingestDelivery(project, `envelopes/${project}/x`, id));
    }
    const results = await consumer.handle(batch);
    expect(results.map((r) => r.action)).toEqual(["ack", "ack", "ack", "ack"]);
    for (const project of [A, B, "99" as ProjectId])
      expect(
        (await store.events.scanOlderThan(project, FAR_FUTURE, { limit: 10 }))
          .items,
      ).toEqual([]);
    // The live project's event is recorded; the others' staged blobs are gone.
    expect(
      (await store.events.scanOlderThan(C, FAR_FUTURE, { limit: 10 })).items,
    ).toHaveLength(1);
    expect(await blobs.head("envelopes/1/x")).toBeNull();
    expect(await blobs.head("envelopes/2/x")).toBeNull();
    expect(await blobs.head("envelopes/99/x")).toBeNull();
    expect(await blobs.head("envelopes/3/x")).toBeNull();
    expect(
      logger.info.mock.calls.filter(
        (call) => call[0] === "Dropped an event of a deleted project",
      ),
    ).toHaveLength(3);
    expect(await store.issues.getById(ISSUE)).toEqual([]);
  });

  it("drops a record message (inline or claim blob) of a hidden project, and writes nothing", async () => {
    const store = new MemoryActiveStore();
    const blobs = new MemoryBlobStore();
    const logger = log();
    await marked(store, A, "pending");
    await store.projects.put(liveProject(C, "live"));
    const handler = new RecordHandler({ store, blobs, logger });
    const delivery = async (
      projectId: ProjectId,
      n: number,
      mode: "inline" | "claim",
    ): Promise<Delivery> => {
      const value = await normalizeEvent(
        projectId,
        `0000000000000000000000000000000${n}` as EventId,
        "2024-03-01T00:00:00.000Z" as Timestamp,
        { message: `late ${n}` },
      );
      const record = {
        version: 1,
        occurrence: value.occurrence,
        event: value.event,
      };
      let body: unknown = JSON.parse(JSON.stringify(record));
      if (mode === "claim") {
        const blobKey = `payloads/records/${projectId}/${value.event.eventId}/1-x`;
        await blobs.put(
          blobKey,
          new TextEncoder().encode(JSON.stringify(record)),
        );
        body = { version: 1, blobKey };
      }
      return {
        id: `r${n}`,
        topic: "record",
        attempt: 1,
        message: {
          key: value.event.eventId,
          groupKey: value.event.issueId,
          body,
        },
      } as Delivery;
    };
    const batch = [
      await delivery(A, 1, "inline"),
      await delivery(A, 2, "claim"),
      await delivery("99" as ProjectId, 3, "inline"),
      await delivery(C, 4, "inline"),
    ];
    const results = await handler.handle(batch);
    expect(results.map((r) => r.action)).toEqual(["ack", "ack", "ack", "ack"]);
    for (const project of [A, "99" as ProjectId])
      expect(
        (await store.events.scanOlderThan(project, FAR_FUTURE, { limit: 10 }))
          .items,
      ).toEqual([]);
    expect(
      (await store.events.scanOlderThan(C, FAR_FUTURE, { limit: 10 })).items,
    ).toHaveLength(1);
    expect(await allKeys(blobs)).toEqual([]);
    expect(
      logger.info.mock.calls.filter(
        (call) => call[0] === "Dropped a record of a deleted project",
      ),
    ).toHaveLength(3);
  });

  it("leaves the erasure requests of a hidden project to the purge", async () => {
    const e = await erasureScenario(factory);
    const created = await e.service.request(A, {
      kind: "email",
      value: "subject@example.org",
    });
    const before = await e.s.store.events.scanOlderThan(A, FAR_FUTURE, {
      limit: 100,
    });
    const project = (await e.s.store.projects.get(A)) as Project;
    await requestProjectDeletion(
      e.s.store,
      project,
      undefined,
      e.s.clock.now(),
    );
    e.s.clock.advance(1_000_000);
    const result = await e.worker().run();
    expect(result).toMatchObject({ requests: 0, transitions: 0, skipped: 1 });
    expect((await e.request(created.id)).state).toBe("received");
    expect(
      (await e.s.store.events.scanOlderThan(A, FAR_FUTURE, { limit: 100 }))
        .items,
    ).toEqual(before.items);
  });
});

describe("blob key accounting", () => {
  it("lists the project prefixes, both archive-overflow forms included", () => {
    expect(projectBlobPrefixes("12" as ProjectId)).toEqual([
      "envelopes/12/",
      "payloads/12/",
      "payloads/records/12/",
      "artifacts/bundles/12/",
      "artifacts/manifests/12/",
      "artifacts/deploys/12/",
      "archive-overflow/12/",
      "archive-overflow/12%2F",
      "erasure/12/",
    ]);
    // Without an archive the role hosting the purge holds no `archive-overflow` grant, so the
    // prefix is not listed (no archive worker has ever written a manifest there).
    expect(
      projectBlobPrefixes("12" as ProjectId, { archive: false }).filter(
        (prefix) => prefix.startsWith("archive-overflow/"),
      ),
    ).toEqual([]);
    expect(subjectIndexPrefix("12" as ProjectId)).toBe(
      "subject-index/v1/p/12/",
    );
  });

  it("knows every blob key shape the core source builds", async () => {
    const dir = new URL("../../core/src/", import.meta.url);
    const found = new Map<string, string>();
    const pattern =
      /[`"'](?:envelopes|payloads|artifacts|archive-overflow|subject-index|erasure|cron)\/[^`"'\n]*[`"']/g;
    for (const name of await readdir(dir)) {
      if (
        !name.endsWith(".ts") ||
        name.endsWith(".test.ts") ||
        name === "project-blob-prefixes.ts"
      )
        continue;
      const lines = (await readFile(new URL(name, dir), "utf8")).split("\n");
      for (const line of lines) {
        const text = line.trim();
        if (
          text.startsWith("*") ||
          text.startsWith("//") ||
          text.startsWith("/*")
        )
          continue;
        for (const match of line.matchAll(pattern)) {
          const shape = match[0].slice(1, -1).replace(/\$\{[^}]*\}/g, "*");
          found.set(shape, name);
        }
      }
    }
    const unknown = [...found].filter(([shape]) => !(shape in BLOB_KEY_SHAPES));
    // A new key builder must be classified in `BLOB_KEY_SHAPES` (and, when project owned, listed
    // by `projectBlobPrefixes`), or project deletion would leave its blobs behind.
    expect(unknown).toEqual([]);
    expect(found.size).toBeGreaterThan(5);
  });
});
