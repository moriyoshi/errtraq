import {
  type ActiveStore,
  ALERT_LIMITS,
  type AlertRule,
  type ArchiveErasureSelector,
  type ArchiveState,
  type ArchiveStore,
  BlobInvalidKeyError,
  type BlobStore,
  bundleDebugIdsDigest,
  type Clock,
  ConflictError,
  type Cursor,
  cleanupPendingBundle,
  type Day,
  type Delivery,
  type ErasureId,
  type ErasureRequest,
  type EventId,
  type EventPage,
  type EventPosition,
  InvalidCounterError,
  InvalidCursorError,
  InvalidIdentifierError,
  InvalidQueueMessageError,
  type IssueId,
  type KV,
  type Message,
  NotFoundError,
  normalizeSubjectValue,
  type Occurrence,
  type OrgId,
  type Project,
  type ProjectId,
  type ProjectKey,
  type ProjectKeyId,
  type ProjectLeaseToken,
  type Queue,
  RecordGroupTooLarge,
  type ReducedSubjectKey,
  type Release,
  type ReleaseId,
  type StoredEvent,
  type SubjectEntry,
  type SubjectIndex,
  SubjectLeaseLostError,
  type SubjectManifestRef,
  type SubjectSelector,
  type Timestamp,
  UnsupportedQueryError,
  VersionConflictError,
  validateAlertRules,
} from "@moriyoshi/errtraq-core";
import { describe, expect, it, vi } from "vitest";
import {
  projectLifecycleContract,
  projectPurgeContract,
} from "./contracts-project-lifecycle.js";
import { issueStatsContract } from "./contracts-stats.js";
import { MemoryBlobStore } from "./memory-other.js";
import { bytes, stream } from "./shared.js";

export type Factory<T> = () => T | Promise<T>;
export interface ContractOptions {
  clock?: Clock;
  advance?: (milliseconds: number) => void | Promise<void>;
  skip?: { ttl?: boolean; delay?: boolean; push?: boolean; pull?: boolean };
  /**
   * Concurrent increments of one KV key (default 50). Lowered only for an emulator whose
   * locking serialises them far below the real service (the Firestore emulator).
   */
  parallelIncrements?: number;
}
const project = "1" as ProjectId;
const otherProject = "2" as ProjectId;
const issueId = "issue" as IssueId;
const t = (n: number): Timestamp =>
  `2024-01-01T00:00:${String(n).padStart(2, "0")}.000Z` as Timestamp;
const day = "2024-01-01" as Day;
const event = (
  id: string,
  time: number,
  overrides: Partial<StoredEvent> = {},
): StoredEvent => ({
  projectId: project,
  eventId: id as EventId,
  issueId,
  timestamp: t(time),
  receivedAt: t(time),
  level: "error",
  tags: {},
  payload: { id },
  ...overrides,
});
const occurrence = (
  id: string,
  time: number,
  fingerprint = "fp",
): Occurrence => ({
  projectId: project,
  issueId: fingerprint as IssueId,
  eventId: id as EventId,
  fingerprint,
  receivedAt: t(time),
  timestamp: t(time),
  title: "title",
  culprit: "culprit",
  level: "error",
  type: "error",
  metadata: {},
});
const erasure = (
  id: string,
): ErasureRequest & { state: "received"; selector: SubjectSelector } => ({
  id: id as ErasureId,
  projectId: project,
  version: 0,
  requestedAt: t(1),
  stateChangedAt: t(1),
  state: "received",
  selector: { kind: "userId", value: id },
});

async function record(store: ActiveStore, o: Occurrence, row?: StoredEvent) {
  return store.recordEvent(
    o,
    row ??
      event(o.eventId, Number(o.receivedAt.slice(17, 19)), {
        projectId: o.projectId,
        issueId: o.issueId,
        receivedAt: o.receivedAt,
        timestamp: o.timestamp,
      }),
  );
}
async function seed(store: ActiveStore, e: StoredEvent) {
  const o = {
    ...occurrence(e.eventId, Number(e.receivedAt.slice(17, 19)), e.issueId),
    projectId: e.projectId,
    issueId: e.issueId,
    receivedAt: e.receivedAt,
    timestamp: e.timestamp,
  };
  return record(store, o, e);
}
async function collect<T>(
  fetch: (
    cursor?: Cursor,
  ) => Promise<{ items: T[]; nextCursor: Cursor | null }>,
): Promise<T[]> {
  const rows: T[] = [];
  let cursor: Cursor | undefined;
  const visited = new Set<Cursor>();
  do {
    const p = await fetch(cursor);
    rows.push(...p.items);
    if (p.nextCursor && visited.has(p.nextCursor))
      throw new Error("Cursor repeated");
    if (p.nextCursor) visited.add(p.nextCursor);
    cursor = p.nextCursor ?? undefined;
  } while (cursor);
  return rows;
}

async function collectEvents(
  fetch: (after?: EventPosition) => Promise<EventPage>,
): Promise<StoredEvent[]> {
  const result: StoredEvent[] = [];
  let after: EventPosition | undefined;
  for (;;) {
    const p = await fetch(after);
    result.push(...p.items);
    if (!p.hasMore) return result;
    const last = p.items.at(-1);
    if (
      !last ||
      (after?.eventId === last.eventId && after.receivedAt === last.receivedAt)
    )
      throw new Error("Invalid keyset page");
    after = { receivedAt: last.receivedAt, eventId: last.eventId };
  }
}

export function activeStoreContract(
  factory: Factory<ActiveStore>,
  options: ContractOptions = {},
): void {
  describe("ActiveStore contract", () => {
    issueStatsContract(factory);
    projectLifecycleContract(factory);
    projectPurgeContract(factory);
    // The durable KV facet (`store.kv`) honours the whole KV contract. The TTL cases need a
    // controllable clock, so they run only when the caller supplies one.
    kvContract(async () => (await factory()).kv, {
      ...options,
      skip: { ...options.skip, ttl: options.skip?.ttl || !options.advance },
    });
    it("declares grouped-recording support and supplies the operation", async () => {
      const store = await factory();
      expect(typeof store.capabilities.recordEvents).toBe("boolean");
      expect(typeof store.recordEvents).toBe("function");
      if (!store.capabilities.recordEvents)
        await expect(store.recordEvents([])).rejects.toThrow();
    });
    it("records homogeneous groups atomically with per-input duplicate results", async () => {
      const store = await factory();
      if (!store.capabilities.recordEvents) return;
      const input = (id: string, second: number) => {
        const o = occurrence(id, second);
        return {
          occurrence: o,
          event: event(id, second, { issueId: o.issueId }),
        };
      };
      const first = input("batch-a", 1),
        second = input("batch-b", 2);
      const results = await store.recordEvents([first, first, second]);
      expect(results.map((r) => r.inserted)).toEqual([true, false, true]);
      expect(results.filter((r) => r.isNew)).toHaveLength(1);
      expect(results.map((r) => r.issue.count)).toEqual([2, 2, 2]);
      expect(
        (await store.issues.get(project, first.occurrence.issueId))?.count,
      ).toBe(2);
      expect(
        (await store.recordEvents([first, second])).every((r) => !r.inserted),
      ).toBe(true);
      const bad = input("batch-c", 3);
      await expect(
        store.recordEvents([
          bad,
          {
            ...second,
            occurrence: { ...second.occurrence, fingerprint: "other" },
          },
        ]),
      ).rejects.toThrow();
      expect(await store.events.get(project, bad.event.eventId)).toBeNull();
      await expect(store.recordEvents([])).rejects.toThrow();
      await expect(
        store.recordEvents(Array.from({ length: 11 }, () => bad)),
      ).rejects.toThrow();
    });
    it("accepts a large group atomically or rejects it without partial writes", async () => {
      const store = await factory();
      if (!store.capabilities.recordEvents) return;
      const group = Array.from({ length: 10 }, (_, i) => {
        const o = occurrence(`large-group-${i}`, i);
        return {
          occurrence: o,
          event: event(o.eventId, i, {
            issueId: o.issueId,
            payload: { data: "x".repeat(350000) },
          }),
        };
      });
      try {
        const result = await store.recordEvents(group);
        expect(result.every((row) => row.inserted)).toBe(true);
      } catch (error) {
        expect(error).toBeInstanceOf(RecordGroupTooLarge);
        for (const item of group)
          expect(
            await store.events.get(project, item.event.eventId),
          ).toBeNull();
        expect(
          await store.issues.get(
            project,
            occurrence("large-group-0", 0).issueId,
          ),
        ).toBeNull();
      }
    });
    it("applies grouped regression and latest-event rules in input order", async () => {
      const store = await factory();
      if (!store.capabilities.recordEvents) return;
      const seedOccurrence = occurrence("seed-group", 1);
      await record(store, seedOccurrence);
      await store.issues.update(project, seedOccurrence.issueId, {
        status: "resolved",
        resolvedAt: t(2),
      });
      const input = (id: string, second: number) => {
        const o = occurrence(id, second);
        return {
          occurrence: o,
          event: event(id, second, { issueId: o.issueId }),
        };
      };
      const results = await store.recordEvents([
        input("older", 2),
        input("z-latest", 3),
        input("a-tie", 3),
      ]);
      expect(results.map((r) => r.isRegression)).toEqual([false, true, false]);
      expect(results.every((r) => r.issue.count === 4)).toBe(true);
      expect(results[2]?.issue.lastEventId).toBe("z-latest");
      expect(results[2]?.issue.status).toBe("unresolved");
    });
    it("atomically records concurrent event groups for one issue", async () => {
      const store = await factory();
      if (!store.capabilities.recordEvents) return;
      const make = (index: number) => {
        const o = occurrence(
          `group-${String(index).padStart(2, "0")}`,
          index % 10,
        );
        return {
          occurrence: o,
          event: event(o.eventId, index % 10, { issueId: o.issueId }),
        };
      };
      const groups = Array.from({ length: 4 }, (_, group) =>
        Array.from({ length: 10 }, (_, i) => make(group * 10 + i)),
      );
      const results = (
        await Promise.all(groups.map((group) => store.recordEvents(group)))
      ).flat();
      expect(results.filter((result) => result?.inserted)).toHaveLength(40);
      expect(results.filter((result) => result?.isNew)).toHaveLength(1);
      const saved = await store.issues.get(
        project,
        groups[0]?.[0]?.occurrence.issueId as IssueId,
      );
      expect(saved?.count).toBe(40);
      expect(saved?.lastEventId).toBe("group-39");
    });
    it("puts events idempotently by project and event id", async () => {
      const s = await factory();
      const a = event("one", 1);
      expect((await seed(s, a)).inserted).toBe(true);
      expect(
        (await seed(s, { ...a, payload: { changed: true } })).inserted,
      ).toBe(false);
      expect((await seed(s, { ...a, projectId: otherProject })).inserted).toBe(
        true,
      );
      expect(await s.events.get(project, a.eventId)).toEqual(a);
      expect(await s.events.get(otherProject, a.eventId)).not.toBeNull();
    });
    it("atomically creates or bumps, reopens regressions, and tracks the latest event", async () => {
      const s = await factory();
      const results = await Promise.all(
        Array.from({ length: 40 }, (_, i) =>
          record(s, occurrence(`e${String(i).padStart(2, "0")}`, i % 10)),
        ),
      );
      expect(results.filter((r) => r.isNew)).toHaveLength(1);
      expect(new Set(results.map((r) => r.issue.id)).size).toBe(1);
      const id = results[0]?.issue.id as IssueId;
      const latest = await s.issues.get(project, id);
      expect(latest?.count).toBe(40);
      expect(latest?.lastEventReceivedAt).toBe(t(9));
      expect(latest?.lastEventId).toBe("e39");
      await s.issues.update(project, id, {
        status: "resolved",
        resolvedAt: t(10),
      });
      const delayed = await record(s, {
        ...occurrence("old", 9),
        timestamp: t(20),
      });
      expect(delayed.isRegression).toBe(false);
      expect(delayed.issue.status).toBe("resolved");
      const regression = await record(s, {
        ...occurrence("new", 11),
        timestamp: t(1),
      });
      expect(regression.isNew).toBe(false);
      expect(regression.isRegression).toBe(true);
      expect(regression.issue.status).toBe("unresolved");
      expect(regression.issue.count).toBe(42);
      expect(await s.issues.get(otherProject, id)).toBeNull();
      await expect(
        s.issues.update(otherProject, id, { status: "resolved" }),
      ).rejects.toBeInstanceOf(NotFoundError);
      expect(regression.issue.lastEventId).toBe("new");
    });
    it("keeps the creating occurrence's platform and logger, a null among them, and adds none when absent", async () => {
      const s = await factory();
      const first = await record(s, {
        ...occurrence("pl-1", 1, "fp-platform"),
        platform: "python",
        logger: null,
      });
      expect(first.issue).toMatchObject({ platform: "python", logger: null });
      await record(s, {
        ...occurrence("pl-2", 2, "fp-platform"),
        platform: "node",
        logger: "app",
      });
      const kept = await s.issues.get(project, first.issue.id);
      expect(kept).toMatchObject({ platform: "python", logger: null });
      expect(kept?.lastEventId).toBe("pl-2");
      // An occurrence from a producer that predates the fields: the issue has neither.
      const legacy = await record(s, occurrence("pl-3", 3, "fp-legacy"));
      const stored = await s.issues.get(project, legacy.issue.id);
      expect(stored && "platform" in stored).toBe(false);
      expect(stored && "logger" in stored).toBe(false);
      if (!s.capabilities.recordEvents) return;
      const o = {
        ...occurrence("pl-4", 4, "fp-grouped"),
        platform: "javascript",
        logger: "console",
      };
      await s.recordEvents([
        { occurrence: o, event: event("pl-4", 4, { issueId: o.issueId }) },
      ]);
      expect(await s.issues.get(project, o.issueId)).toMatchObject({
        platform: "javascript",
        logger: "console",
      });
    });
    it("honors expiry for TTL stores", async () => {
      const store = await factory();
      if (
        store.events.capabilities.deleteStrategy !== "ttl" ||
        options.skip?.ttl
      )
        return;
      if (!options.clock || !options.advance)
        throw new Error("TTL store contract needs a controllable clock");
      const o = occurrence("ttl", 1);
      const expiresAt = new Date(
        Date.parse(options.clock.now()) + 1000,
      ).toISOString() as Timestamp;
      await record(
        store,
        o,
        event("ttl", 1, { issueId: o.issueId, expiresAt }),
      );
      expect(await store.events.get(project, o.eventId)).not.toBeNull();
      await options.advance(1000);
      await vi.waitFor(async () =>
        expect(await store.events.get(project, o.eventId)).toBeNull(),
      );
    });
    it("preserves an occurrence concurrent with an issue update", async () => {
      const store = await factory();
      const first = occurrence("first", 1);
      await record(store, first);
      await Promise.all([
        store.issues.update(project, first.issueId, {
          status: "resolved",
          resolvedAt: t(10),
        }),
        record(store, occurrence("second", 2)),
      ]);
      const issue = await store.issues.get(project, first.issueId);
      expect(issue).toMatchObject({
        count: 2,
        status: "resolved",
        lastSeen: t(2),
        lastEventId: "second",
        lastEventReceivedAt: t(2),
      });
    });
    it("atomically ignores concurrent duplicate deliveries", async () => {
      const s = await factory();
      const o = occurrence("duplicate", 1);
      const attempts = await Promise.all(
        Array.from({ length: 25 }, () => record(s, o)),
      );
      expect(attempts.filter((r) => r.inserted)).toHaveLength(1);
      expect((await s.issues.get(project, o.issueId))?.count).toBe(1);
      await s.issues.update(project, o.issueId, {
        status: "resolved",
        resolvedAt: t(2),
      });
      const retry = { ...o, receivedAt: t(3), timestamp: t(3) };
      const duplicate = await record(s, retry);
      expect(duplicate.inserted).toBe(false);
      expect(duplicate.isRegression).toBe(false);
      expect(duplicate.issue.status).toBe("resolved");
      expect(duplicate.issue.lastSeen).toBe(t(1));
    });
    it("treats an event ID already stored under another issue as a duplicate", async () => {
      // Grouping can differ between attempts of one delivery (a source map uploaded in
      // between), so the same event ID may arrive under a different issue: it must neither
      // count twice nor create the second issue.
      const s = await factory();
      const first = occurrence("moved", 1, "fp-one");
      expect((await record(s, first)).inserted).toBe(true);
      const second = occurrence("moved", 1, "fp-two");
      const again = await record(s, second);
      expect(again.inserted).toBe(false);
      expect(again.isNew).toBe(false);
      expect(again.issue.id).toBe(first.issueId);
      expect(await s.issues.get(project, second.issueId)).toBeNull();
      expect((await s.issues.get(project, first.issueId))?.count).toBe(1);
      expect((await s.events.get(project, first.eventId))?.issueId).toBe(
        first.issueId,
      );
      if (s.capabilities.recordEvents) {
        const input = {
          occurrence: second,
          event: event("moved", 1, { issueId: second.issueId }),
        };
        const [result] = await s.recordEvents([input]);
        expect(result?.inserted).toBe(false);
        expect(await s.issues.get(project, second.issueId)).toBeNull();
        expect((await s.issues.get(project, first.issueId))?.count).toBe(1);
      }
    });
    it("lists issues sorted and paged without gaps and filters status/time", async () => {
      const s = await factory();
      for (let i = 0; i < 5; i++)
        for (let n = 0; n <= i; n++)
          await record(s, occurrence(`${i}-${n}`, i + 1, `fp${i}`));
      const all = await s.issues.list({
        projectId: project,
        sort: "lastSeen",
        limit: 20,
      });
      const resolved = all.items[2];
      if (!resolved) throw new Error("Missing fixture");
      await s.issues.update(project, resolved.id, {
        status: "resolved",
        resolvedAt: t(8),
      });
      for (const sort of ["firstSeen", "lastSeen", "count"] as const) {
        const rows = await collect((cursor) =>
          s.issues.list({ projectId: project, sort, cursor, limit: 2 }),
        );
        expect(rows).toHaveLength(5);
        expect(new Set(rows.map((i) => i.id)).size).toBe(5);
        expect(rows.map((i) => i[sort])).toEqual(
          [...rows.map((i) => i[sort])].sort((a, b) =>
            a < b ? 1 : a > b ? -1 : 0,
          ),
        );
      }
      expect(
        (
          await s.issues.list({
            projectId: project,
            sort: "lastSeen",
            status: "resolved",
          })
        ).items.map((i) => i.id),
      ).toEqual([resolved.id]);
      const filtered = await collect((cursor) =>
        s.issues.list({
          projectId: project,
          sort: "lastSeen",
          from: t(2),
          to: t(5),
          limit: 2,
          cursor,
        }),
      );
      expect(filtered.map((i) => i.lastSeen)).toEqual([t(4), t(3), t(2)]);
    });
    it("rejects unsupported issue filters", async () => {
      const s = await factory();
      if (!s.capabilities.textSearch)
        await expect(
          s.issues.list({
            projectId: project,
            sort: "lastSeen",
            text: "needle",
          }),
        ).rejects.toBeInstanceOf(UnsupportedQueryError);
      if (!s.capabilities.lastSeenRangeOnOtherSort)
        await expect(
          s.issues.list({ projectId: project, sort: "count", from: t(1) }),
        ).rejects.toBeInstanceOf(UnsupportedQueryError);
    });
    it("searches issue titles and culprits by free text when textSearch is declared", async () => {
      const s = await factory();
      if (!s.capabilities.textSearch) return;
      const add = (
        fingerprint: string,
        time: number,
        title: string,
        culprit: string,
        projectId = project,
      ) =>
        record(s, {
          ...occurrence(`text-${fingerprint}`, time, fingerprint),
          projectId,
          title,
          culprit,
        });
      await add(
        "ta",
        1,
        "TypeError: Cannot read properties of undefined",
        "app/checkout.js in submitOrder",
      );
      await add(
        "tb",
        2,
        "ValueError: needle not found",
        "lib/search.py in lookup",
      );
      await add("tc", 3, "Timeout", "worker/needle.js in run");
      await add("td", 4, "ValueError: needle elsewhere", "x", otherProject);
      const ids = async (text: string, extra: Record<string, unknown> = {}) =>
        (
          await s.issues.list({
            projectId: project,
            sort: "lastSeen",
            text,
            ...extra,
          })
        ).items.map((i) => i.id);
      // A word of the title or of the culprit, in any case, within the project only.
      expect(await ids("needle")).toEqual(["tc", "tb"]);
      expect(await ids("NEEDLE")).toEqual(["tc", "tb"]);
      expect(await ids("checkout")).toEqual(["ta"]);
      // Every word must match, each in either field.
      expect(await ids("needle worker")).toEqual(["tc"]);
      expect(await ids("valueerror lookup")).toEqual(["tb"]);
      expect(await ids("needle nomatchword")).toEqual([]);
      // Only the characters of words count: the store's own operators are inert.
      expect(await ids('needle -worker "')).toEqual(["tc"]);
      expect(await ids("+needle* (valueerror)")).toEqual(["tb"]);
      // It combines with the other filters and the sort.
      await s.issues.update(project, "tc" as IssueId, { status: "resolved" });
      expect(await ids("needle", { status: "unresolved" })).toEqual(["tb"]);
      expect(await ids("needle", { status: "resolved" })).toEqual(["tc"]);
      expect(await ids("needle", { sort: "firstSeen" })).toEqual(["tc", "tb"]);
      // Text with no word is rejected, never ignored.
      for (const text of [" ", "+-*()", '"'])
        await expect(ids(text)).rejects.toBeInstanceOf(UnsupportedQueryError);
      // Pages carry the search: the cursor belongs to the text it was issued for.
      const first = await s.issues.list({
        projectId: project,
        sort: "lastSeen",
        text: "needle",
        limit: 1,
      });
      expect(first.items.map((i) => i.id)).toEqual(["tc"]);
      expect(first.nextCursor).not.toBeNull();
      const second = await s.issues.list({
        projectId: project,
        sort: "lastSeen",
        text: "needle",
        limit: 1,
        ...(first.nextCursor ? { cursor: first.nextCursor } : {}),
      });
      expect(second.items.map((i) => i.id)).toEqual(["tb"]);
      expect(second.nextCursor).toBeNull();
      await expect(
        s.issues.list({
          projectId: project,
          sort: "lastSeen",
          text: "checkout",
          limit: 1,
          ...(first.nextCursor ? { cursor: first.nextCursor } : {}),
        }),
      ).rejects.toBeInstanceOf(InvalidCursorError);
    });
    it("orders and pages issue events, scans exclusively before cutoff with a limit, and deletes only specified ids", async () => {
      const s = await factory();
      for (const e of [
        event("b", 2),
        event("a", 2),
        event("c", 3),
        event("d", 4),
        event("z", 1, { projectId: otherProject }),
      ])
        await seed(s, e);
      const rows = await collectEvents((after) =>
        s.events.listByIssue({
          projectId: project,
          issueId,
          limit: 2,
          after,
          order: "asc",
        }),
      );
      expect(rows.map((e) => e.eventId)).toEqual(["a", "b", "c", "d"]);
      expect(
        (
          await collectEvents((after) =>
            s.events.listByIssue({
              projectId: project,
              issueId,
              after,
              limit: 2,
            }),
          )
        ).map((e) => e.eventId),
      ).toEqual(["d", "c", "b", "a"]);
      const firstPage = await s.events.scanOlderThan(project, t(4), {
        limit: 2,
      });
      expect(firstPage.items.map((e) => e.eventId)).toEqual(["a", "b"]);
      expect(firstPage.nextCursor).not.toBeNull();
      const scanned = await collect((cursor) =>
        s.events.scanOlderThan(project, t(4), { cursor, limit: 2 }),
      );
      expect(scanned.map((e) => e.eventId)).toEqual(["a", "b", "c"]);
      const range = await collectEvents((after) =>
        s.events.listByIssue({
          projectId: project,
          issueId,
          from: t(2),
          to: t(3),
          after,
          order: "asc",
          limit: 1,
        }),
      );
      expect(range.map((e) => e.eventId)).toEqual(["a", "b"]);
      const isolated = await collectEvents((after) =>
        s.events.listByIssue({
          projectId: otherProject,
          issueId,
          after,
          limit: 1,
        }),
      );
      expect(isolated.map((e) => e.eventId)).toEqual(["z"]);
      await s.events.deleteBatch(project, [
        "b" as EventId,
        "absent" as EventId,
      ]);
      await s.events.deleteBatch(project, ["b" as EventId]);
      expect(await s.events.get(project, "b" as EventId)).toBeNull();
      expect(await s.events.get(project, "a" as EventId)).not.toBeNull();
      expect(await s.events.get(otherProject, "z" as EventId)).not.toBeNull();
    });
    it("lists a project's events across issues with the same keyset, cursor and range semantics", async () => {
      const s = await factory();
      const second = "issue-2" as IssueId;
      for (const e of [
        event("b", 2),
        event("a", 2, { issueId: second }),
        event("c", 3, { issueId: second }),
        event("d", 4),
        event("e", 5, { issueId: second }),
        event("z", 1, { projectId: otherProject }),
      ])
        await seed(s, e);
      const ids = (rows: StoredEvent[]) => rows.map((e) => e.eventId);
      // No issueId: every issue of the project, newest first, never another project's rows.
      expect(
        ids(
          await collectEvents((after) =>
            s.events.listByIssue({ projectId: project, after, limit: 2 }),
          ),
        ),
      ).toEqual(["e", "d", "c", "b", "a"]);
      expect(
        ids(
          await collectEvents((after) =>
            s.events.listByIssue({
              projectId: project,
              after,
              limit: 2,
              order: "asc",
            }),
          ),
        ),
      ).toEqual(["a", "b", "c", "d", "e"]);
      // The independent cursor walks the same sequence.
      expect(
        ids(
          await collect((cursor) =>
            s.events.listByIssue({
              projectId: project,
              ...(cursor ? { cursor } : {}),
              limit: 2,
            }),
          ),
        ),
      ).toEqual(["e", "d", "c", "b", "a"]);
      // Range [from, to) applies across issues.
      expect(
        ids(
          await collectEvents((after) =>
            s.events.listByIssue({
              projectId: project,
              from: t(2),
              to: t(4),
              after,
              limit: 2,
            }),
          ),
        ),
      ).toEqual(["c", "b", "a"]);
      expect(
        ids(
          (
            await s.events.listByIssue({
              projectId: project,
              issueId: second,
              limit: 10,
            })
          ).items,
        ),
      ).toEqual(["e", "c", "a"]);
    });
    it("repairs the latest-event pointer without touching counts or seen times", async () => {
      const s = await factory();
      for (const [id, time] of [
        ["e1", 1],
        ["e2", 2],
        ["e3", 3],
      ] as const)
        await seed(s, event(id, time));
      await seed(s, event("o1", 1, { projectId: otherProject }));
      const before = await s.issues.get(project, issueId);
      expect(before?.lastEventId).toBe("e3");
      // The pointer's event still exists: nothing moves.
      expect(await s.issues.repairAfterErasure(project, issueId)).toEqual(
        before,
      );
      await s.events.deleteBatch(project, ["e3" as EventId]);
      const repaired = await s.issues.repairAfterErasure(project, issueId);
      expect(repaired).toMatchObject({
        count: 3,
        firstSeen: t(1),
        lastSeen: t(3),
        lastEventId: "e2",
        lastEventReceivedAt: t(2),
        status: "unresolved",
      });
      expect(await s.issues.get(project, issueId)).toEqual(repaired);
      expect(await s.issues.repairAfterErasure(project, issueId)).toEqual(
        repaired,
      );
      // No event remains: the pointer stays, and the count still does not move.
      await s.events.deleteBatch(project, ["e1", "e2"] as EventId[]);
      expect(await s.issues.repairAfterErasure(project, issueId)).toEqual(
        repaired,
      );
      await expect(
        s.issues.repairAfterErasure(project, "absent" as IssueId),
      ).rejects.toBeInstanceOf(NotFoundError);
      expect((await s.issues.get(otherProject, issueId))?.count).toBe(1);
    });
    it("publishes the subject manifest by compare-and-set fenced with the archive lease", async () => {
      const s = await factory();
      const lease = (version: number, owner = "holder") => ({
        projectId: project,
        owner,
        version,
        until: t(59),
      });
      const manifest = (
        version: number,
        blobKey = "m",
      ): SubjectManifestRef => ({
        projectId: project,
        day,
        version,
        blobKey,
      });
      expect(await s.meta.getSubjectManifest(project, day)).toBeNull();
      // No archive state at all: nobody holds a lease.
      await expect(
        s.meta.compareAndSetSubjectManifest(
          project,
          day,
          null,
          manifest(0),
          lease(1),
        ),
      ).rejects.toBeInstanceOf(SubjectLeaseLostError);
      const base: ArchiveState = {
        projectId: project,
        version: 0,
        archivedThrough: t(0),
        seq: 0,
      };
      await s.meta.compareAndSetArchiveState(project, null, base);
      await s.meta.compareAndSetArchiveState(project, 0, {
        ...base,
        version: 1,
        lease: { owner: "holder", until: t(59) },
      });
      await expect(
        s.meta.compareAndSetSubjectManifest(
          project,
          day,
          null,
          manifest(0),
          lease(0),
        ),
      ).rejects.toBeInstanceOf(SubjectLeaseLostError);
      await expect(
        s.meta.compareAndSetSubjectManifest(
          project,
          day,
          null,
          manifest(0),
          lease(1, "stranger"),
        ),
      ).rejects.toBeInstanceOf(SubjectLeaseLostError);
      await s.meta.compareAndSetSubjectManifest(
        project,
        day,
        null,
        manifest(0),
        lease(1),
      );
      expect(await s.meta.getSubjectManifest(project, day)).toEqual(
        manifest(0),
      );
      await expect(
        s.meta.compareAndSetSubjectManifest(
          project,
          day,
          null,
          manifest(0, "other"),
          lease(1),
        ),
      ).rejects.toBeInstanceOf(VersionConflictError);
      await expect(
        s.meta.compareAndSetSubjectManifest(
          project,
          day,
          0,
          manifest(2),
          lease(1),
        ),
      ).rejects.toBeInstanceOf(VersionConflictError);
      // A takeover moves the fence: the old token can no longer publish.
      await s.meta.compareAndSetArchiveState(project, 1, {
        ...base,
        version: 2,
        lease: { owner: "next", until: t(59) },
      });
      await expect(
        s.meta.compareAndSetSubjectManifest(
          project,
          day,
          0,
          manifest(1),
          lease(1),
        ),
      ).rejects.toBeInstanceOf(SubjectLeaseLostError);
      await s.meta.compareAndSetSubjectManifest(
        project,
        day,
        0,
        manifest(1, "next"),
        lease(2, "next"),
      );
      expect((await s.meta.getSubjectManifest(project, day))?.blobKey).toBe(
        "next",
      );
      expect(await s.meta.getSubjectManifest(otherProject, day)).toBeNull();
    });
    it("uses compare-and-set for creation and competing writers, and lists erasures", async () => {
      const s = await factory();
      const state: ArchiveState = {
        projectId: project,
        version: 0,
        archivedThrough: t(0),
        seq: 0,
      };
      await s.meta.compareAndSetArchiveState(project, null, state);
      await expect(
        s.meta.compareAndSetArchiveState(project, null, state),
      ).rejects.toBeInstanceOf(VersionConflictError);
      const results = await Promise.allSettled(
        [1, 2, 3].map((seq) =>
          s.meta.compareAndSetArchiveState(project, 0, {
            ...state,
            version: 1,
            seq,
          }),
        ),
      );
      expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      expect(
        results
          .filter((r) => r.status === "rejected")
          .every(
            (r) =>
              r.status === "rejected" &&
              r.reason instanceof VersionConflictError,
          ),
      ).toBe(true);
      const request = erasure("erasure");
      await s.meta.compareAndSetErasureRequest(
        project,
        request.id,
        null,
        request,
      );
      const transitioned: ErasureRequest = {
        ...request,
        version: 1,
        state: "archive-masked",
        stateChangedAt: t(2),
        maskSnapshotId: "mask",
        rewriteSnapshotId: "rewrite",
        filesBlobKey: "file-list",
      };
      await s.meta.compareAndSetErasureRequest(
        project,
        request.id,
        0,
        transitioned,
      );
      expect(await s.meta.getErasureRequest(project, request.id)).toEqual(
        transitioned,
      );
      await expect(
        s.meta.compareAndSetErasureRequest(project, request.id, null, request),
      ).rejects.toBeInstanceOf(VersionConflictError);
      expect(
        (
          await collect((cursor) =>
            s.meta.listErasureRequests({
              state: "archive-masked",
              cursor,
              limit: 2,
            }),
          )
        ).map((r) => r.id),
      ).toContain(request.id);
      expect(
        (await s.meta.listErasureRequests({ state: "active-purged" })).items,
      ).toHaveLength(0);
    });
    it("pages erasures by state and serializes concurrent erasure transitions", async () => {
      const store = await factory();
      const items = Array.from({ length: 4 }, (_, i) =>
        erasure(`erasure-${i}`),
      );
      for (const item of items)
        await store.meta.compareAndSetErasureRequest(
          project,
          item.id,
          null,
          item,
        );
      const foreign = { ...erasure("foreign"), projectId: otherProject };
      await store.meta.compareAndSetErasureRequest(
        otherProject,
        foreign.id,
        null,
        foreign,
      );
      expect(
        (
          await collect((cursor) =>
            store.meta.listErasureRequests({
              state: "received",
              cursor,
              limit: 2,
            }),
          )
        ).length,
      ).toBe(5);
      expect(
        (await store.meta.listErasureRequests({ projectId: otherProject }))
          .items,
      ).toEqual([foreign]);
      expect(
        (
          await collect((cursor) =>
            store.meta.listErasureRequests({
              projectId: project,
              cursor,
              limit: 2,
            }),
          )
        ).length,
      ).toBe(4);
      const firstPage = await store.meta.listErasureRequests({
        state: "received",
        projectId: project,
        limit: 2,
      });
      expect(firstPage.items.length).toBeLessThanOrEqual(2);
      expect(firstPage.nextCursor).not.toBeNull();
      const listed = await collect((cursor) =>
        store.meta.listErasureRequests({
          state: "received",
          projectId: project,
          cursor,
          limit: 2,
        }),
      );
      expect(new Set(listed.map((item) => item.id))).toEqual(
        new Set(items.map((item) => item.id)),
      );
      const item = items[0];
      if (!item) throw new Error("Missing erasure fixture");
      const attempts = await Promise.allSettled(
        ["active-purged", "archive-masked"].map((state) =>
          store.meta.compareAndSetErasureRequest(project, item.id, 0, {
            ...item,
            version: 1,
            state,
          } as ErasureRequest),
        ),
      );
      expect(
        attempts.filter((result) => result.status === "fulfilled"),
      ).toHaveLength(1);
      expect(
        attempts
          .filter((result) => result.status === "rejected")
          .every(
            (result) =>
              result.status === "rejected" &&
              result.reason instanceof VersionConflictError,
          ),
      ).toBe(true);
    });
    it("stores and retrieves organizations and pages projects", async () => {
      const store = await factory();
      const org = { id: "org" as OrgId, slug: "org", name: "Organization" };
      await store.projects.putOrg(org);
      expect(await store.projects.getOrg(org.id)).toEqual(org);
      expect(await store.projects.getOrgBySlug(org.slug)).toEqual(org);
      expect(await store.projects.getOrgBySlug("missing")).toBeNull();
      expect(await store.projects.getOrg("missing" as OrgId)).toBeNull();
      const projects: Project[] = Array.from({ length: 4 }, (_, i) => ({
        id: `${i + 10}` as ProjectId,
        orgId: org.id,
        slug: `p${i}`,
        name: `Project ${i}`,
        retentionDays: 30,
      }));
      for (const row of projects) await store.projects.put(row);
      const firstProject = projects[0];
      if (!firstProject) throw new Error("Missing project fixture");
      expect(await store.projects.get(firstProject.id)).toEqual(firstProject);
      expect(
        await store.projects.getProjectBySlug(org.id, firstProject.slug),
      ).toEqual(firstProject);
      expect(
        await store.projects.getProjectBySlug(
          "other" as OrgId,
          firstProject.slug,
        ),
      ).toBeNull();
      expect(await store.projects.get("missing" as ProjectId)).toBeNull();
      const first = await store.projects.list(undefined, 2);
      expect(first.items.length).toBeLessThanOrEqual(2);
      expect(first.nextCursor).not.toBeNull();
      expect(
        new Set(
          (await collect((cursor) => store.projects.list(cursor, 2))).map(
            (p) => p.id,
          ),
        ),
      ).toEqual(new Set(projects.map((p) => p.id)));
      // Organization-scoped listing returns only that organization's projects across pages.
      const other = { id: "org2" as OrgId, slug: "org2", name: "Other" };
      await store.projects.putOrg(other);
      const foreign: Project = {
        id: "99" as ProjectId,
        orgId: other.id,
        slug: "theirs",
        name: "Theirs",
        retentionDays: 30,
      };
      await store.projects.put(foreign);
      expect(
        (await collect((cursor) => store.projects.listByOrg(org.id, cursor, 2)))
          .map((p) => p.id)
          .sort(),
      ).toEqual(projects.map((p) => p.id).sort());
      expect(
        (
          await collect((cursor) =>
            store.projects.listByOrg(other.id, cursor, 2),
          )
        ).map((p) => p.id),
      ).toEqual([foreign.id]);
      expect(
        await collect((cursor) =>
          store.projects.listByOrg("none" as OrgId, cursor, 2),
        ),
      ).toEqual([]);
    });
    it("pages one organization's projects across many interleaved organizations", async () => {
      const store = await factory();
      const orgs = ["a", "b", "c"].map((slug) => ({
        id: `org-${slug}` as OrgId,
        slug: `org-${slug}`,
        name: slug,
      }));
      for (const org of orgs) await store.projects.putOrg(org);
      const expected = new Map<OrgId, string[]>(orgs.map((o) => [o.id, []]));
      for (let n = 0; n < 36; n++) {
        const org = orgs[n % 3] as (typeof orgs)[number];
        const project: Project = {
          id: `${100 + n}` as ProjectId,
          orgId: org.id,
          slug: `p${n}`,
          name: `P${n}`,
          retentionDays: 30,
        };
        await store.projects.put(project);
        expected.get(org.id)?.push(project.id);
      }
      for (const org of orgs) {
        const ids = (
          await collect((cursor) => store.projects.listByOrg(org.id, cursor, 5))
        ).map((p) => p.id);
        expect(new Set(ids).size).toBe(ids.length);
        expect([...ids].sort()).toEqual(
          [...(expected.get(org.id) ?? [])].sort(),
        );
      }
      // The first page is bounded by the limit and a follow-up cursor exists while rows remain.
      const first = await store.projects.listByOrg(
        orgs[0]?.id as OrgId,
        undefined,
        5,
      );
      expect(first.items.length).toBeLessThanOrEqual(5);
    });
    it("persists per-project rate limits through reads, updates and clearing", async () => {
      const store = await factory();
      const org = { id: "org" as OrgId, slug: "org", name: "Organization" };
      await store.projects.putOrg(org);
      const base: Project = {
        id: "10" as ProjectId,
        orgId: org.id,
        slug: "limited",
        name: "Limited",
        retentionDays: 30,
        rateLimits: { issueEvents: 5, newIssues: 2 },
      };
      const plain: Project = {
        id: "11" as ProjectId,
        orgId: org.id,
        slug: "plain",
        name: "Plain",
        retentionDays: 30,
      };
      await store.projects.put(base);
      await store.projects.put(plain);
      expect(await store.projects.get(base.id)).toEqual(base);
      expect(await store.projects.getProjectBySlug(org.id, "limited")).toEqual(
        base,
      );
      expect((await store.projects.get(plain.id))?.rateLimits).toBeUndefined();
      expect(
        (await collect((cursor) => store.projects.list(cursor, 1))).find(
          (item) => item.id === base.id,
        ),
      ).toEqual(base);
      // Partial limits persist as given; an update replaces the whole value.
      await store.projects.put({ ...base, rateLimits: { issueEvents: 3 } });
      expect((await store.projects.get(base.id))?.rateLimits).toEqual({
        issueEvents: 3,
      });
      await store.projects.put({ ...base, rateLimits: { newIssues: 1 } });
      expect(
        (await store.projects.getProjectBySlug(org.id, "limited"))?.rateLimits,
      ).toEqual({ newIssues: 1 });
      const { rateLimits: _cleared, ...cleared } = base;
      await store.projects.put(cleared);
      expect((await store.projects.get(base.id))?.rateLimits).toBeUndefined();
      // The other project is unaffected.
      expect(await store.projects.get(plain.id)).toEqual(plain);
    });
    it("persists alert rules and their version through reads, updates and clearing", async () => {
      const store = await factory();
      const org = { id: "org" as OrgId, slug: "org", name: "Organization" };
      await store.projects.putOrg(org);
      const rule = (n: number, extra: Partial<AlertRule> = {}): AlertRule => ({
        id: `rule-${n}`,
        name: `Rule ${n}`,
        enabled: n % 2 === 0,
        trigger: "frequency",
        frequency: { events: 10 + n, windowSec: 300 },
        filters: {
          levels: ["fatal", "error"],
          environments: ["production", "staging"],
          releases: [`1.${n}.0`],
          tags: { region: "eu", tier: `t${n}` },
          minIssueAgeSec: 3600,
        },
        channels: ["ops", "pager"],
        throttleSec: 600,
        ...extra,
      });
      const base: Project = {
        id: "20" as ProjectId,
        orgId: org.id,
        slug: "alerted",
        name: "Alerted",
        retentionDays: 30,
        alertRules: validateAlertRules([
          rule(1, { trigger: "new-issue", frequency: undefined }),
          rule(2, {
            trigger: "resolved",
            frequency: undefined,
            filters: { levels: ["error"], minIssueAgeSec: 60 },
          }),
          rule(3),
        ]),
        alertRulesVersion: 2,
      };
      const plain: Project = {
        id: "21" as ProjectId,
        orgId: org.id,
        slug: "plain",
        name: "Plain",
        retentionDays: 30,
      };
      await store.projects.put(base);
      await store.projects.put(plain);
      expect(await store.projects.get(base.id)).toEqual(base);
      expect(await store.projects.getProjectBySlug(org.id, "alerted")).toEqual(
        base,
      );
      expect((await store.projects.get(plain.id))?.alertRules).toBeUndefined();
      expect(
        (await collect((cursor) => store.projects.list(cursor, 1))).find(
          (item) => item.id === base.id,
        ),
      ).toEqual(base);
      // The bounds: the most rules (each near the size limit's share) are stored and read back
      // exactly, and an update replaces the whole value, as the rate limits do.
      const full = validateAlertRules(
        Array.from({ length: ALERT_LIMITS.maxRules }, (_, n) =>
          rule(n, {
            name: "N".repeat(100),
            filters: {
              levels: ["fatal", "error", "warning", "info", "debug"],
              environments: ["e".repeat(40), "f".repeat(40)],
              releases: ["r".repeat(60), "s".repeat(60), "t".repeat(60)],
              tags: { region: "x".repeat(30), tier: "y".repeat(30) },
              minIssueAgeSec: 60,
            },
          }),
        ),
      );
      const size = new TextEncoder().encode(JSON.stringify(full)).length;
      expect(size).toBeGreaterThan(ALERT_LIMITS.maxRulesBytes * 0.75);
      expect(size).toBeLessThanOrEqual(ALERT_LIMITS.maxRulesBytes);
      await store.projects.put({
        ...base,
        alertRules: full,
        alertRulesVersion: 3,
      });
      const stored = await store.projects.get(base.id);
      expect(stored?.alertRules).toEqual(full);
      expect(stored?.alertRulesVersion).toBe(3);
      const { alertRules: _rules, alertRulesVersion: _v, ...cleared } = base;
      await store.projects.put(cleared);
      expect((await store.projects.get(base.id))?.alertRules).toBeUndefined();
      expect(
        (await store.projects.get(base.id))?.alertRulesVersion,
      ).toBeUndefined();
      expect(await store.projects.get(plain.id)).toEqual(plain);
    });
    it("puts a project conditionally on its alert rules version", async () => {
      const store = await factory();
      const org = { id: "org" as OrgId, slug: "org", name: "Organization" };
      await store.projects.putOrg(org);
      const base: Project = {
        id: "30" as ProjectId,
        orgId: org.id,
        slug: "cas",
        name: "Cas",
        retentionDays: 30,
      };
      // A conditional put needs the record: absent is a conflict and writes nothing.
      await expect(
        store.projects.put(base, { expectedVersion: 0 }),
      ).rejects.toBeInstanceOf(VersionConflictError);
      expect(await store.projects.get(base.id)).toBeNull();
      expect(await store.projects.getProjectBySlug(org.id, "cas")).toBeNull();
      // An absent version reads as 0, so records written before the field existed work.
      await store.projects.put(base);
      await store.projects.put(
        { ...base, name: "One", alertRulesVersion: 1 },
        { expectedVersion: 0 },
      );
      expect((await store.projects.get(base.id))?.alertRulesVersion).toBe(1);
      // A matching precondition writes the whole record.
      await store.projects.put(
        { ...base, name: "Two", alertRulesVersion: 2 },
        { expectedVersion: 1 },
      );
      const current = await store.projects.get(base.id);
      expect(current).toEqual({ ...base, name: "Two", alertRulesVersion: 2 });
      // A stale one (behind or ahead) throws and leaves the record unchanged.
      for (const expectedVersion of [0, 1, 3])
        await expect(
          store.projects.put(
            { ...base, name: "Stale", alertRulesVersion: 9 },
            { expectedVersion },
          ),
        ).rejects.toBeInstanceOf(VersionConflictError);
      expect(await store.projects.get(base.id)).toEqual(current);
      expect((await store.projects.getProjectBySlug(org.id, "cas"))?.name).toBe(
        "Two",
      );
      // An unconditional put stays last write wins and keeps the next precondition in step.
      await store.projects.put({
        ...base,
        name: "Three",
        alertRulesVersion: 5,
      });
      await expect(
        store.projects.put(
          { ...base, name: "Four", alertRulesVersion: 6 },
          { expectedVersion: 2 },
        ),
      ).rejects.toBeInstanceOf(VersionConflictError);
      await store.projects.put(
        { ...base, name: "Four", alertRulesVersion: 6 },
        { expectedVersion: 5 },
      );
      expect((await store.projects.get(base.id))?.name).toBe("Four");
      // Two writers from the same base version: exactly one wins, the other changes nothing.
      const results = await Promise.allSettled(
        ["a", "b"].map((name) =>
          store.projects.put(
            { ...base, name, alertRulesVersion: 7 },
            { expectedVersion: 6 },
          ),
        ),
      );
      expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      const lost = results.find((r) => r.status === "rejected");
      expect(
        lost?.status === "rejected" ? lost.reason : undefined,
      ).toBeInstanceOf(VersionConflictError);
      const winner = results[0]?.status === "fulfilled" ? "a" : "b";
      expect(await store.projects.get(base.id)).toEqual({
        ...base,
        name: winner,
        alertRulesVersion: 7,
      });
    });
    it("pages releases without crossing projects", async () => {
      const store = await factory();
      const releases: Release[] = Array.from({ length: 4 }, (_, i) => ({
        id: `r${i}` as ReleaseId,
        projectId: project,
        version: `v${i}`,
        createdAt: t(i),
      }));
      for (const release of releases) await store.releases.put(release);
      const firstRelease = releases[0];
      const secondRelease = releases[1];
      if (!firstRelease || !secondRelease)
        throw new Error("Missing release fixtures");
      await store.releases.put({
        ...firstRelease,
        projectId: otherProject,
        version: "other",
      });
      const first = await store.releases.list(project, undefined, 2);
      expect(first.items.length).toBeLessThanOrEqual(2);
      expect(first.nextCursor).not.toBeNull();
      expect(
        (
          await collect((cursor) => store.releases.list(project, cursor, 2))
        ).map((r) => r.version),
      ).toEqual(releases.map((r) => r.version));
      expect(
        (await store.releases.list(otherProject, undefined, 2)).items.map(
          (r) => r.version,
        ),
      ).toEqual(["other"]);
      expect(
        await store.releases.get(otherProject, secondRelease.id),
      ).toBeNull();
    });
    it("uses stable keysets when earlier events are inserted or removed", async () => {
      const store = await factory();
      for (let i = 1; i <= 4; i++)
        await record(store, occurrence(`e${i}`, i, `issue${i}`));
      const first = await store.events.scanOlderThan(project, t(9), {
        limit: 2,
      });
      expect(first.items.map((e) => e.eventId)).toEqual(["e1", "e2"]);
      expect(first.nextCursor).not.toBeNull();
      await store.events.deleteBatch(project, ["e1" as EventId]);
      await record(store, occurrence("earlier", 0, "new"));
      const second = await store.events.scanOlderThan(project, t(9), {
        limit: 2,
        cursor: first.nextCursor ?? undefined,
      });
      expect(second.items.map((e) => e.eventId)).toEqual(["e3", "e4"]);
    });
    it("serves the archival worker: exclusive cutoff, restart without a cursor, idempotent deletes, overflow keys", async () => {
      const store = await factory();
      for (let i = 1; i <= 5; i++)
        await seed(
          store,
          event(`w${i}`, i, i === 2 ? { payloadBlobKey: "overflow/w2" } : {}),
        );
      expect(
        (
          await store.events.scanOlderThan(project, t(3), { limit: 10 })
        ).items.map((e) => e.eventId),
      ).toEqual(["w1", "w2"]);
      expect(
        (await store.events.scanOlderThan(project, t(1), { limit: 10 })).items,
      ).toEqual([]);
      const scanned = await store.events.scanOlderThan(project, t(9), {
        limit: 10,
      });
      expect(scanned.items[1]?.payloadBlobKey).toBe("overflow/w2");
      // a partially applied delete: a fresh scan without a cursor starts at the oldest remaining row
      await store.events.deleteBatch(project, [
        "w1" as EventId,
        "w3" as EventId,
      ]);
      expect(
        (
          await store.events.scanOlderThan(project, t(9), { limit: 2 })
        ).items.map((e) => e.eventId),
      ).toEqual(["w2", "w4"]);
      // repeating the same delete is a no-op and other projects are untouched
      await store.events.deleteBatch(project, [
        "w1" as EventId,
        "w3" as EventId,
      ]);
      await store.events.deleteBatch(otherProject, ["w2" as EventId]);
      expect(
        (
          await store.events.scanOlderThan(project, t(9), { limit: 10 })
        ).items.map((e) => e.eventId),
      ).toEqual(["w2", "w4", "w5"]);
      await store.events.deleteBatch(project, []);
    });
    it("pages unfiltered event listings and archival scans across multiple shards", async () => {
      const store = await factory();
      for (let i = 0; i < 40; i++)
        await record(
          store,
          occurrence(`shard-${String(i).padStart(2, "0")}`, i, `issue${i % 3}`),
        );
      const scanned = await collect((cursor) =>
        store.events.scanOlderThan(project, t(50), { cursor, limit: 7 }),
      );
      expect(scanned.map((e) => e.eventId)).toEqual(
        Array.from(
          { length: 40 },
          (_, i) => `shard-${String(i).padStart(2, "0")}`,
        ),
      );
      for (const order of ["asc", "desc"] as const) {
        const listed = await collect(async (cursor) => {
          const page = await store.events.listByIssue({
            projectId: project,
            order,
            limit: 7,
            cursor,
          });
          return { items: page.items, nextCursor: page.nextCursor };
        });
        expect(listed.map((e) => e.eventId)).toEqual(
          order === "asc"
            ? scanned.map((e) => e.eventId)
            : [...scanned].reverse().map((e) => e.eventId),
        );
      }
    });
    it("does not repeat issues when earlier entries are inserted or bumped", async () => {
      const store = await factory();
      for (let i = 1; i <= 4; i++)
        await record(store, occurrence(`issue-event${i}`, i, `issue${i}`));
      const first = await store.issues.list({
        projectId: project,
        sort: "lastSeen",
        limit: 2,
      });
      expect(first.nextCursor).not.toBeNull();
      await record(store, occurrence("new-event", 7, "new-issue"));
      await record(store, occurrence("bump", 8, "issue4"));
      const second = await store.issues.list({
        projectId: project,
        sort: "lastSeen",
        limit: 2,
        cursor: first.nextCursor ?? undefined,
      });
      expect(second.items.map((v) => v.fingerprint)).toEqual([
        "issue2",
        "issue1",
      ]);
    });
    it("rejects malformed cursors and invalid page limits", async () => {
      const store = await factory();
      for (const value of ["abc", "1.5", ""] as Cursor[]) {
        await expect(store.projects.list(value, 2)).rejects.toBeInstanceOf(
          InvalidCursorError,
        );
        await expect(
          store.issues.list({
            projectId: project,
            sort: "lastSeen",
            cursor: value,
            limit: 2,
          }),
        ).rejects.toBeInstanceOf(InvalidCursorError);
        await expect(
          store.events.scanOlderThan(project, t(9), {
            cursor: value,
            limit: 2,
          }),
        ).rejects.toBeInstanceOf(InvalidCursorError);
        await expect(
          store.releases.list(project, value, 2),
        ).rejects.toBeInstanceOf(InvalidCursorError);
        await expect(
          store.releases.listBundles(project, "release" as ReleaseId, value, 2),
        ).rejects.toBeInstanceOf(InvalidCursorError);
        await expect(
          store.meta.listErasureRequests({ cursor: value, limit: 2 }),
        ).rejects.toBeInstanceOf(InvalidCursorError);
      }
      for (const limit of [0, -1, 1.5, 10001]) {
        await expect(
          store.projects.list(undefined, limit),
        ).rejects.toBeInstanceOf(InvalidCursorError);
        await expect(
          store.issues.list({ projectId: project, sort: "lastSeen", limit }),
        ).rejects.toBeInstanceOf(InvalidCursorError);
        await expect(
          store.events.scanOlderThan(project, t(9), { limit }),
        ).rejects.toBeInstanceOf(InvalidCursorError);
        await expect(
          store.events.listByIssue({ projectId: project, limit }),
        ).rejects.toBeInstanceOf(InvalidCursorError);
      }
    });
    it("rejects duplicate natural keys owned by another record", async () => {
      const s = await factory();
      const org = { id: "org-a" as OrgId, slug: "same", name: "one" };
      await s.projects.putOrg(org);
      await expect(
        s.projects.putOrg({ ...org, id: "org-b" as OrgId }),
      ).rejects.toBeInstanceOf(ConflictError);
      const p: Project = {
        id: project,
        orgId: org.id,
        slug: "same",
        name: "one",
        retentionDays: 30,
      };
      await s.projects.put(p);
      await expect(
        s.projects.put({ ...p, id: otherProject }),
      ).rejects.toBeInstanceOf(ConflictError);
      const key = {
        id: "k1" as import("@moriyoshi/errtraq-core").ProjectKeyId,
        projectId: project,
        publicKey: "pub",
      };
      await s.projects.putKey(key);
      await expect(
        s.projects.putKey({ ...key, id: "k2" as typeof key.id }),
      ).rejects.toBeInstanceOf(ConflictError);
      const release: Release = {
        id: "r1" as ReleaseId,
        projectId: project,
        version: "v",
        createdAt: t(1),
      };
      await s.releases.put(release);
      await expect(
        s.releases.put({ ...release, id: "r2" as ReleaseId }),
      ).rejects.toBeInstanceOf(ConflictError);
      await s.projects.putOrg({ ...org, name: "updated" });
      expect((await s.projects.getOrg(org.id))?.name).toBe("updated");
    });
    it("looks up matching issue IDs across projects", async () => {
      const s = await factory();
      const item = event("global", 1, { issueId: "global-issue" as IssueId });
      await s.recordEvent(
        { ...occurrence("global", 1), issueId: item.issueId },
        item,
      );
      expect(
        (await s.issues.getById(item.issueId)).map((issue) => issue.id),
      ).toEqual([item.issueId]);
      const another = { ...item, projectId: otherProject };
      await s.recordEvent(
        {
          ...occurrence("global", 1),
          projectId: otherProject,
          issueId: item.issueId,
        },
        another,
      );
      expect(
        (await s.issues.getById(item.issueId))
          .map((issue) => issue.projectId)
          .sort(),
      ).toEqual([project, otherProject].sort());
      expect(await s.issues.getById("missing" as IssueId)).toEqual([]);
    });
    it("atomically creates one initial active project key", async () => {
      const s = await factory();
      const candidates: ProjectKey[] = Array.from({ length: 8 }, (_, i) => ({
        id: `key-${i}` as ProjectKeyId,
        projectId: project,
        publicKey: `public-${i}`,
      }));
      const results = await Promise.all(
        candidates.map((key) => s.projects.getOrCreateActiveKey(key)),
      );
      expect(new Set(results.map((key) => key.publicKey)).size).toBe(1);
      expect(await s.projects.listKeys(project)).toHaveLength(1);
    });
    it("activates only a verified manifest after idempotent chunks and cleans pending bundles", async () => {
      const s = await factory();
      const ids = Array.from({ length: 1001 }, (_, i) => `debug-${i}`);
      const manifest = {
        blobKey: "manifest",
        digest: await bundleDebugIdsDigest(ids),
        debugIdCount: ids.length,
      };
      const pending = {
        id: "bundle-many" as import("@moriyoshi/errtraq-core").ArtifactBundleId,
        projectId: project,
        releaseId: "release" as ReleaseId,
        blobKey: "archive",
        state: "pending" as const,
        pendingExpiresAt: t(10),
        manifest,
      };
      expect(await s.releases.getBundle(project, pending.id)).toBeNull();
      await s.releases.beginBundle(pending, manifest);
      await s.releases.beginBundle(pending, manifest);
      expect(await s.releases.getBundle(project, pending.id)).toEqual(pending);
      expect(
        await s.releases.getBundle("other-project" as ProjectId, pending.id),
      ).toBeNull();
      await expect(
        s.releases.putBundleDebugIds(
          project,
          pending.id,
          ids.slice(0, 101),
          ids,
        ),
      ).rejects.toBeInstanceOf(ConflictError);
      await expect(
        s.releases.putBundleDebugIds(project, pending.id, ["unexpected"], ids),
      ).rejects.toBeInstanceOf(ConflictError);
      await s.releases.putBundleDebugIds(
        project,
        pending.id,
        ids.slice(0, 100),
        ids,
      );
      await s.releases.putBundleDebugIds(
        project,
        pending.id,
        ids.slice(0, 100),
        ids,
      );
      expect(
        await s.releases.findBundleByDebugId(project, ids[0] as string),
      ).toBeNull();
      await expect(
        s.releases.verifyAndActivateBundle(project, pending.id, ids),
      ).rejects.toBeInstanceOf(ConflictError);
      for (let i = 100; i < ids.length; i += 100)
        await s.releases.putBundleDebugIds(
          project,
          pending.id,
          ids.slice(i, i + 100),
          ids,
        );
      const competing = { ...pending, id: "competing" as typeof pending.id };
      await s.releases.beginBundle(competing, manifest);
      await expect(
        s.releases.putBundleDebugIds(
          project,
          competing.id,
          [ids[0] as string],
          ids,
        ),
      ).rejects.toBeInstanceOf(ConflictError);
      await expect(
        s.releases.verifyAndActivateBundle(project, pending.id, [
          ...ids.slice(1),
          "wrong",
        ]),
      ).rejects.toBeInstanceOf(ConflictError);
      await s.releases.verifyAndActivateBundle(project, pending.id, ids);
      await s.releases.verifyAndActivateBundle(project, pending.id, ids);
      expect((await s.releases.getBundle(project, pending.id))?.state).toBe(
        "active",
      );
      expect(
        (await s.releases.findBundleByDebugId(project, ids[1000] as string))
          ?.state,
      ).toBe("active");
      expect(
        (await s.releases.listPendingBundles(project, t(9))).items,
      ).toEqual([]);
      expect(
        (await s.releases.listPendingBundles(project, t(11))).items.map(
          (x) => x.id,
        ),
      ).toEqual([competing.id]);
      expect(
        await s.releases.claimPendingBundleCleanup(project, pending.id, t(11)),
      ).toBeNull();
      expect(
        (
          await s.releases.claimPendingBundleCleanup(
            project,
            competing.id,
            t(11),
          )
        )?.cleanupStarted,
      ).toBe(true);
      await expect(
        s.releases.putBundleDebugIds(project, competing.id, ["new"], ids),
      ).rejects.toBeInstanceOf(ConflictError);
      await expect(
        s.releases.verifyAndActivateBundle(project, competing.id, ids),
      ).rejects.toBeInstanceOf(ConflictError);
      await expect(
        s.releases.deleteBundle(project, competing.id),
      ).rejects.toBeInstanceOf(ConflictError);
      const claimed = await s.releases.claimPendingBundleCleanup(
        project,
        competing.id,
        t(11),
      );
      if (!claimed?.cleanupId) throw new Error("Missing cleanup claim");
      await s.releases.clearPendingBundleDebugIds(
        project,
        competing.id,
        ids,
        claimed.cleanupId,
      );
      await s.releases.finishPendingBundleCleanup(
        project,
        competing.id,
        claimed.cleanupId,
      );
      await s.releases.deleteBundle(project, pending.id);
      expect(
        await s.releases.findBundleByDebugId(project, ids[0] as string),
      ).toBeNull();
    });
    it("resumes pending bundle cleanup after blob deletion fails", async () => {
      const s = await factory();
      const blobs = new MemoryBlobStore();
      const ids = ["one", "two"];
      const manifest = {
        blobKey: "manifests/unique-cleanup",
        debugIdCount: ids.length,
        digest: await bundleDebugIdsDigest(ids),
      };
      const bundle = {
        id: "cleanup" as import("@moriyoshi/errtraq-core").ArtifactBundleId,
        projectId: project,
        releaseId: "release" as ReleaseId,
        blobKey: "bundle",
        state: "pending" as const,
        pendingExpiresAt: t(2),
        manifest,
      };
      await blobs.put(
        manifest.blobKey,
        new TextEncoder().encode(JSON.stringify(ids)),
      );
      await s.releases.beginBundle(bundle, manifest);
      await s.releases.putBundleDebugIds(
        project,
        bundle.id,
        [ids[0] as string],
        ids,
      );
      const deleteBlob = blobs.delete.bind(blobs);
      const fail = vi
        .spyOn(blobs, "delete")
        .mockRejectedValueOnce(new Error("interrupted"));
      await expect(
        cleanupPendingBundle(s.releases, blobs, project, bundle.id, t(3)),
      ).rejects.toThrow("interrupted");
      fail.mockImplementation(deleteBlob);
      expect(
        await cleanupPendingBundle(s.releases, blobs, project, bundle.id, t(3)),
      ).toBe(true);
      expect(await blobs.get(manifest.blobKey)).toBeNull();
      expect(
        await cleanupPendingBundle(s.releases, blobs, project, bundle.id, t(3)),
      ).toBe(false);
      const newManifest = { ...manifest, blobKey: "manifests/new-owner" };
      await s.releases.beginBundle(
        {
          ...bundle,
          id: "new-owner" as typeof bundle.id,
          manifest: newManifest,
        },
        newManifest,
      );
      await s.releases.putBundleDebugIds(
        project,
        "new-owner" as typeof bundle.id,
        ids,
        ids,
      );
    });
    it("pages events by source-local examined cursor and rejects unrelated cursors", async () => {
      const s = await factory();
      for (const id of ["c", "b", "a"]) await seed(s, event(id, 1));
      const first = await s.events.listByIssue({
        projectId: project,
        issueId,
        limit: 1,
      });
      expect(first.items.map((e) => e.eventId)).toEqual(["c"]);
      expect(first.nextCursor).not.toBeNull();
      const second = await s.events.listByIssue({
        projectId: project,
        issueId,
        limit: 1,
        cursor: first.nextCursor ?? undefined,
      });
      expect(second.items.map((e) => e.eventId)).toEqual(["b"]);
      await expect(
        s.events.listByIssue({
          projectId: otherProject,
          issueId,
          cursor: first.nextCursor ?? undefined,
        }),
      ).rejects.toBeInstanceOf(InvalidCursorError);
    });
    it("looks up keys, releases and debug ids", async () => {
      const s = await factory();
      const key = {
        id: "key",
        projectId: project,
        publicKey: "public",
      } as Parameters<typeof s.projects.putKey>[0];
      const release = {
        id: "release",
        projectId: project,
        version: "1",
        createdAt: t(1),
      } as Parameters<typeof s.releases.put>[0];
      const bundle = {
        id: "bundle",
        projectId: project,
        releaseId: release.id,
        blobKey: "bundle-key",
        state: "pending" as const,
        pendingExpiresAt: t(20),
        fileCount: 3,
        createdAt: t(2),
        manifest: {
          blobKey: "manifest",
          digest: await bundleDebugIdsDigest(["debug"]),
          debugIdCount: 1,
        },
      } as Parameters<typeof s.releases.beginBundle>[0];
      await s.projects.putKey(key);
      await s.releases.put(release);
      await s.releases.beginBundle(bundle, bundle.manifest);
      await s.releases.putBundleDebugIds(
        project,
        bundle.id,
        ["debug"],
        ["debug"],
      );
      await s.releases.verifyAndActivateBundle(project, bundle.id, ["debug"]);
      const { pendingExpiresAt: _pendingExpiresAt, ...pendingFields } = bundle;
      const activeBundle = { ...pendingFields, state: "active" as const };
      expect(await s.projects.getKey("public")).toEqual(key);
      expect(await s.projects.listKeys(project)).toEqual([key]);
      expect(await s.projects.listKeys(otherProject)).toEqual([]);
      const extraBundle = {
        ...bundle,
        id: "bundle-extra" as typeof bundle.id,
        manifest: {
          blobKey: "other-manifest",
          digest: await bundleDebugIdsDigest(["extra-debug"]),
          debugIdCount: 1,
        },
      };
      await s.releases.beginBundle(extraBundle, extraBundle.manifest);
      await s.releases.putBundleDebugIds(
        project,
        extraBundle.id,
        ["extra-debug"],
        ["extra-debug"],
      );
      await s.releases.verifyAndActivateBundle(project, extraBundle.id, [
        "extra-debug",
      ]);
      expect(
        (await s.releases.listBundles(project, release.id, undefined, 1))
          .nextCursor,
      ).not.toBeNull();
      expect(
        new Set(
          (
            await collect((cursor) =>
              s.releases.listBundles(project, release.id, cursor, 1),
            )
          ).map((b) => b.id),
        ),
      ).toEqual(new Set([bundle.id, extraBundle.id]));
      await s.releases.deleteBundle(project, extraBundle.id);
      expect(await s.releases.get(project, release.id)).toEqual(release);
      expect(
        await s.releases.getReleaseByVersion(project, release.version),
      ).toEqual(release);
      expect(
        await s.releases.getReleaseByVersion(otherProject, release.version),
      ).toBeNull();
      expect(
        (await s.releases.listBundles(project, release.id, undefined, 1)).items,
      ).toEqual([expect.objectContaining(activeBundle)]);
      expect(
        (await s.releases.listBundles(otherProject, release.id, undefined, 1))
          .items,
      ).toEqual([]);
      expect(await s.releases.findBundleByDebugId(project, "debug")).toEqual(
        expect.objectContaining(activeBundle),
      );
      expect(
        await s.releases.findBundleByDebugId(otherProject, "debug"),
      ).toBeNull();
      await s.releases.deleteBundle(otherProject, bundle.id);
      expect(await s.releases.findBundleByDebugId(project, "debug")).toEqual(
        expect.objectContaining(activeBundle),
      );
      await s.releases.deleteBundle(project, bundle.id);
      await s.releases.deleteBundle(project, bundle.id);
      expect(await s.releases.findBundleByDebugId(project, "debug")).toBeNull();
    });
    describe("identifier limits", () => {
      const longId = "a".repeat(100);
      const tooLongId = "a".repeat(101);
      const badIds = [
        tooLongId,
        "",
        "has space",
        'quote"',
        "back\\slash",
        "-leading",
        "multié",
      ];
      const text255 = "x".repeat(255);
      const text256 = "x".repeat(256);
      // 85 three-byte characters are exactly 255 bytes; 86 are 258.
      const wide255 = "あ".repeat(85);
      const wide258 = "あ".repeat(86);
      const invalid = (promise: Promise<unknown>) =>
        expect(promise).rejects.toBeInstanceOf(InvalidIdentifierError);

      it("accepts values at the limit and round-trips them", async () => {
        const s = await factory();
        await s.projects.putOrg({
          id: longId as OrgId,
          slug: text255,
          name: "n",
        });
        expect((await s.projects.getOrgBySlug(text255))?.id).toBe(longId);
        await s.projects.put({
          id: "7" as ProjectId,
          orgId: longId as OrgId,
          slug: wide255,
          name: "n",
          retentionDays: 30,
        });
        expect(
          (await s.projects.getProjectBySlug(longId as OrgId, wide255))?.id,
        ).toBe("7");
        const o = {
          ...occurrence(longId, 1, longId),
          projectId: "7" as ProjectId,
        };
        const stored = event(longId, 1, {
          projectId: "7" as ProjectId,
          issueId: longId as IssueId,
          release: text255,
          environment: wide255,
          user: {
            id: text255,
            email: wide255,
            username: "u",
            ipAddress: "::1",
          },
        });
        await s.recordEvent(o, stored);
        expect(
          (await s.events.get("7" as ProjectId, longId as EventId))?.user
            ?.email,
        ).toBe(wide255);
        expect(
          (await s.issues.get("7" as ProjectId, longId as IssueId))?.count,
        ).toBe(1);
        expect(
          (
            await s.events.listByIssue({
              projectId: "7" as ProjectId,
              issueId: longId as IssueId,
            })
          ).items,
        ).toHaveLength(1);
      });

      it("rejects invalid identifiers and over-long indexed text on every write path", async () => {
        const s = await factory();
        for (const bad of badIds) {
          await invalid(
            s.projects.putOrg({ id: bad as OrgId, slug: "s", name: "n" }),
          );
          await invalid(
            s.projects.put({
              id: bad as ProjectId,
              orgId: "org" as OrgId,
              slug: "s",
              name: "n",
              retentionDays: 1,
            }),
          );
          await invalid(
            s.projects.putKey({
              id: bad as ProjectKeyId,
              projectId: project,
              publicKey: "pk",
            }),
          );
          await invalid(
            s.releases.put({
              id: bad as ReleaseId,
              projectId: project,
              version: "1",
              createdAt: t(1),
            }),
          );
          await invalid(
            s.recordEvent(
              occurrence("ok-event", 1),
              event("ok-event", 1, { eventId: bad as EventId }),
            ),
          );
          await invalid(
            s.issues.update(project, bad as IssueId, { status: "resolved" }),
          );
          await invalid(
            s.meta.compareAndSetErasureRequest(
              project,
              bad as ErasureId,
              null,
              erasure("ok"),
            ),
          );
        }
        for (const bad of [text256, wide258]) {
          await invalid(
            s.projects.putOrg({ id: "o" as OrgId, slug: bad, name: "n" }),
          );
          await invalid(
            s.projects.put({
              id: "8" as ProjectId,
              orgId: "o" as OrgId,
              slug: bad,
              name: "n",
              retentionDays: 1,
            }),
          );
          await invalid(
            s.projects.putKey({
              id: "k" as ProjectKeyId,
              projectId: project,
              publicKey: bad,
            }),
          );
          await invalid(
            s.projects.getOrCreateActiveKey({
              id: "k" as ProjectKeyId,
              projectId: project,
              publicKey: bad,
            }),
          );
          await invalid(
            s.releases.put({
              id: "r" as ReleaseId,
              projectId: project,
              version: bad,
              createdAt: t(1),
            }),
          );
          await invalid(
            s.recordEvent(occurrence("ev-text", 1, bad), event("ev-text", 1)),
          );
          for (const user of [
            { id: bad },
            { email: bad },
            { username: bad },
            { ipAddress: bad },
          ])
            await invalid(
              s.recordEvent(
                occurrence("ev-text", 1),
                event("ev-text", 1, { user }),
              ),
            );
          await invalid(
            s.recordEvent(
              occurrence("ev-text", 1),
              event("ev-text", 1, { release: bad }),
            ),
          );
          await invalid(
            s.recordEvent(
              occurrence("ev-text", 1),
              event("ev-text", 1, { environment: bad }),
            ),
          );
        }
      });

      it("rejects over-long bundle debug IDs and identifiers without writing", async () => {
        const s = await factory();
        const ids = ["debug-a"];
        const manifest = {
          blobKey: "manifest",
          digest: await bundleDebugIdsDigest(ids),
          debugIdCount: 1,
        };
        const bundle = {
          id: "bundle-limit" as import("@moriyoshi/errtraq-core").ArtifactBundleId,
          projectId: project,
          releaseId: "release" as ReleaseId,
          blobKey: "archive",
          state: "pending" as const,
          pendingExpiresAt: t(10),
          manifest,
        };
        await invalid(
          s.releases.beginBundle(
            { ...bundle, id: tooLongId as typeof bundle.id },
            manifest,
          ),
        );
        await invalid(
          s.releases.beginBundle(
            { ...bundle, releaseId: tooLongId as ReleaseId },
            manifest,
          ),
        );
        await s.releases.beginBundle(bundle, manifest);
        await invalid(
          s.releases.putBundleDebugIds(
            project,
            bundle.id,
            [text256],
            [text256],
          ),
        );
        await s.releases.putBundleDebugIds(project, bundle.id, ids, ids);
        await s.releases.verifyAndActivateBundle(project, bundle.id, ids);
        expect(
          (await s.releases.findBundleByDebugId(project, "debug-a"))?.id,
        ).toBe(bundle.id);
      });

      it("rejects an invalid member of a group atomically", async () => {
        const s = await factory();
        if (!s.capabilities.recordEvents) return;
        const good = {
          occurrence: occurrence("grp-a", 1),
          event: event("grp-a", 1, { issueId: "fp" as IssueId }),
        };
        const bad = {
          occurrence: occurrence("grp-b", 2),
          event: event("grp-b", 2, {
            issueId: "fp" as IssueId,
            user: { email: text256 },
          }),
        };
        await invalid(s.recordEvents([good, bad]));
        expect(await s.events.get(project, "grp-a" as EventId)).toBeNull();
        expect(await s.issues.get(project, "fp" as IssueId)).toBeNull();
      });

      it("rejects invalid project ids on archive state writes", async () => {
        const s = await factory();
        await invalid(
          s.meta.compareAndSetArchiveState(tooLongId as ProjectId, null, {
            projectId: tooLongId as ProjectId,
            version: 0,
            archivedThrough: t(0),
            seq: 0,
          }),
        );
        expect(await s.meta.getArchiveState(tooLongId as ProjectId)).toBeNull();
      });
    });
  });
}

export interface QueueContractOptions extends ContractOptions {
  /**
   * The queue's delays run on a real server clock that `advance` cannot drive: the delay tests
   * then use a short real delay and wait for it.
   */
  realTimeDelay?: boolean;
  /**
   * A pull queue whose in-flight deliveries come back when their lease lapses (a consumer that
   * stops answering). The queue aborts a stuck handler after a short grace and redelivers within
   * `timeoutMs`. Queues without a lease (memory) leave this out.
   */
  redeliversAfterLapse?: { timeoutMs: number };
  /**
   * The topic the grouped-delivery cases send to, for a queue that serializes only some physical
   * queues; absent, "contract" (every topic of a queue that is grouped throughout).
   */
  groupedTopic?: string;
  /** Deliver a platform event to push.handle; the source applies acknowledgements. */
  deliverPush?: (
    queue: Queue,
    handler: (
      batch: Delivery[],
    ) => Promise<import("@moriyoshi/errtraq-core").BatchResult>,
  ) => Promise<void>;
}

export function queueContract(
  factory: Factory<Queue>,
  options: QueueContractOptions = {},
): void {
  describe("Queue contract", () => {
    it("explicitly declares its grouped-delivery capability", async () => {
      const queue = await factory();
      expect(["none", "per-key-serial"]).toContain(queue.capabilities.grouping);
    });
    const groupedTopic = options.groupedTopic ?? "contract";
    it("serializes each group while allowing other groups to make progress", async () => {
      const q = await factory();
      if (
        q.capabilities.grouping !== "per-key-serial" ||
        !q.pull ||
        options.skip?.pull
      )
        return;
      const controller = new AbortController();
      let release: (() => void) | undefined;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const seen: string[] = [];
      const handler = async (batch: Delivery[]) => {
        const item = batch[0];
        if (!item) return [];
        seen.push(item.message.key);
        if (item.message.key === "first" && item.attempt === 1) {
          await gate;
          return [{ deliveryId: item.id, action: "retry" as const }];
        }
        return [{ deliveryId: item.id, action: "ack" as const }];
      };
      await q.producer.send(groupedTopic, [
        { key: "first", groupKey: "a", body: null },
        { key: "second", groupKey: "a", body: null },
        { key: "other", groupKey: "b", body: null },
      ]);
      const one = q.pull.run(handler, controller.signal),
        two = q.pull.run(handler, controller.signal);
      try {
        await vi.waitFor(() => expect(seen).toContain("other"));
        expect(seen).not.toContain("second");
        release?.();
        await vi.waitFor(() => expect(seen).toContain("second"));
        expect(seen.filter((key) => key !== "other")).toEqual([
          "first",
          "first",
          "second",
        ]);
      } finally {
        release?.();
        controller.abort();
        await Promise.all([one, two]);
      }
    });
    it("keeps each group in send order and never overlaps one group, under competing consumers", async () => {
      const q = await factory();
      if (
        q.capabilities.grouping !== "per-key-serial" ||
        !q.pull ||
        options.skip?.pull
      )
        return;
      const controller = new AbortController();
      const groups = ["a", "b", "c"];
      const perGroup = 12;
      const live = new Map<string, number>();
      const order = new Map<string, string[]>();
      let overlapped = false;
      const handler = async (batch: Delivery[]) => {
        const inBatch = new Set(batch.map((d) => d.message.groupKey ?? ""));
        for (const group of inBatch) {
          if ((live.get(group) ?? 0) > 0) overlapped = true;
          live.set(group, (live.get(group) ?? 0) + 1);
        }
        for (const d of batch) {
          const group = d.message.groupKey ?? "";
          order.set(group, [...(order.get(group) ?? []), d.message.key]);
        }
        await new Promise((resolve) => setTimeout(resolve, 5));
        for (const group of inBatch)
          live.set(group, (live.get(group) ?? 1) - 1);
        return batch.map((d) => ({ deliveryId: d.id, action: "ack" as const }));
      };
      const sent = groups.flatMap((group) =>
        Array.from({ length: perGroup }, (_, i) => ({
          key: `${group}${i}`,
          groupKey: group,
          body: i,
        })),
      );
      // Interleaved across groups, in order within each.
      sent.sort((x, y) => Number(x.body) - Number(y.body));
      await q.producer.send(groupedTopic, sent);
      const runs = [
        q.pull.run(handler, controller.signal),
        q.pull.run(handler, controller.signal),
      ];
      try {
        await vi.waitFor(
          () =>
            expect(
              [...order.values()].reduce((n, keys) => n + keys.length, 0),
            ).toBe(groups.length * perGroup),
          { timeout: 15000 },
        );
        expect(overlapped).toBe(false);
        for (const group of groups)
          expect(order.get(group)).toEqual(
            Array.from({ length: perGroup }, (_, i) => `${group}${i}`),
          );
      } finally {
        controller.abort();
        await Promise.all(runs);
      }
    });
    it("exposes exactly the consumer shapes declared by capabilities", async () => {
      const q = await factory();
      expect(!!q.pull).toBe(q.capabilities.delivery !== "push");
      expect(!!q.push).toBe(q.capabilities.delivery !== "pull");
    });
    it("retries unacknowledged pull deliveries with incremented attempts, then acknowledges", async () => {
      const q = await factory();
      if (q.capabilities.delivery === "push" || options.skip?.pull) return;
      if (!q.pull) throw new Error("Missing pull source");
      const seen: Delivery[] = [];
      const controller = new AbortController();
      const running = q.pull.run(async (batch) => {
        seen.push(...batch);
        return batch.map((d) => ({
          deliveryId: d.id,
          action: d.attempt === 1 ? ("retry" as const) : ("ack" as const),
        }));
      }, controller.signal);
      try {
        await q.producer.send("contract", [{ key: "k", body: { value: 1 } }]);
        await vi.waitFor(() => expect(seen.length).toBeGreaterThanOrEqual(2));
        expect(seen[0]?.message).toEqual({ key: "k", body: { value: 1 } });
        expect(seen[1]?.message).toEqual(seen[0]?.message);
        expect(seen[1]?.attempt).toBeGreaterThan(seen[0]?.attempt ?? 0);
        await new Promise((resolve) => setTimeout(resolve, 30));
        expect(seen).toHaveLength(2);
      } finally {
        controller.abort();
        await running;
      }
    });
    it("rejects non-JSON message bodies before publishing", async () => {
      const q = await factory();
      for (const body of [
        new Uint8Array([1]),
        new ArrayBuffer(1),
        new Date(),
        NaN,
        Infinity,
        { x: undefined },
        { toJSON: () => 1 },
        [undefined],
      ])
        await expect(
          q.producer.send("contract", [{ key: "bad", body }]),
        ).rejects.toBeInstanceOf(InvalidQueueMessageError);
    });
    it("validates a batch before publishing any message", async () => {
      const q = await factory();
      for (const delaySec of [-1, Number.NaN, Number.POSITIVE_INFINITY])
        await expect(
          q.producer.send("contract", [{ key: "x", body: null }], { delaySec }),
        ).rejects.toThrow();
      await expect(
        q.producer.send("contract", [
          { key: "good", body: 1 },
          { key: "bad", body: () => {} },
        ]),
      ).rejects.toThrow();
      await expect(
        q.producer.send("contract", [
          { key: "large", body: "x".repeat(q.capabilities.maxBytes) },
        ]),
      ).rejects.toThrow();
      if (q.pull && !options.skip?.pull) {
        const controller = new AbortController();
        const seen: Delivery[] = [];
        const running = q.pull.run(async (batch) => {
          seen.push(...batch);
          return batch.map((d) => ({
            deliveryId: d.id,
            action: "ack" as const,
          }));
        }, controller.signal);
        try {
          await new Promise((resolve) => setTimeout(resolve, 30));
          expect(seen).toEqual([]);
        } finally {
          controller.abort();
          await running;
        }
      }
    });
    it("serves other messages and aborts when one handler repeatedly throws", async () => {
      const q = await factory();
      if (q.capabilities.delivery === "push" || options.skip?.pull) return;
      if (!q.pull) throw new Error("Missing pull source");
      const controller = new AbortController();
      const seen: string[] = [];
      const running = q.pull.run(async (batch) => {
        const first = batch[0];
        if (!first) return [];
        seen.push(first.message.key);
        if (first.message.key === "bad") throw new Error("failure");
        return batch.map((d) => ({ deliveryId: d.id, action: "ack" as const }));
      }, controller.signal);
      try {
        await q.producer.send("contract", [
          { key: "bad", body: null },
          { key: "good", body: null },
        ]);
        await vi.waitFor(() => expect(seen).toContain("good"), {
          timeout: 1000,
        });
      } finally {
        controller.abort();
        await running;
      }
    });
    it("preserves distinct topics through pull delivery", async () => {
      const q = await factory();
      if (q.capabilities.delivery === "push" || options.skip?.pull) return;
      if (!q.pull) throw new Error("Missing pull source");
      const seen: Delivery[] = [];
      const controller = new AbortController();
      const running = q.pull.run(async (batch) => {
        seen.push(...batch);
        return batch.map((d) => ({ deliveryId: d.id, action: "ack" as const }));
      }, controller.signal);
      try {
        await q.producer.send("ingest", [{ key: "one", body: 1 }]);
        await q.producer.send("archive.project", [{ key: "two", body: 2 }]);
        await vi.waitFor(() => expect(seen).toHaveLength(2));
        expect(
          Object.fromEntries(seen.map((d) => [d.message.key, d.topic])),
        ).toEqual({ one: "ingest", two: "archive.project" });
      } finally {
        controller.abort();
        await running;
      }
    });
    it("preserves distinct topics through push delivery", async () => {
      const q = await factory();
      if (q.capabilities.delivery === "pull" || options.skip?.push) return;
      if (!q.push || !options.deliverPush)
        throw new Error("Push contract needs a platform delivery driver");
      await q.producer.send("ingest", [{ key: "one", body: 1 }]);
      await q.producer.send("archive.project", [{ key: "two", body: 2 }]);
      const seen: Delivery[] = [];
      const handler = async (batch: Delivery[]) => {
        seen.push(...batch);
        return batch.map((d) => ({ deliveryId: d.id, action: "ack" as const }));
      };
      await options.deliverPush(q, handler);
      await options.deliverPush(q, handler);
      expect(
        Object.fromEntries(seen.map((d) => [d.message.key, d.topic])),
      ).toEqual({ one: "ingest", two: "archive.project" });
    });
    it("honors producer delay when supported", async () => {
      const q = await factory();
      if (
        !q.capabilities.delay ||
        q.capabilities.delivery === "push" ||
        options.skip?.delay ||
        options.skip?.pull
      )
        return;
      if (!q.pull || (!options.advance && !options.realTimeDelay))
        throw new Error("Delay test needs pull and a controllable clock");
      const seen: Message[] = [];
      const controller = new AbortController();
      const running = q.pull.run(async (batch) => {
        seen.push(...batch.map((d) => d.message));
        return batch.map((d) => ({ deliveryId: d.id, action: "ack" as const }));
      }, controller.signal);
      try {
        await q.producer.send("contract", [{ key: "delayed", body: null }], {
          delaySec: options.advance ? 10 : 2,
        });
        await new Promise((resolve) => setTimeout(resolve, 30));
        expect(seen).toHaveLength(0);
        await options.advance?.(10000);
        await vi.waitFor(() => expect(seen).toHaveLength(1), {
          timeout: options.advance ? 1000 : 15000,
        });
      } finally {
        controller.abort();
        await running;
      }
    });
    it("redelivers handler failures and respects retry delay", async () => {
      const q = await factory();
      if (q.capabilities.delivery === "push" || options.skip?.pull) return;
      if (!q.pull) throw new Error("Missing pull source");
      const seen: Delivery[] = [];
      const controller = new AbortController();
      const running = q.pull.run(async (batch) => {
        seen.push(...batch);
        if (seen.length === 1) throw new Error("transient failure");
        return batch.map((d) => ({
          deliveryId: d.id,
          action:
            seen.length === 2 && q.capabilities.delay && !options.skip?.delay
              ? ("retry" as const)
              : ("ack" as const),
          ...(seen.length === 2 && q.capabilities.delay && !options.skip?.delay
            ? { delaySec: options.advance ? 10 : 2 }
            : {}),
        }));
      }, controller.signal);
      try {
        await q.producer.send("contract", [{ key: "failure", body: null }]);
        await vi.waitFor(() => expect(seen.length).toBeGreaterThanOrEqual(2));
        expect(seen[1]?.attempt).toBeGreaterThan(seen[0]?.attempt ?? 0);
        if (q.capabilities.delay && !options.skip?.delay) {
          if (!options.advance && !options.realTimeDelay)
            throw new Error("Retry delay test needs a controllable clock");
          await new Promise((resolve) => setTimeout(resolve, 30));
          expect(seen).toHaveLength(2);
          await options.advance?.(10000);
          await vi.waitFor(() => expect(seen).toHaveLength(3), {
            timeout: options.advance ? 1000 : 15000,
          });
        }
      } finally {
        controller.abort();
        await running;
      }
    });
    it("shares one subscription between competing consumers without duplicating acknowledged messages", async () => {
      const q = await factory();
      if (q.capabilities.delivery === "push" || options.skip?.pull) return;
      if (!q.pull) throw new Error("Missing pull source");
      const controller = new AbortController();
      const seen: string[] = [];
      const handler = async (batch: Delivery[]) => {
        await new Promise((resolve) => setTimeout(resolve, 2));
        seen.push(...batch.map((d) => d.message.key));
        return batch.map((d) => ({ deliveryId: d.id, action: "ack" as const }));
      };
      const one = q.pull.run(handler, controller.signal),
        two = q.pull.run(handler, controller.signal);
      const keys = Array.from({ length: 20 }, (_, i) => `m${i}`);
      try {
        await q.producer.send(
          "contract",
          keys.map((key) => ({ key, body: null })),
        );
        await vi.waitFor(() => expect(seen).toHaveLength(keys.length), {
          timeout: 5000,
        });
        // Nothing is redelivered after its acknowledgement.
        await new Promise((resolve) => setTimeout(resolve, 100));
        expect([...seen].sort()).toEqual([...keys].sort());
      } finally {
        controller.abort();
        await Promise.all([one, two]);
      }
    });
    it("drains cleanly on abort: the running handler's result is applied and nothing is redelivered", async () => {
      const q = await factory();
      if (q.capabilities.delivery === "push" || options.skip?.pull) return;
      if (!q.pull) throw new Error("Missing pull source");
      const idle = new AbortController();
      idle.abort();
      await q.pull.run(async () => [], idle.signal);
      const controller = new AbortController();
      let release: (() => void) | undefined;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const seen: Delivery[] = [];
      const handler = async (batch: Delivery[]) => {
        seen.push(...batch);
        await gate;
        return batch.map((d) => ({ deliveryId: d.id, action: "ack" as const }));
      };
      await q.producer.send("contract", [{ key: "drain", body: null }]);
      const running = q.pull.run(handler, controller.signal);
      let finished = false;
      void running.then(() => {
        finished = true;
      });
      try {
        await vi.waitFor(() => expect(seen).toHaveLength(1));
        controller.abort();
        await new Promise((resolve) => setTimeout(resolve, 50));
        // The handler is still running: the run has not abandoned it yet.
        expect(finished).toBe(false);
        release?.();
        await running;
      } finally {
        release?.();
        controller.abort();
        await running;
      }
      // A new consumer sees nothing: the abort did not lose the acknowledgement.
      const again = new AbortController();
      const later: Delivery[] = [];
      const second = q.pull.run(async (batch) => {
        later.push(...batch);
        return batch.map((d) => ({ deliveryId: d.id, action: "ack" as const }));
      }, again.signal);
      try {
        await new Promise((resolve) => setTimeout(resolve, 300));
        expect(later).toEqual([]);
      } finally {
        again.abort();
        await second;
      }
    });
    it(
      "redelivers an unacknowledged delivery after its lease lapses",
      async () => {
        const q = await factory();
        const lapse = options.redeliversAfterLapse;
        if (!lapse || q.capabilities.delivery === "push" || options.skip?.pull)
          return;
        if (!q.pull) throw new Error("Missing pull source");
        const stuck = new AbortController();
        const first: Delivery[] = [];
        const hung = q.pull.run(async (batch) => {
          first.push(...batch);
          // Never answers, as a consumer that stopped responding.
          return new Promise<never>(() => {});
        }, stuck.signal);
        await q.producer.send("contract", [{ key: "lapse", body: 1 }]);
        await vi.waitFor(() => expect(first).toHaveLength(1));
        stuck.abort();
        await hung;
        const live = new AbortController();
        const second: Delivery[] = [];
        const running = q.pull.run(async (batch) => {
          second.push(...batch);
          return batch.map((d) => ({
            deliveryId: d.id,
            action: "ack" as const,
          }));
        }, live.signal);
        try {
          await vi.waitFor(() => expect(second).toHaveLength(1), {
            timeout: lapse.timeoutMs,
          });
          expect(second[0]?.message).toEqual(first[0]?.message);
          expect(second[0]?.attempt).toBe((first[0]?.attempt ?? 0) + 1);
        } finally {
          live.abort();
          await running;
        }
      },
      (options.redeliversAfterLapse?.timeoutMs ?? 0) + 10000,
    );
    it("supports retry and acknowledgement through push delivery", async () => {
      const q = await factory();
      if (q.capabilities.delivery === "pull" || options.skip?.push) return;
      if (!q.push || !options.deliverPush)
        throw new Error("Push contract needs a platform delivery driver");
      await q.producer.send("contract", [{ key: "push", body: 1 }]);
      const seen: Delivery[] = [];
      const handler = async (batch: Delivery[]) => {
        seen.push(...batch);
        return batch.map((d) => ({
          deliveryId: d.id,
          action: d.attempt === 1 ? ("retry" as const) : ("ack" as const),
        }));
      };
      await options.deliverPush(q, handler);
      await options.deliverPush(q, handler);
      expect(seen).toHaveLength(2);
      expect(seen[1]?.message).toEqual(seen[0]?.message);
      expect(seen[1]?.attempt).toBeGreaterThan(seen[0]?.attempt ?? 0);
      await options.deliverPush(q, handler);
      expect(seen).toHaveLength(2);
    });
  });
}

export interface BlobContractOptions extends ContractOptions {
  /** Put valid test keys under this allowed prefix when the adapter restricts its key space. */
  keyPrefix?: string;
  /**
   * The service rejects object keys outside a small ASCII set (Supabase Storage: no non-ASCII
   * characters, `%`, `~` or `#`), so the case that orders non-ASCII keys cannot run. errtraq's own
   * keys are ASCII; the keys it builds avoid `%` too (see `timestampKeySegment`).
   */
  asciiKeysOnly?: boolean;
}
export function blobStoreContract(
  factory: Factory<BlobStore>,
  options: BlobContractOptions = {},
): void {
  const key = (suffix: string) => `${options.keyPrefix ?? ""}${suffix}`;
  describe("BlobStore contract", () => {
    it("rejects nonportable object keys on every key operation", async () => {
      const b = await factory();
      for (const key of [
        "",
        ".",
        "a/../b",
        "a/./b",
        "a\u0001b",
        "é".repeat(513),
      ]) {
        for (const action of [
          () => b.put(key, new Uint8Array()),
          () => b.get(key),
          () => b.head(key),
          () => b.delete(key),
          ...(b.presign
            ? [() => b.presign?.(key, { method: "GET", expiresInSec: 60 })]
            : []),
        ])
          await expect(action()).rejects.toBeInstanceOf(BlobInvalidKeyError);
      }
    });
    it("stores byte arrays and streams, reports metadata, and deletes idempotently", async () => {
      const b = await factory();
      const first = new TextEncoder().encode("first");
      const second = new TextEncoder().encode("second");
      await b.put(key("p/a"), first, {
        contentType: "text/plain",
        size: first.length,
      });
      await b.put(key("p/b"), stream(second), { size: second.length });
      // A service may append parameters to the stored type (Supabase Storage adds `; charset=UTF-8`).
      const head = await b.head(key("p/a"));
      expect(head).toMatchObject({ size: 5 });
      expect(head?.contentType?.split(";")[0]?.trim()).toBe("text/plain");
      const one = await b.get(key("p/a")),
        two = await b.get(key("p/b"));
      if (!one || !two) throw new Error("Missing blob");
      expect(await bytes(one)).toEqual(first);
      expect(await bytes(two)).toEqual(second);
      await b.delete(key("p/a"));
      await b.delete(key("p/a"));
      expect(await b.get(key("p/a"))).toBeNull();
      expect(await b.head(key("p/a"))).toBeNull();
      expect(await b.get(key("missing"))).toBeNull();
    });
    it("overwrites an existing blob and its metadata", async () => {
      const b = await factory();
      await b.put(key("key"), new TextEncoder().encode("old"), {
        contentType: "text/plain",
      });
      const replacement = new TextEncoder().encode("new value");
      await b.put(key("key"), replacement, {
        contentType: "application/json",
        size: replacement.length,
      });
      expect(await b.head(key("key"))).toMatchObject({
        size: replacement.length,
        contentType: "application/json",
      });
      const body = await b.get(key("key"));
      if (!body) throw new Error("Missing blob");
      expect(await bytes(body)).toEqual(replacement);
    });
    it("reads byte ranges", async () => {
      const b = await factory();
      await b.put(key("range"), new TextEncoder().encode("abcdef"));
      const part = await b.get(key("range"), {
        range: { offset: 2, length: 3 },
      });
      if (!part) throw new Error("Missing blob");
      expect(new TextDecoder().decode(await bytes(part))).toBe("cde");
      const tail = await b.get(key("range"), { range: { offset: 4 } });
      if (!tail) throw new Error("Missing blob");
      expect(new TextDecoder().decode(await bytes(tail))).toBe("ef");
    });
    it.skipIf(options.asciiKeysOnly)(
      "orders non-ASCII keys by UTF-8 bytes",
      async () => {
        const b = await factory();
        for (const suffix of ["p/😀", "p/～", "p/a"])
          await b.put(key(suffix), new Uint8Array());
        const rows = await collect((cursor) => b.list(key("p/"), cursor, 1));
        expect(rows).toEqual(["p/a", "p/～", "p/😀"].map(key));
      },
    );
    it("rejects malformed cursors and invalid limits", async () => {
      const b = await factory();
      await expect(
        b.list(key("p/"), "abc" as Cursor, 1),
      ).rejects.toBeInstanceOf(InvalidCursorError);
      for (const limit of [0, -1, 1.5, 10001])
        await expect(
          b.list(key("p/"), undefined, limit),
        ).rejects.toBeInstanceOf(InvalidCursorError);
    });
    it("lists a prefix across all pages without duplicates", async () => {
      const b = await factory();
      for (const suffix of ["p/3", "p/1", "p/2", "p/4", "other"])
        await b.put(key(suffix), new Uint8Array());
      const firstPage = await b.list(key("p/"), undefined, 2);
      expect(firstPage.items.length).toBeLessThanOrEqual(2);
      expect(firstPage.nextCursor).not.toBeNull();
      const keys = await collect((cursor) => b.list(key("p/"), cursor, 2));
      expect(keys).toEqual(["p/1", "p/2", "p/3", "p/4"].map(key));
    });
  });
}

export function kvContract(
  factory: Factory<KV>,
  options: ContractOptions = {},
): void {
  describe("KV contract", () => {
    it("stores, replaces, retrieves and deletes values", async () => {
      const kv = await factory();
      expect(await kv.get("k")).toBeNull();
      await kv.put("k", "one");
      await kv.put("k", "two");
      expect(await kv.get("k")).toBe("two");
      await kv.delete("k");
      await kv.delete("k");
      expect(await kv.get("k")).toBeNull();
    });
    it("atomically increments in parallel", async () => {
      const kv = await factory();
      const n = options.parallelIncrements ?? 50;
      const results = await Promise.all(
        Array.from({ length: n }, () => kv.increment("counter", 1)),
      );
      expect(new Set(results).size).toBe(n);
      expect(await kv.get("counter")).toBe(String(n));
      expect(await kv.increment("counter", -2)).toBe(n - 2);
    });
    it("rejects non-decimal counter contents", async () => {
      const kv = await factory();
      for (const value of ["", " 5 ", "0x10", "1.5", "9007199254740993"]) {
        await kv.put("counter", value);
        await expect(kv.increment("counter", 1)).rejects.toBeInstanceOf(
          InvalidCounterError,
        );
        expect(await kv.get("counter")).toBe(value);
      }
    });
    it("expires values at TTL without affecting permanent values", async () => {
      if (options.skip?.ttl) return;
      if (!options.advance)
        throw new Error("TTL contract needs a controllable clock");
      const kv = await factory();
      await kv.put("expiring", "v", { ttlSec: 10 });
      await kv.put("permanent", "p");
      await options.advance(9999);
      expect(await kv.get("expiring")).toBe("v");
      await options.advance(1);
      expect(await kv.get("expiring")).toBeNull();
      expect(await kv.get("permanent")).toBe("p");
    });
    it("keeps a live counter's original expiry on increment (a fixed window)", async () => {
      if (options.skip?.ttl) return;
      if (!options.advance)
        throw new Error("TTL contract needs a controllable clock");
      const kv = await factory();
      expect(await kv.increment("window", 1, { ttlSec: 10 })).toBe(1);
      await options.advance(6000);
      // A later increment, even with its own ttlSec, neither extends nor resets the expiry.
      expect(await kv.increment("window", 1, { ttlSec: 10 })).toBe(2);
      await options.advance(3999);
      expect(await kv.get("window")).toBe("2");
      await options.advance(1);
      expect(await kv.get("window")).toBeNull();
      // The next increment creates a fresh counter with a fresh window.
      expect(await kv.increment("window", 1, { ttlSec: 10 })).toBe(1);
    });
    it("clears an existing expiry when put has no ttlSec", async () => {
      if (options.skip?.ttl) return;
      if (!options.advance)
        throw new Error("TTL contract needs a controllable clock");
      const kv = await factory();
      await kv.put("k", "temporary", { ttlSec: 10 });
      await kv.put("k", "permanent");
      await options.advance(60_000);
      expect(await kv.get("k")).toBe("permanent");
    });
    it("putIf writes when the current value matches and refuses when it differs", async () => {
      const kv = await factory();
      await kv.put("k", "one");
      expect(await kv.putIf("k", "one", "two")).toBe(true);
      expect(await kv.get("k")).toBe("two");
      expect(await kv.putIf("k", "one", "three")).toBe(false);
      expect(await kv.get("k")).toBe("two");
      expect(await kv.putIf("k", "TWO", "three")).toBe(false);
      expect(await kv.putIf("k", "", "three")).toBe(false);
      expect(await kv.get("k")).toBe("two");
    });
    it("putIf with a null expectation creates an absent key and refuses a present one", async () => {
      const kv = await factory();
      expect(await kv.putIf("k", null, "one")).toBe(true);
      expect(await kv.get("k")).toBe("one");
      expect(await kv.putIf("k", null, "two")).toBe(false);
      expect(await kv.get("k")).toBe("one");
      // The empty string is a value, not absence.
      expect(await kv.putIf("empty", null, "")).toBe(true);
      expect(await kv.putIf("empty", null, "x")).toBe(false);
      expect(await kv.get("empty")).toBe("");
      await kv.delete("k");
      expect(await kv.putIf("k", "one", "two")).toBe(false);
      expect(await kv.get("k")).toBeNull();
      expect(await kv.putIf("k", null, "three")).toBe(true);
    });
    it("putIf compares a counter by its decimal text", async () => {
      const kv = await factory();
      await kv.increment("counter", 5);
      expect(await kv.putIf("counter", "5", "text")).toBe(true);
      expect(await kv.get("counter")).toBe("text");
    });
    it("lets exactly one concurrent putIf from the same expectation win", async () => {
      const kv = await factory();
      const n = options.parallelIncrements ?? 20;
      const fromAbsent = await Promise.all(
        Array.from({ length: n }, (_, i) => kv.putIf("race", null, `w${i}`)),
      );
      expect(fromAbsent.filter(Boolean)).toHaveLength(1);
      const winner = fromAbsent.indexOf(true);
      expect(await kv.get("race")).toBe(`w${winner}`);
      const fromValue = await Promise.all(
        Array.from({ length: n }, (_, i) =>
          kv.putIf("race", `w${winner}`, `x${i}`),
        ),
      );
      expect(fromValue.filter(Boolean)).toHaveLength(1);
      expect(await kv.get("race")).toBe(`x${fromValue.indexOf(true)}`);
    });
    it("putIf treats an expired key as absent and honours the written TTL", async () => {
      if (options.skip?.ttl) return;
      if (!options.advance)
        throw new Error("TTL contract needs a controllable clock");
      const kv = await factory();
      await kv.put("k", "old", { ttlSec: 10 });
      expect(await kv.putIf("k", null, "refused")).toBe(false);
      expect(await kv.putIf("k", "old", "fresh", { ttlSec: 10 })).toBe(true);
      await options.advance(9999);
      expect(await kv.get("k")).toBe("fresh");
      await options.advance(1);
      expect(await kv.get("k")).toBeNull();
      // An expired value neither matches its own text nor refuses a null expectation.
      await kv.put("e", "old", { ttlSec: 10 });
      await options.advance(10_000);
      expect(await kv.putIf("e", "old", "x")).toBe(false);
      expect(await kv.putIf("e", null, "new")).toBe(true);
      expect(await kv.get("e")).toBe("new");
      // The write replaces the expiry: no ttlSec makes the key permanent.
      await kv.put("p", "a", { ttlSec: 10 });
      expect(await kv.putIf("p", "a", "b")).toBe(true);
      await options.advance(60_000);
      expect(await kv.get("p")).toBe("b");
    });
  });
}

export interface ArchiveContractOptions extends ContractOptions {
  /** The deletion mode the implementation declares and exercises. */
  rowDelete: ArchiveStore["capabilities"]["rowDelete"];
  /**
   * Run the erasure cases (`deleteWhere`, `hardErase`, `expireSnapshots`). An engine that has not
   * implemented them yet passes `false`; the cases are skipped, not weakened.
   */
  erasure?: boolean;
  /**
   * What `hardErase` can do. `supported` (default): it physically removes the masked rows' files.
   * `awaits-maintenance` (an Iceberg v3 table on an engine that cannot rewrite one): it rejects
   * with `UnsupportedQueryError` while the files are still referenced and the rows are only
   * masked. The cases then assert that honest rejection instead of a physical removal.
   */
  hardErase?: "supported" | "awaits-maintenance";
  /**
   * Cases this store cannot serve yet: the exact case title mapped to the reason. Each is
   * registered as a skipped test titled `<case> (pending: <reason>)`, so vitest lists it as
   * skipped and it never passes silently. A title that matches no case throws while the suite
   * is collected, so a renamed or removed case cannot leave a stale entry behind.
   */
  pending?: Readonly<Record<string, string>>;
  /**
   * Decode everything the store keeps (data files, delete files, manifests, metadata) and return
   * where `needle` still appears, one entry per place; empty when nothing holds it. Required for
   * the physical-removal case, which runs unconditionally on the fake and opt-in on real engines.
   */
  scan?: (store: ArchiveStore, needle: string) => Promise<string[]>;
}

/**
 * The reduced selector a contract case sends. Engines under test store the identity reduction for
 * these columns (the HMAC reducer is M4k), so a reduced key carries the plain value as its digest.
 */
const reducedEmail = (email: string): ArchiveErasureSelector => ({
  kind: "reduced",
  keys: [{ field: "email", version: "identity", digest: email }],
});

/** Throws when a pending entry names no registered case (a stale or misspelled title). */
export function assertPendingKnown(
  known: ReadonlySet<string>,
  pending: Readonly<Record<string, string>>,
): void {
  const unknown = Object.keys(pending).filter((name) => !known.has(name));
  if (unknown.length > 0)
    throw new Error(
      `archiveStoreContract: pending names no case: ${unknown.map((n) => JSON.stringify(n)).join(", ")}`,
    );
}

export function archiveStoreContract(
  factory: Factory<ArchiveStore>,
  options: ArchiveContractOptions,
): void {
  describe("ArchiveStore contract", () => {
    const batch = {
      batchId: "batch",
      dayRange: [day, day] as [Day, Day],
      rows: [
        event("b", 2, { user: { email: "subject@example.org" } }),
        event("a", 2, { user: { email: "subject@example.org" } }),
        event("c", 3, { issueId: "other-issue" as IssueId }),
        event("d", 4),
      ],
    };
    async function setup() {
      return factory();
    }
    const known = new Set<string>();
    const pending = options.pending ?? {};
    /** A case, or a visible skip when the store declared it pending (or `skip` is set). */
    const kaseIf =
      (skip: boolean) => (name: string, run: () => Promise<void>) => {
        known.add(name);
        const reason = pending[name];
        if (reason !== undefined) it.skip(`${name} (pending: ${reason})`, run);
        else if (skip) it.skip(name, run);
        else it(name, run);
      };
    const kase = kaseIf(false);
    kase("probes and safely repeats the same append", async () => {
      const a = await setup();
      expect(await a.hasBatch("unknown", batch.dayRange)).toBe(false);
      expect(await a.hasBatch(batch.batchId, batch.dayRange)).toBe(false);
      const [first, concurrent] = await Promise.all([
        a.append(batch),
        a.append(batch),
      ]);
      expect(concurrent).toEqual(first);
      expect(first.rowCount).toBe(4);
      expect(await a.hasBatch(batch.batchId, batch.dayRange)).toBe(true);
      expect(await a.append(batch)).toEqual(first);
      expect(
        (
          await collectEvents((after) =>
            a.query({ projectId: project, limit: 2, after, order: "asc" }),
          )
        ).map((e) => e.eventId),
      ).toEqual(["a", "b", "c", "d"]);
      expect(
        (
          await collectEvents((after) =>
            a.query({ projectId: project, after, limit: 2 }),
          )
        ).map((e) => e.eventId),
      ).toEqual(["d", "c", "b", "a"]);
    });
    kase(
      "filters issue and half-open time ranges and isolates projects",
      async () => {
        const a = await setup();
        await a.append(batch);
        await a.append({
          batchId: "other",
          dayRange: [day, day],
          rows: [event("foreign", 2, { projectId: otherProject })],
        });
        const rows = await collectEvents((after) =>
          a.query({
            projectId: project,
            issueId,
            from: t(2),
            to: t(4),
            limit: 1,
            after,
            order: "asc",
          }),
        );
        expect(rows.map((e) => e.eventId)).toEqual(["a", "b"]);
        expect(
          (await a.query({ projectId: otherProject, limit: 2 })).items.map(
            (e) => e.eventId,
          ),
        ).toEqual(["foreign"]);
        expect(await a.getEvent(project, "foreign" as EventId)).toBeNull();
        expect(await a.getEvent(otherProject, "b" as EventId)).toBeNull();
        expect(await a.getEvent(project, "b" as EventId, t(2))).toMatchObject({
          eventId: "b",
        });
      },
    );

    const at = (iso: string): Timestamp => iso as Timestamp;
    const days = (a: string, b: string): [Day, Day] => [a as Day, b as Day];
    kase("rejects an empty batch and appends nothing", async () => {
      const a = await setup();
      await expect(
        a.append({ batchId: "empty", dayRange: batch.dayRange, rows: [] }),
      ).rejects.toThrow();
      expect(await a.hasBatch("empty", batch.dayRange)).toBe(false);
      expect(await a.query({ projectId: project })).toEqual({
        items: [],
        hasMore: false,
        nextCursor: null,
      });
      expect((await a.append(batch)).rowCount).toBe(4);
    });
    kase(
      "lists the event ids of one batch, pruned by day range and scoped by project",
      async () => {
        const a = await factory();
        const rows = [
          event("d1", 1, { receivedAt: at("2024-03-01T10:00:00.000Z") }),
          event("d2", 1, { receivedAt: at("2024-03-02T10:00:00.000Z") }),
          event("x1", 1, {
            projectId: otherProject,
            receivedAt: at("2024-03-02T11:00:00.000Z"),
          }),
        ];
        await a.append({
          batchId: "ids",
          dayRange: days("2024-03-01", "2024-03-02"),
          rows,
        });
        await a.append({
          batchId: "ids-other",
          dayRange: days("2024-03-01", "2024-03-01"),
          rows: [
            event("o1", 1, { receivedAt: at("2024-03-01T12:00:00.000Z") }),
          ],
        });
        const ids = async (p: ProjectId, b: string, r: [Day, Day]) =>
          [...(await a.batchEventIds(p, b, r))].sort();
        expect(
          await ids(project, "ids", days("2024-03-01", "2024-03-02")),
        ).toEqual(["d1", "d2"]);
        expect(
          await ids(otherProject, "ids", days("2024-03-01", "2024-03-02")),
        ).toEqual(["x1"]);
        expect(
          await ids(project, "ids", days("2024-03-02", "2024-03-02")),
        ).toEqual(["d2"]);
        expect(
          await ids(project, "ids-other", days("2024-03-01", "2024-03-01")),
        ).toEqual(["o1"]);
        expect(
          await ids(project, "unknown", days("2024-03-01", "2024-03-02")),
        ).toEqual([]);
        expect(
          await ids(project, "ids", days("2024-04-01", "2024-04-02")),
        ).toEqual([]);
        // the same list after a repeated append
        await a.append({
          batchId: "ids",
          dayRange: days("2024-03-01", "2024-03-02"),
          rows,
        });
        expect(
          await ids(project, "ids", days("2024-03-01", "2024-03-02")),
        ).toEqual(["d1", "d2"]);
      },
    );
    kase(
      "deletes one project's rows older than a cutoff (exclusive) and is idempotent",
      async () => {
        const a = await factory();
        await a.append({
          batchId: "retention",
          dayRange: days("2024-03-01", "2024-03-03"),
          rows: [
            event("old1", 1, { receivedAt: at("2024-03-01T10:00:00.000Z") }),
            event("old2", 1, { receivedAt: at("2024-03-02T10:00:00.000Z") }),
            event("edge", 1, { receivedAt: at("2024-03-03T00:00:00.000Z") }),
            event("new", 1, { receivedAt: at("2024-03-03T10:00:00.000Z") }),
            event("foreign", 1, {
              projectId: otherProject,
              receivedAt: at("2024-03-01T10:00:00.000Z"),
            }),
          ],
        });
        const cutoff = at("2024-03-03T00:00:00.000Z");
        expect(await a.deleteOlderThan(project, cutoff)).toEqual({
          rowsDeleted: 2,
        });
        expect(await a.deleteOlderThan(project, cutoff)).toEqual({
          rowsDeleted: 0,
        });
        const ids = async (p: ProjectId) =>
          (
            await collectEvents((after) =>
              a.query({ projectId: p, after, limit: 2, order: "asc" }),
            )
          ).map((e) => e.eventId);
        expect(await ids(project)).toEqual(["edge", "new"]);
        expect(await ids(otherProject)).toEqual(["foreign"]);
        expect(await a.getEvent(project, "old1" as EventId)).toBeNull();
        expect(
          await a.deleteOlderThan(project, at("2023-01-01T00:00:00.000Z")),
        ).toEqual({ rowsDeleted: 0 });
      },
    );
    kase("deletes every row of one project and is idempotent", async () => {
      const a = await factory();
      await a.append({
        batchId: "project-delete",
        dayRange: days("2024-03-01", "2024-03-02"),
        rows: [
          event("p1", 1, { receivedAt: at("2024-03-01T10:00:00.000Z") }),
          event("p2", 1, { receivedAt: at("2024-03-02T10:00:00.000Z") }),
          event("q1", 1, {
            projectId: otherProject,
            receivedAt: at("2024-03-02T11:00:00.000Z"),
          }),
        ],
      });
      expect(await a.deleteProject(project)).toEqual({ rowsDeleted: 2 });
      expect(await a.deleteProject(project)).toEqual({ rowsDeleted: 0 });
      expect(await a.query({ projectId: project })).toMatchObject({
        items: [],
      });
      expect(
        (await a.query({ projectId: otherProject })).items.map(
          (e) => e.eventId,
        ),
      ).toEqual(["q1"]);
      expect(await a.getEvent(otherProject, "q1" as EventId)).not.toBeNull();
    });
    kase("scopes the batch probe by day range", async () => {
      const a = await factory();
      const rows = [
        event("d1", 1, { receivedAt: at("2024-03-01T10:00:00.000Z") }),
        event("d2", 1, { receivedAt: at("2024-03-02T10:00:00.000Z") }),
        event("d4", 1, { receivedAt: at("2024-03-04T23:59:59.999Z") }),
      ];
      const multi = {
        batchId: "multi",
        dayRange: days("2024-03-01", "2024-03-04"),
        rows,
      };
      expect((await a.append(multi)).rowCount).toBe(3);
      expect(await a.hasBatch("multi", multi.dayRange)).toBe(true);
      expect(await a.hasBatch("multi", days("2024-03-04", "2024-03-04"))).toBe(
        true,
      );
      expect(await a.hasBatch("multi", days("2024-03-02", "2024-03-03"))).toBe(
        true,
      );
      expect(await a.hasBatch("multi", days("2024-03-05", "2024-03-09"))).toBe(
        false,
      );
      expect(await a.hasBatch("multi", days("2024-02-01", "2024-02-29"))).toBe(
        false,
      );
      expect(await a.hasBatch("other-batch", multi.dayRange)).toBe(false);
      const spanning = await collectEvents((after) =>
        a.query({ projectId: project, after, limit: 1, order: "asc" }),
      );
      expect(spanning.map((e) => e.eventId)).toEqual(["d1", "d2", "d4"]);
      expect(
        await a.query({
          projectId: project,
          from: at("2024-03-02T00:00:00.000Z"),
          to: at("2024-03-03T00:00:00.000Z"),
        }),
      ).toMatchObject({ items: [{ eventId: "d2" }], hasMore: false });
    });
    kase(
      "treats a repeated append after later batches as a no-op",
      async () => {
        const a = await setup();
        const first = await a.append(batch);
        const later = {
          batchId: "later",
          dayRange: [day, day] as [Day, Day],
          rows: [event("e", 9), event("f", 10)],
        };
        const second = await a.append(later);
        expect(second.snapshotId).not.toBe(first.snapshotId);
        expect(await a.append(batch)).toEqual(first);
        expect(await a.append(later)).toEqual(second);
        expect(
          (
            await collectEvents((after) =>
              a.query({ projectId: project, after, limit: 3, order: "asc" }),
            )
          ).map((e) => e.eventId),
        ).toEqual(["a", "b", "c", "d", "e", "f"]);
      },
    );
    kase(
      "finds an event without a hint, and ignores the hint when it is right",
      async () => {
        const a = await setup();
        await a.append(batch);
        expect(await a.getEvent(project, "c" as EventId)).toMatchObject({
          eventId: "c",
          issueId: "other-issue",
          payload: { id: "c" },
        });
        expect(await a.getEvent(project, "c" as EventId, t(3))).toMatchObject({
          eventId: "c",
        });
        expect(await a.getEvent(project, "absent" as EventId)).toBeNull();
      },
    );
    kase("returns an empty final page with hasMore false", async () => {
      const a = await factory();
      for (const order of ["asc", "desc"] as const)
        expect(await a.query({ projectId: project, order, limit: 5 })).toEqual({
          items: [],
          hasMore: false,
          nextCursor: null,
        });
      const b = await setup();
      await b.append(batch);
      const none = await b.query({
        projectId: project,
        issueId: "no-such-issue" as IssueId,
        limit: 2,
      });
      expect(none.items).toEqual([]);
      expect(none.hasMore).toBe(false);
      const past = await b.query({
        projectId: project,
        after: { receivedAt: t(59), eventId: "zzz" as EventId },
        order: "asc",
        limit: 2,
      });
      expect(past.items).toEqual([]);
      expect(past.hasMore).toBe(false);
      const exact = await b.query({
        projectId: project,
        order: "asc",
        limit: 4,
      });
      expect(exact.items).toHaveLength(4);
      expect(exact.hasMore).toBe(false);
    });
    kase("orders equal receivedAt by eventId in both directions", async () => {
      const a = await factory();
      const ids = ["m", "b", "z", "a", "Z", "é"];
      await a.append({
        batchId: "tied",
        dayRange: [day, day],
        rows: ids.map((id) => event(id, 5)),
      });
      const asc = [...ids].sort((x, y) => (x < y ? -1 : x > y ? 1 : 0));
      for (const limit of [1, 2, 6]) {
        expect(
          (
            await collectEvents((after) =>
              a.query({ projectId: project, after, limit, order: "asc" }),
            )
          ).map((e) => e.eventId),
        ).toEqual(asc);
        expect(
          (
            await collectEvents((after) =>
              a.query({ projectId: project, after, limit }),
            )
          ).map((e) => e.eventId),
        ).toEqual([...asc].reverse());
      }
    });
    kase("declares the delete mode of the configuration", async () => {
      expect((await setup()).capabilities.rowDelete).toBe(options.rowDelete);
    });
    const erasure = options.erasure ?? true;
    kaseIf(!erasure)(
      "keeps deleteWhere inside its project and exercises the declared delete mode",
      async () => {
        const a = await setup();
        expect(a.capabilities.rowDelete).toBe(options.rowDelete);
        await a.append(batch);
        await a.append({
          batchId: "foreign",
          dayRange: [day, day],
          rows: [
            event("f1", 2, {
              projectId: otherProject,
              user: { email: "subject@example.org" },
            }),
          ],
        });
        const deleted = await a.deleteWhere({
          erasureId: "isolated" as ErasureId,
          projectId: project,
          selector: reducedEmail("subject@example.org"),
          before: t(10),
        });
        expect(deleted.rowsDeleted).toBe(2);
        expect(
          (await a.query({ projectId: otherProject })).items.map(
            (e) => e.eventId,
          ),
        ).toEqual(["f1"]);
        expect(await a.getEvent(otherProject, "f1" as EventId)).not.toBeNull();
        const none = await a.deleteWhere({
          erasureId: "nothing" as ErasureId,
          projectId: project,
          selector: reducedEmail("nobody@example.org"),
          before: t(10),
        });
        expect(none).toMatchObject({ rowsDeleted: 0, snapshotId: null });
        // repeating an erasure id does not delete or report differently
        expect(
          await a.deleteWhere({
            erasureId: "isolated" as ErasureId,
            projectId: project,
            selector: reducedEmail("subject@example.org"),
            before: t(10),
          }),
        ).toMatchObject({ rowsDeleted: 2 });
      },
    );
    kaseIf(!erasure)(
      "masks a reduced selector only up to its before bound",
      async () => {
        const a = await setup();
        await a.append({
          batchId: "bounded",
          dayRange: [day, day],
          rows: [
            event("early", 2, { user: { email: "bound@example.org" } }),
            event("late", 8, { user: { email: "bound@example.org" } }),
          ],
        });
        const deleted = await a.deleteWhere({
          erasureId: "bounded" as ErasureId,
          projectId: project,
          selector: reducedEmail("bound@example.org"),
          before: t(5),
        });
        expect(deleted.rowsDeleted).toBe(1);
        expect(await a.getEvent(project, "early" as EventId)).toBeNull();
        expect(await a.getEvent(project, "late" as EventId)).not.toBeNull();
      },
    );
    kaseIf(!erasure)(
      "masks rows of a field kept raw by its normalized value, and no digest stands in for it",
      async () => {
        const a = await setup();
        await a.append({
          batchId: "raw",
          dayRange: [day, day],
          rows: [
            // As ingested: spaces and an upper-case domain, which normalization removes.
            event("r1", 2, { user: { email: " Raw.Subject@Example.ORG " } }),
            // The local part is case-sensitive: another subject.
            event("r2", 3, { user: { email: "raw.subject@example.org" } }),
            event("r3", 4, { user: { email: "not an email" } }),
          ],
        });
        const deleted = await a.deleteWhere({
          erasureId: "raw" as ErasureId,
          projectId: project,
          // The HMAC digest of a reduced field never equals a raw row's plaintext.
          selector: {
            kind: "reduced",
            keys: [
              { field: "email", version: "hmac", digest: "0f".repeat(32) },
            ],
            raw: [
              {
                field: "email",
                value: normalizeSubjectValue(
                  "email",
                  "Raw.Subject@EXAMPLE.org",
                ),
              },
            ],
          },
          before: t(10),
        });
        expect(deleted.rowsDeleted).toBe(1);
        expect(await a.getEvent(project, "r1" as EventId)).toBeNull();
        expect(await a.getEvent(project, "r2" as EventId)).not.toBeNull();
        expect(await a.getEvent(project, "r3" as EventId)).not.toBeNull();
      },
    );
    const awaitsMaintenance = options.hardErase === "awaits-maintenance";
    for (const selector of [
      reducedEmail("subject@example.org"),
      { kind: "eventIds", eventIds: ["a" as EventId, "b" as EventId] },
    ] satisfies ArchiveErasureSelector[]) {
      kaseIf(!erasure)(
        `masks and hard-erases by ${selector.kind} while preserving other rows`,
        async () => {
          const a = await setup();
          await a.append(batch);
          const deleted = await a.deleteWhere({
            erasureId: "erasure" as ErasureId,
            projectId: project,
            selector,
            before: t(10),
          });
          expect(deleted.rowsDeleted).toBe(2);
          expect(deleted.files.length).toBeGreaterThan(0);
          expect(await a.getEvent(project, "a" as EventId)).toBeNull();
          expect(
            (
              await collectEvents((after) =>
                a.query({ projectId: project, after, limit: 1, order: "asc" }),
              )
            ).map((e) => e.eventId),
          ).toEqual(["c", "d"]);
          const erase = a.hardErase({
            erasureId: "erasure" as ErasureId,
            files: deleted.files,
          });
          if (awaitsMaintenance)
            await expect(erase).rejects.toBeInstanceOf(UnsupportedQueryError);
          else await erase;
          await a.expireSnapshots(t(5));
          expect(
            (
              await collectEvents((after) =>
                a.query({ projectId: project, after, limit: 1, order: "asc" }),
              )
            ).map((e) => e.eventId),
          ).toEqual(["c", "d"]);
          expect(await a.getEvent(project, "b" as EventId)).toBeNull();
        },
      );
    }
    kaseIf(!erasure || !options.scan)(
      "is masked at once and holds no trace of the subject after hardErase and expireSnapshots",
      async () => {
        const scan = options.scan;
        if (!scan) return;
        const subject = "subject@example.org";
        const a = await setup();
        await a.append(batch);
        // the scan must be able to see the value before the erasure, or it proves nothing
        expect((await scan(a, subject)).length).toBeGreaterThan(0);
        const deleted = await a.deleteWhere({
          erasureId: "physical" as ErasureId,
          projectId: project,
          selector: reducedEmail(subject),
          before: t(10),
        });
        expect(deleted.rowsDeleted).toBe(2);
        // masked immediately, whatever the engine does about the bytes
        expect(await a.getEvent(project, "a" as EventId)).toBeNull();
        expect(await a.getEvent(project, "b" as EventId)).toBeNull();
        const erase = a.hardErase({
          erasureId: "physical" as ErasureId,
          files: deleted.files,
        });
        if (awaitsMaintenance) {
          await expect(erase).rejects.toBeInstanceOf(UnsupportedQueryError);
          await a.expireSnapshots(new Date().toISOString() as Timestamp);
          // the data file still holds the rows until maintenance rewrites it
          expect((await scan(a, subject)).length).toBeGreaterThan(0);
        } else {
          await erase;
          await a.expireSnapshots(new Date().toISOString() as Timestamp);
          expect(await scan(a, subject)).toEqual([]);
        }
        expect(
          (
            await collectEvents((after) =>
              a.query({ projectId: project, after, limit: 2, order: "asc" }),
            )
          ).map((e) => e.eventId),
        ).toEqual(["c", "d"]);
      },
    );
    assertPendingKnown(known, pending);
  });
}

/**
 * The `SubjectIndex` contract (SUBJECT_INDEX_DESIGN.md): idempotent append, exact reduced-key
 * lookup with paging and a cutoff, logical removal that outlives a retried append, project
 * isolation. Implementations may add stronger lease checks of their own.
 */
export function subjectIndexContract(
  name: string,
  factory: Factory<SubjectIndex>,
): void {
  const key = (
    field: ReducedSubjectKey["field"],
    digest: string,
    version = "n1.p1",
  ): ReducedSubjectKey => ({ field, version, digest });
  const email = key("email", "d-email");
  const entry = (
    id: string,
    time: number,
    subject: ReducedSubjectKey = email,
    projectId = project,
  ): SubjectEntry => ({
    projectId,
    subject,
    issueId,
    eventId: id as EventId,
    receivedAt: t(time),
  });
  const ref = (id: string, time: number, projectId = project) => ({
    projectId,
    issueId,
    eventId: id as EventId,
    receivedAt: t(time),
  });
  const lease = (projectId: ProjectId): ProjectLeaseToken => ({
    projectId,
    owner: "contract",
    version: 1,
    until: t(59),
  });
  const ids = async (
    index: SubjectIndex,
    keys: readonly ReducedSubjectKey[],
    before: Timestamp,
    limit = 100,
    projectId = project,
  ) =>
    (
      await collect((cursor) =>
        index.lookup(projectId, keys, before, { cursor, limit }),
      )
    ).map((r) => r.eventId);
  describe(`${name} SubjectIndex contract`, () => {
    it("looks up by exact key up to an inclusive cutoff, ascending", async () => {
      const index = await factory();
      await index.append(
        [
          entry("c", 3),
          entry("a", 1),
          entry("b", 2),
          entry("late", 9),
          entry("other", 2, key("email", "d-other")),
          entry("version", 2, key("email", "d-email", "n1.p2")),
          entry("field", 2, key("userId", "d-email")),
        ],
        ["d1"],
      );
      expect(await ids(index, [email], t(3))).toEqual(["a", "b", "c"]);
      expect(await ids(index, [email], t(2))).toEqual(["a", "b"]);
      expect(await ids(index, [email], t(0))).toEqual([]);
      const page = await index.lookup(project, [email], t(3), {});
      expect(page.items[0]).toEqual(ref("a", 1));
      // Every active version of the same subject is asked for together.
      expect(
        await ids(index, [email, key("email", "d-email", "n1.p2")], t(3)),
      ).toEqual(["a", "b", "version", "c"]);
    });
    it("is idempotent per logical entry however deliveries are regrouped", async () => {
      const index = await factory();
      await index.append([entry("a", 1), entry("b", 2)], ["d1", "d2"]);
      await index.append([entry("a", 1)], ["d1"]);
      await index.append([entry("b", 2), entry("a", 1)], ["d2", "d9"]);
      await index.append([], []);
      expect(await ids(index, [email], t(9))).toEqual(["a", "b"]);
    });
    it("reports an event once across fields and versions", async () => {
      const index = await factory();
      const user = key("userId", "d-user");
      await index.append([entry("a", 1), entry("a", 1, user)], ["d1"]);
      expect(await ids(index, [email, user], t(9))).toEqual(["a"]);
    });
    it("pages with scoped cursors", async () => {
      const index = await factory();
      await index.append(
        ["a", "b", "c", "d", "e"].map((id, n) => entry(id, n + 1)),
        ["d1"],
      );
      const first = await index.lookup(project, [email], t(9), { limit: 2 });
      expect(first.items.map((r) => r.eventId)).toEqual(["a", "b"]);
      expect(first.nextCursor).not.toBeNull();
      expect(await ids(index, [email], t(9), 2)).toEqual([
        "a",
        "b",
        "c",
        "d",
        "e",
      ]);
      const cursor = first.nextCursor ?? undefined;
      await expect(
        index.lookup(project, [key("email", "d-other")], t(9), { cursor }),
      ).rejects.toBeInstanceOf(InvalidCursorError);
      await expect(
        index.lookup(project, [email], t(8), { cursor }),
      ).rejects.toBeInstanceOf(InvalidCursorError);
      await expect(
        index.lookup(otherProject, [email], t(9), { cursor }),
      ).rejects.toBeInstanceOf(InvalidCursorError);
      await expect(
        index.lookup(project, [email], t(9), { cursor: "junk" as Cursor }),
      ).rejects.toBeInstanceOf(InvalidCursorError);
    });
    it("removes logically, idempotently, and keeps removed events masked", async () => {
      const index = await factory();
      const user = key("userId", "d-user");
      await index.append(
        [entry("a", 1), entry("b", 2), entry("b", 2, user)],
        ["d1"],
      );
      await index.remove(project, [ref("b", 2)]);
      await index.remove(project, [ref("b", 2), ref("absent", 5)]);
      expect(await ids(index, [email, user], t(9))).toEqual(["a"]);
      // A retried delivery appends the removed event again; it must not come back.
      await index.append([entry("b", 2), entry("b", 2, user)], ["d1"]);
      expect(await ids(index, [email, user], t(9))).toEqual(["a"]);
    });
    it("isolates projects", async () => {
      const index = await factory();
      await index.append(
        [
          entry("a", 1),
          entry("a", 1, email, otherProject),
          entry("x", 2, email, otherProject),
        ],
        ["d1"],
      );
      expect(await ids(index, [email], t(9))).toEqual(["a"]);
      expect(await ids(index, [email], t(9), 100, otherProject)).toEqual([
        "a",
        "x",
      ]);
      await index.remove(otherProject, [ref("a", 1, otherProject)]);
      expect(await ids(index, [email], t(9))).toEqual(["a"]);
      expect(await ids(index, [email], t(9), 100, otherProject)).toEqual(["x"]);
    });
    it("keeps lookups stable across compaction and drops expired days", async () => {
      const index = await factory();
      const old = (id: string): SubjectEntry => ({
        ...entry(id, 1),
        receivedAt: "2023-12-30T00:00:01.000Z" as Timestamp,
      });
      await index.append([old("old"), entry("a", 1)], ["d1"]);
      await index.compact(project, day, lease(project));
      expect(await ids(index, [email], t(9))).toEqual(["old", "a"]);
      await index.expire(project, "2023-12-31" as Day, lease(project));
      expect(await ids(index, [email], t(9))).toEqual(["a"]);
      await index.expire(project, "2023-12-31" as Day, lease(project));
      expect(await ids(index, [email], t(9))).toEqual(["a"]);
    });
    it("rejects a lease of another project", async () => {
      const index = await factory();
      await expect(
        index.compact(project, day, lease(otherProject)),
      ).rejects.toThrow();
      await expect(
        index.lookup(project, [email], t(9), { lease: lease(otherProject) }),
      ).rejects.toThrow();
    });
  });
}
