import {
  type ActiveStore,
  type ArchiveState,
  type ArtifactBundleId,
  bundleDebugIdsDigest,
  type Cursor,
  type Day,
  type ErasureId,
  type EventId,
  type IssueId,
  type OrgId,
  type Project,
  type ProjectId,
  type ProjectKeyId,
  type PurgeFamily,
  type ReleaseId,
  type StoredEvent,
  type Timestamp,
  UnsupportedQueryError,
  VersionConflictError,
} from "@moriyoshi/errtraq-core";
import { describe, expect, it } from "vitest";

type Factory<T> = () => T | Promise<T>;

const org = "org" as OrgId;
const otherOrg = "org-b" as OrgId;
const t = (n: number): Timestamp =>
  `2024-01-01T00:00:${String(n).padStart(2, "0")}.000Z` as Timestamp;
const day = "2024-01-01" as Day;
const FAR_FUTURE = "2999-01-01T00:00:00.000Z" as Timestamp;
/** Project IDs of the cases below: the target of a purge, and the neighbour that must not change. */
const target = "31" as ProjectId;
const neighbour = "32" as ProjectId;

const liveProject = (
  id: string,
  slug: string,
  orgId: OrgId = org,
  extra: Partial<Project> = {},
): Project => ({
  id: id as ProjectId,
  orgId,
  slug,
  name: slug,
  retentionDays: 30,
  ...extra,
});

/** The mark the deletion request writes: renamed slug, bumped rules version, `deletion` set. */
const marked = (
  project: Project,
  state: "pending" | "deleted" = "pending",
): Project => ({
  ...project,
  slug: `${project.slug}-deleted-${project.id}`,
  alertRulesVersion: (project.alertRulesVersion ?? 0) + 1,
  deletion: {
    state,
    requestedAt: t(5),
    by: { issuer: "https://issuer.example", subject: "admin" },
    originalSlug: project.slug,
    ...(state === "deleted" ? { completedAt: t(9) } : {}),
  },
});

async function collect<T>(
  fetch: (
    cursor?: Cursor,
  ) => Promise<{ items: T[]; nextCursor: Cursor | null }>,
): Promise<T[]> {
  const rows: T[] = [];
  const seen = new Set<Cursor>();
  let cursor: Cursor | undefined;
  do {
    const page = await fetch(cursor);
    rows.push(...page.items);
    if (page.nextCursor && seen.has(page.nextCursor))
      throw new Error("Cursor repeated");
    if (page.nextCursor) seen.add(page.nextCursor);
    cursor = page.nextCursor ?? undefined;
  } while (cursor);
  return rows;
}

async function putOrgs(store: ActiveStore): Promise<void> {
  await store.projects.putOrg({ id: org, slug: "org", name: "org" });
  await store.projects.putOrg({ id: otherOrg, slug: "org-b", name: "org-b" });
}

/**
 * Project lifecycle: a project carrying `Project.deletion` is hidden from `get`,
 * `getProjectBySlug`, `list` and `listByOrg` and visible through `getAny` and
 * `listPendingDeletion` (`withProjectLifecycle`, applied by every store factory).
 */
export function projectLifecycleContract(factory: Factory<ActiveStore>): void {
  describe("project lifecycle", () => {
    it("hides a marked project from every ordinary lookup and shows it through getAny", async () => {
      const store = await factory();
      await putOrgs(store);
      const live = liveProject("21", "web");
      const doomed = liveProject("22", "api", org, {
        alertRules: [],
        alertRulesVersion: 2,
      });
      const tomb = liveProject("23", "old");
      const foreign = liveProject("24", "web", otherOrg);
      for (const project of [live, doomed, tomb, foreign])
        await store.projects.put(project);
      const pending = marked(doomed);
      const deleted = marked(tomb, "deleted");
      await store.projects.put(pending, { expectedVersion: 2 });
      await store.projects.put(deleted, { expectedVersion: 0 });

      for (const hidden of [pending, deleted]) {
        expect(await store.projects.get(hidden.id)).toBeNull();
        expect(
          await store.projects.getProjectBySlug(hidden.orgId, hidden.slug),
        ).toBeNull();
        expect(await store.projects.getAny(hidden.id)).toEqual(hidden);
      }
      // The old slug no longer names the project: the mark renamed it.
      expect(await store.projects.getProjectBySlug(org, "api")).toBeNull();
      expect(await store.projects.get(live.id)).toEqual(live);
      expect(await store.projects.getAny(live.id)).toEqual(live);
      expect(await store.projects.getAny("999" as ProjectId)).toBeNull();

      const listed = await collect((cursor) => store.projects.list(cursor, 1));
      expect(listed.map((p) => p.id).sort()).toEqual(["21", "24"]);
      const byOrg = await collect((cursor) =>
        store.projects.listByOrg(org, cursor, 1),
      );
      expect(byOrg.map((p) => p.id)).toEqual(["21"]);
      // An unpaged call is filtered too.
      expect(
        (await store.projects.list()).items.every((p) => !p.deletion),
      ).toBe(true);
      expect(
        (await store.projects.listByOrg(org)).items.every((p) => !p.deletion),
      ).toBe(true);

      // Pending only, ascending by id; pages may be short but must end.
      const pendingList = await collect((cursor) =>
        store.projects.listPendingDeletion(cursor, 1),
      );
      expect(pendingList).toEqual([pending]);
      expect(
        (await store.projects.listPendingDeletion()).items.every(
          (p) => p.deletion?.state === "pending",
        ),
      ).toBe(true);
    });

    it("frees the slug at the mark and rejects a stale rules write through the version bump", async () => {
      const store = await factory();
      await putOrgs(store);
      const original = liveProject("21", "web");
      await store.projects.put(original);
      const pending = marked(original);
      await expect(
        store.projects.put(pending, { expectedVersion: 5 }),
      ).rejects.toBeInstanceOf(VersionConflictError);
      await store.projects.put(pending, { expectedVersion: 0 });
      // A rules write based on the pre-mark record loses.
      await expect(
        store.projects.put(
          { ...original, alertRules: [] },
          { expectedVersion: 0 },
        ),
      ).rejects.toBeInstanceOf(VersionConflictError);
      expect((await store.projects.getAny(original.id))?.deletion?.state).toBe(
        "pending",
      );
      // The natural key is free again.
      const successor = liveProject("25", "web");
      await store.projects.put(successor);
      expect((await store.projects.getProjectBySlug(org, "web"))?.id).toBe(
        "25",
      );
      // The purge job's own writes are not filtered: progress, then the tombstone.
      const progressed: Project = {
        ...pending,
        alertRulesVersion: 2,
        deletion: {
          ...(pending.deletion as NonNullable<Project["deletion"]>),
          purge: { passes: 1, cleanPassAt: t(6) },
        },
      };
      await store.projects.put(progressed, { expectedVersion: 1 });
      expect(await store.projects.getAny(original.id)).toEqual(progressed);
      await store.projects.put(
        {
          ...progressed,
          alertRulesVersion: 3,
          deletion: {
            ...(progressed.deletion as NonNullable<Project["deletion"]>),
            state: "deleted",
            completedAt: t(9),
          },
        },
        { expectedVersion: 2 },
      );
      expect((await store.projects.getAny(original.id))?.deletion?.state).toBe(
        "deleted",
      );
      expect(
        (await collect((c) => store.projects.listPendingDeletion(c, 5))).length,
      ).toBe(0);
    });

    it("keeps the keys of a marked project readable and revocable", async () => {
      const store = await factory();
      await putOrgs(store);
      const project = liveProject("21", "web");
      await store.projects.put(project);
      const key = {
        id: "key-1" as ProjectKeyId,
        projectId: project.id,
        publicKey: "public-21",
      };
      await store.projects.putKey(key);
      await store.projects.put(marked(project), { expectedVersion: 0 });
      expect(await store.projects.getKey("public-21")).toEqual(key);
      const revoked = { ...key, revokedAt: t(6) };
      await store.projects.putKey(revoked);
      expect(await store.projects.getKey("public-21")).toEqual(revoked);
      expect(await store.projects.listKeys(project.id)).toEqual([revoked]);
    });
  });
}

// ---------------------------------------------------------------------------------------------
// Project purge
// ---------------------------------------------------------------------------------------------

const ISSUES = ["a", "b", "c"];
const FAMILY_ORDER: PurgeFamily[] = [
  "issues",
  "bundles",
  "releases",
  "keys",
  "meta",
];

const eventOf = (
  projectId: ProjectId,
  issue: string,
  n: number,
): StoredEvent => ({
  projectId,
  eventId: `${projectId}-${issue}-${n}` as EventId,
  issueId: issue as IssueId,
  timestamp: t(n),
  receivedAt: t(n),
  level: "error",
  tags: {},
  payload: { message: `${issue} ${n}`, server_name: "host" },
});

/** Everything of one project that `purge` touches, in a comparable shape. */
async function snapshot(store: ActiveStore, projectId: ProjectId) {
  const issues = await collect((cursor) =>
    store.issues.list({ projectId, sort: "lastSeen", cursor, limit: 2 }),
  );
  const byId = await Promise.all(
    ISSUES.map(async (id) => ({
      id,
      rows: (await store.issues.getById(id as IssueId)).filter(
        (issue) => issue.projectId === projectId,
      ),
    })),
  );
  const events = await collect((cursor) =>
    store.events.scanOlderThan(projectId, FAR_FUTURE, { cursor, limit: 5 }),
  );
  const releases = await collect((cursor) =>
    store.releases.list(projectId, cursor, 2),
  );
  const bundles = [];
  for (const release of releases)
    bundles.push(
      ...(await collect((cursor) =>
        store.releases.listBundles(projectId, release.id, cursor, 2),
      )),
    );
  const stats = store.capabilities.tagFacets
    ? {
        series: await store.stats.series(projectId, ISSUES as IssueId[], {
          from: "2024-01-01T00:00:00.000Z" as Timestamp,
          to: "2024-01-01T01:00:00.000Z" as Timestamp,
        }),
        facets: await Promise.all(
          ISSUES.map((id) =>
            store.stats.tagFacets(projectId, id as IssueId, { limit: 10 }),
          ),
        ),
      }
    : null;
  return {
    keys: await store.projects.listKeys(projectId),
    publicKeys: await Promise.all(
      [`pk-${projectId}-1`, `pk-${projectId}-2`].map((k) =>
        store.projects.getKey(k),
      ),
    ),
    issues,
    byId,
    events,
    releases,
    releaseByVersion: await store.releases.getReleaseByVersion(
      projectId,
      "1.0",
    ),
    bundles,
    pendingBundles: await collect((cursor) =>
      store.releases.listPendingBundles(projectId, FAR_FUTURE, cursor, 2),
    ),
    byDebugId: await Promise.all(
      [`debug-${projectId}-1`, `debug-${projectId}-2`].map((d) =>
        store.releases.findBundleByDebugId(projectId, d),
      ),
    ),
    erasures: await collect((cursor) =>
      store.meta.listErasureRequests({ projectId, cursor, limit: 2 }),
    ),
    archiveState: await store.meta.getArchiveState(projectId),
    manifest: await store.meta.getSubjectManifest(projectId, day),
    stats,
  };
}

async function seedProject(
  store: ActiveStore,
  projectId: ProjectId,
): Promise<void> {
  await store.projects.put(liveProject(projectId, `p${projectId}`));
  for (const n of [1, 2])
    await store.projects.putKey({
      id: `key-${projectId}-${n}` as ProjectKeyId,
      projectId,
      publicKey: `pk-${projectId}-${n}`,
      ...(n === 2 ? { revokedAt: t(3) } : {}),
    });
  let seq = 0;
  for (const issue of ISSUES)
    for (let repeat = 0; repeat < 2; repeat++) {
      const event = eventOf(projectId, issue, ++seq);
      await store.recordEvent(
        {
          projectId,
          issueId: issue as IssueId,
          eventId: event.eventId,
          fingerprint: issue,
          receivedAt: event.receivedAt,
          timestamp: event.timestamp,
          title: issue,
          culprit: "culprit",
          level: "error",
          type: "error",
          metadata: {},
        },
        event,
      );
    }
  const releaseIds = [`rel-${projectId}-1`, `rel-${projectId}-2`];
  for (const [i, id] of releaseIds.entries())
    await store.releases.put({
      id: id as ReleaseId,
      projectId,
      version: `${i + 1}.0`,
      createdAt: t(1),
    });
  for (const n of [1, 2]) {
    const debug = `debug-${projectId}-${n}`;
    const bundle = {
      id: `bundle-${projectId}-${n}` as ArtifactBundleId,
      projectId,
      releaseId: releaseIds[0] as ReleaseId,
      blobKey: `bundle-key-${projectId}-${n}`,
      state: "pending" as const,
      pendingExpiresAt: t(20),
      manifest: {
        blobKey: `manifest-${projectId}-${n}`,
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
    // One bundle stays pending (with its marker), the other becomes active.
    if (n === 1)
      await store.releases.verifyAndActivateBundle(projectId, bundle.id, [
        debug,
      ]);
  }
  const base: ArchiveState = {
    projectId,
    version: 0,
    archivedThrough: t(0),
    seq: 0,
  };
  await store.meta.compareAndSetArchiveState(projectId, null, base);
  await store.meta.compareAndSetArchiveState(projectId, 0, {
    ...base,
    version: 1,
    lease: { owner: "holder", until: t(59) },
  });
  await store.meta.compareAndSetSubjectManifest(
    projectId,
    day,
    null,
    { projectId, day, version: 0, blobKey: `subject-${projectId}` },
    { projectId, owner: "holder", version: 1, until: t(59) },
  );
  for (const [i, state] of (["received", "done"] as const).entries()) {
    const id = `erasure-${projectId}-${i}` as ErasureId;
    await store.meta.compareAndSetErasureRequest(projectId, id, null, {
      id,
      projectId,
      version: 0,
      requestedAt: t(1),
      stateChangedAt: t(1),
      ...(state === "done"
        ? { state, selectorHash: "hash", completedAt: t(2) }
        : { state, selector: { kind: "userId", value: id } }),
    });
  }
}

/** Rows of one family that still exist for the project, by the reads that serve them. */
async function remaining(
  store: ActiveStore,
  projectId: ProjectId,
  family: PurgeFamily,
): Promise<number> {
  const snap = await snapshot(store, projectId);
  switch (family) {
    case "issues":
      return (
        snap.issues.length +
        snap.byId.reduce((n, r) => n + r.rows.length, 0) +
        (snap.stats
          ? snap.stats.series.reduce((n, s) => n + s.buckets.length, 0) +
            snap.stats.facets.reduce((n, f) => n + f.length, 0)
          : 0)
      );
    case "bundles":
      return (
        snap.bundles.length +
        snap.pendingBundles.length +
        snap.byDebugId.filter(Boolean).length
      );
    case "releases":
      return snap.releases.length + (snap.releaseByVersion ? 1 : 0);
    case "keys":
      return snap.keys.length + snap.publicKeys.filter(Boolean).length;
    case "meta":
      return (
        snap.erasures.length +
        (snap.archiveState ? 1 : 0) +
        (snap.manifest ? 1 : 0)
      );
  }
}

/**
 * `ProjectPurgeRepo.deleteFamily`: each family is deleted for the target project only, bounded by
 * `limit`, idempotent and resumable until empty. A store declaring `projectPurge: false` must
 * reject with UnsupportedQueryError instead.
 */
export function projectPurgeContract(factory: Factory<ActiveStore>): void {
  describe("project purge", () => {
    it("rejects with UnsupportedQueryError when the store declares projectPurge false", async () => {
      const store = await factory();
      if (store.capabilities.projectPurge) return;
      await expect(
        store.purge.deleteFamily(target, "issues", { limit: 10 }),
      ).rejects.toBeInstanceOf(UnsupportedQueryError);
    });

    it("rejects a limit that is not a positive integer", async () => {
      const store = await factory();
      if (!store.capabilities.projectPurge) return;
      for (const limit of [0, -1, 1.5, Number.NaN])
        await expect(
          store.purge.deleteFamily(target, "keys", { limit }),
        ).rejects.toBeInstanceOf(RangeError);
    });

    for (const family of FAMILY_ORDER)
      it(`purges the "${family}" family of one project only, bounded by limit, until empty`, async () => {
        const store = await factory();
        if (!store.capabilities.projectPurge) return;
        await putOrgs(store);
        await seedProject(store, target);
        await seedProject(store, neighbour);
        const neighbourBefore = await snapshot(store, neighbour);
        const before = await remaining(store, target, family);
        expect(before).toBeGreaterThan(0);

        // Bounded: limit 1 deletes at most one primary row, and reports the rest.
        const first = await store.purge.deleteFamily(target, family, {
          limit: 1,
        });
        expect(first.deleted).toBe(1);
        expect(first.hasMore).toBe(true);
        expect(await remaining(store, target, family)).toBeLessThan(before);

        // Resumable: page to the end; every call terminates and the total is the primary rows.
        let total = first.deleted;
        let guard = 0;
        for (;;) {
          const call = await store.purge.deleteFamily(target, family, {
            limit: 2,
          });
          total += call.deleted;
          expect(call.deleted).toBeLessThanOrEqual(2);
          if (call.deleted === 0) expect(call.hasMore).toBe(false);
          if (!call.hasMore) break;
          if (++guard > 50) throw new Error("purge did not terminate");
        }
        expect(await remaining(store, target, family)).toBe(0);
        expect(total).toBe(
          { issues: 3, bundles: 2, releases: 2, keys: 2, meta: 4 }[family],
        );

        // Idempotent, also for a project that was never seeded.
        expect(
          await store.purge.deleteFamily(target, family, { limit: 100 }),
        ).toEqual({ deleted: 0, hasMore: false });
        expect(
          await store.purge.deleteFamily("404" as ProjectId, family, {
            limit: 100,
          }),
        ).toEqual({ deleted: 0, hasMore: false });

        // Isolation: the neighbour is untouched, and the target's other families are intact.
        expect(await snapshot(store, neighbour)).toEqual(neighbourBefore);
        for (const other of FAMILY_ORDER.filter((f) => f !== family))
          expect(await remaining(store, target, other)).toBeGreaterThan(0);
      });

    it("leaves events and the project record to their own repositories and removes a whole project family by family", async () => {
      const store = await factory();
      if (!store.capabilities.projectPurge) return;
      await putOrgs(store);
      await seedProject(store, target);
      await seedProject(store, neighbour);
      const neighbourBefore = await snapshot(store, neighbour);
      for (const family of FAMILY_ORDER) {
        const result = await store.purge.deleteFamily(target, family, {
          limit: 1000,
        });
        expect(result.hasMore).toBe(false);
      }
      const after = await snapshot(store, target);
      expect(after.keys).toEqual([]);
      expect(after.issues).toEqual([]);
      expect(after.releases).toEqual([]);
      expect(after.bundles).toEqual([]);
      expect(after.erasures).toEqual([]);
      expect(after.archiveState).toBeNull();
      expect(after.manifest).toBeNull();
      // Events and the project record are not families.
      expect(after.events).toHaveLength(6);
      expect((await store.projects.getAny(target))?.id).toBe(target);
      await store.events.deleteBatch(
        target,
        after.events.map((e) => e.eventId),
      );
      expect((await snapshot(store, target)).events).toEqual([]);
      expect(await snapshot(store, neighbour)).toEqual(neighbourBefore);
    });
  });
}
