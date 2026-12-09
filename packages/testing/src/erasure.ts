import {
  type ActiveStore,
  type ArchiveStore,
  type ErasureRequest,
  ErasureService,
  type ErasureSubjectIndex,
  ErasureSuppression,
  ErasureWorker,
  type EventId,
  type ProjectId,
  type SubjectReducer,
  type Timestamp,
} from "@moriyoshi/errtraq-core";
import { describe, expect, it } from "vitest";
import { type Scenario, type ScenarioArchive, scenario } from "./archival.js";
import {
  FaultInjector,
  faultyActiveStore,
  faultyArchiveStore,
  faultyBlobStore,
  InjectedFault,
} from "./faults.js";
import { MemoryKV } from "./memory-other.js";
import {
  IdentitySubjectReducer,
  MemorySubjectIndex,
} from "./memory-subject.js";
import { FakeClock } from "./shared.js";

const projectId = "1" as ProjectId;
const TIMEOUT_MS = 60_000;
const NOW = "2024-03-01T00:00:00.000Z";
const SUBJECT = "subject@example.org";
const OTHER = "bystander@example.org";
const day = (iso: string) => iso as Timestamp;

export interface ErasureScenario {
  s: Scenario;
  kv: MemoryKV;
  suppression: ErasureSuppression;
  service: ErasureService;
  index: MemorySubjectIndex;
  logs: string[];
  /** Ledger entry as the API would show it. */
  request(id: string): Promise<ErasureRequest>;
  /** A fresh erasure worker; `faults` wraps the store, blobs, archive and index. */
  worker(options?: {
    faults?: FaultInjector;
    retentionSec?: number | null;
    /** Declares a dead-letter queue; its retention is `deadLetterRetentionSec` (none when absent). */
    dlq?: boolean;
    deadLetterRetentionSec?: number;
    hardEraseChunkSize?: number;
    drainMarginSec?: number;
    archive?: ArchiveStore;
    noArchive?: boolean;
  }): ErasureWorker;
  /** Insert an active event of `email` (and optionally an overflow payload). */
  addEvent(
    id: string,
    receivedAt: string,
    email: string | undefined,
    options?: { overflow?: boolean },
  ): Promise<EventId>;
  /** Run workers on an advancing clock until the request is done; crashes are tolerated. */
  converge(
    id: string,
    faults?: FaultInjector,
    options?: Parameters<ErasureScenario["worker"]>[0],
  ): Promise<ErasureRequest>;
}

const scenarioOf = (...args: Parameters<typeof erasureScenario>) =>
  erasureScenario(...args);

/** An archive whose `append` pauses on `gate` after announcing itself through `entered`. */
function gatedArchive(
  inner: ArchiveStore,
  gate: Promise<void>,
  entered: () => void,
): ArchiveStore {
  return new Proxy(inner, {
    get(target, property) {
      const value = Reflect.get(target, property, target) as unknown;
      if (property === "append")
        return async (...args: Parameters<ArchiveStore["append"]>) => {
          entered();
          await gate;
          return target.append(...args);
        };
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

const isInjected = (error: unknown): boolean =>
  error instanceof InjectedFault ||
  (error instanceof AggregateError &&
    error.errors.length > 0 &&
    error.errors.every(isInjected));

/**
 * One project with two subjects over both tiers: `subject` has two archived events, one of them
 * a late-archived overflow-free row, and two active events (one with an overflow payload);
 * `bystander` has one archived and one active event. Recent events of no user exist too.
 */
export async function erasureScenario(
  factory: () => Promise<ActiveStore>,
  options: {
    archive?: ArchiveStore | ScenarioArchive;
    seedArchive?: boolean;
    /** Default the identity; an HMAC reducer makes every digest differ from the stored value. */
    reducer?: SubjectReducer;
  } = {},
): Promise<ErasureScenario> {
  const clock = new FakeClock(NOW);
  const s = await scenario(factory, {
    old: 0,
    maxRows: 10,
    clock,
    archive:
      typeof options.archive === "function"
        ? await options.archive(clock)
        : options.archive,
  });
  const kv = new MemoryKV(s.clock);
  const reducer = options.reducer ?? new IdentitySubjectReducer();
  const suppression = new ErasureSuppression(kv, "test-secret", reducer);
  const index = new MemorySubjectIndex(
    s.store,
    options.reducer ? reducer : undefined,
  );
  const service = new ErasureService({
    meta: s.store.meta,
    suppression,
    reducer,
    kv,
    clock: s.clock,
  });
  const logs: string[] = [];
  const logger = {
    info: (m: string, f?: object) => void logs.push(JSON.stringify([m, f])),
    warn: (m: string, f?: object) => void logs.push(JSON.stringify([m, f])),
    error: (m: string, f?: object) => void logs.push(JSON.stringify([m, f])),
  };
  const self: ErasureScenario = {
    s,
    kv,
    suppression,
    service,
    index,
    logs,
    async request(id) {
      const request = await s.store.meta.getErasureRequest(
        projectId,
        id as never,
      );
      if (!request) throw new Error("Missing erasure request");
      return request;
    },
    worker(o = {}) {
      const faults = o.faults;
      const raw = o.archive ?? s.archive;
      const archive = o.noArchive
        ? undefined
        : faults
          ? faultyArchiveStore(raw, faults)
          : raw;
      const guarded: ErasureSubjectIndex = faults
        ? {
            lookup: (...a) =>
              faults.run("index.lookup", () => index.lookup(...a)),
            remove: (...a) =>
              faults.run("index.remove", () => index.remove(...a)),
          }
        : index;
      return new ErasureWorker({
        store: faults ? faultyActiveStore(s.store, faults) : s.store,
        blobs: faults ? faultyBlobStore(s.blobs, faults) : s.blobs,
        ...(archive ? { archive, leases: s.worker() } : {}),
        reducer,
        index: guarded,
        suppression,
        kv,
        queue: {
          capabilities:
            o.retentionSec === null
              ? {}
              : {
                  retentionSec: o.retentionSec ?? 100,
                  dlq: o.dlq ?? false,
                  ...(o.deadLetterRetentionSec === undefined
                    ? {}
                    : { deadLetterRetentionSec: o.deadLetterRetentionSec }),
                },
        },
        ...(o.hardEraseChunkSize
          ? { hardEraseChunkSize: o.hardEraseChunkSize }
          : {}),
        logger,
        clock: s.clock,
        drainMarginSec: o.drainMarginSec ?? 0,
        invocationTimeoutMs: TIMEOUT_MS,
        purgePageSize: 1,
      });
    },
    async addEvent(id, receivedAt, email, o = {}) {
      const eventId = id as EventId;
      const key = o.overflow ? `payloads/${projectId}/${id}` : undefined;
      if (key)
        await s.blobs.put(key, new TextEncoder().encode('{"pii":"payload"}'));
      const event = {
        projectId,
        eventId,
        issueId: "issue" as never,
        timestamp: day(receivedAt),
        receivedAt: day(receivedAt),
        level: "error" as const,
        tags: {},
        payload: key ? {} : { id },
        ...(key ? { payloadBlobKey: key } : {}),
        ...(email ? { user: { email } } : {}),
      };
      await s.store.recordEvent(
        {
          projectId,
          issueId: event.issueId,
          eventId,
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
      return eventId;
    },
    async converge(id, faults, o = {}) {
      for (let attempt = 0; attempt < 30; attempt++) {
        s.clock.advance(2 * TIMEOUT_MS + 1);
        try {
          await self.worker({ ...o, ...(faults ? { faults } : {}) }).run();
        } catch (error) {
          // An archive that does its own IO (the native Iceberg store) wraps a fault injected below
          // the port in its own error; once the injector fired, that error is the fault's effect.
          if (!isInjected(error) && !(faults && faults.fired.length > 0))
            throw error;
        }
        const request = await self.request(id);
        if (request.state === "done") return request;
      }
      throw new Error("Erasure did not converge");
    },
  };
  // Archived tier: three old events, then the archival worker moves them below the cutoff.
  await self.addEvent("arch-s1", "2024-01-01T00:00:00.000Z", SUBJECT);
  await self.addEvent("arch-s2", "2024-01-01T00:01:00.000Z", SUBJECT);
  await self.addEvent("arch-b1", "2024-01-01T00:02:00.000Z", OTHER);
  if (options.seedArchive !== false) await s.worker().run(projectId);
  // Active tier: still inside the hot window.
  await self.addEvent("act-s1", "2024-02-29T12:00:00.000Z", SUBJECT, {
    overflow: true,
  });
  await self.addEvent("act-s2", "2024-02-29T13:00:00.000Z", SUBJECT);
  await self.addEvent("act-b1", "2024-02-29T14:00:00.000Z", OTHER);
  return self;
}

const SUBJECT_IDS = ["arch-s1", "arch-s2", "act-s1", "act-s2"] as EventId[];
const OTHER_IDS = ["arch-b1", "act-b1", "recent0", "recent1"] as EventId[];

/** Neither tier returns the subject any more; everything else is untouched. */
export async function expectSubjectGone(e: ErasureScenario) {
  for (const id of SUBJECT_IDS) {
    expect(await e.s.store.events.get(projectId, id)).toBeNull();
    expect(await e.s.archive.getEvent(projectId, id)).toBeNull();
  }
  for (const id of OTHER_IDS) {
    const found =
      (await e.s.store.events.get(projectId, id)) ??
      (await e.s.archive.getEvent(projectId, id));
    expect(found, id).not.toBeNull();
  }
  expect(await e.s.blobs.head(`payloads/${projectId}/act-s1`)).toBeNull();
}

/** Done, and the ledger, the KV suppression and the logs hold nothing of the subject. */
export async function expectNoPii(e: ErasureScenario, id: string) {
  const request = await e.request(id);
  expect(request.state).toBe("done");
  expect(JSON.stringify(request)).not.toContain(SUBJECT);
  expect(request).not.toHaveProperty("selector");
  expect(request).toHaveProperty("selectorHash");
  expect(e.logs.join("\n")).not.toContain(SUBJECT);
  expect(
    await e.suppression.matches({
      projectId,
      eventId: "later" as EventId,
      receivedAt: "2024-01-01T00:00:00.000Z" as Timestamp,
      user: { email: SUBJECT },
    }),
  ).toBe(false);
}

/**
 * The M4j erasure ledger suite. With `archive`, every scenario runs against that archive (a fresh
 * one per scenario, built from the scenario's clock) instead of the in-memory fake, for example the DuckDB engine; the archive must be
 * able to run `hardErase` to completion for the suite to reach `archive-erased`.
 */
export function erasureSuite(
  factory: () => Promise<ActiveStore>,
  suiteOptions: {
    archive?: ScenarioArchive;
    /**
     * The scenarios' reducer (default the identity). An HMAC reducer with the default `raw`
     * storage is the deployed case: archived rows hold plaintext that no digest equals.
     */
    reducer?: SubjectReducer;
  } = {},
) {
  const erasureScenario = async (
    f: () => Promise<ActiveStore>,
    options: { archive?: ArchiveStore; seedArchive?: boolean } = {},
  ) =>
    scenarioOf(f, {
      ...options,
      ...(suiteOptions.archive ? { archive: suiteOptions.archive } : {}),
      ...(suiteOptions.reducer ? { reducer: suiteOptions.reducer } : {}),
    });
  describe("erasure ledger (M4j)", () => {
    it("walks received to done, masking both tiers and keeping the other subject intact", async () => {
      const e = await erasureScenario(factory);
      const created = await e.service.request(projectId, {
        kind: "email",
        value: SUBJECT,
      });
      expect(created).toMatchObject({ state: "received", version: 0 });
      // The suppression is live before the worker ran.
      expect(
        await e.suppression.matches({
          projectId,
          eventId: "queued" as EventId,
          receivedAt: e.s.clock.now(),
          user: { email: SUBJECT },
        }),
      ).toBe(true);

      const issuesOf = async () =>
        (await e.s.store.issues.list({ projectId, sort: "count", limit: 100 }))
          .items;
      const issuesBefore = await issuesOf();
      expect(issuesBefore.length).toBeGreaterThan(0);

      const states: string[] = [];
      const worker = e.worker();
      let current: ErasureRequest | null = created;
      while (current && current.state !== "done") {
        const next = await worker.step(current);
        if (!next) break;
        states.push(next.state);
        // Every transition is a CAS: versions rise by one.
        expect(next.version).toBe(current.version + 1);
        if (next.state === "active-purged") {
          // Active events are gone, the archive still holds the subject until the mask.
          for (const id of ["act-s1", "act-s2"])
            expect(
              await e.s.store.events.get(projectId, id as EventId),
            ).toBeNull();
          expect(
            await e.s.archive.getEvent(projectId, "arch-s1" as EventId),
          ).not.toBeNull();
          // Count-preserving repair: every all-time count and seen time is unchanged, and a
          // pointer that named a purged event moved to one that still exists (or stayed when
          // none remained).
          for (const before of issuesBefore) {
            const after = await e.s.store.issues.get(projectId, before.id);
            expect(after).toMatchObject({
              count: before.count,
              firstSeen: before.firstSeen,
              lastSeen: before.lastSeen,
            });
            const remaining = await e.s.store.events.listByIssue({
              projectId,
              issueId: before.id,
              limit: 1,
            });
            if (remaining.items[0])
              expect(
                await e.s.store.events.get(
                  projectId,
                  after?.lastEventId as EventId,
                ),
              ).not.toBeNull();
          }
        }
        if (next.state === "archive-masked") {
          // Verification (a): the federated read returns nothing right after the mask.
          expect(
            await e.s.archive.getEvent(projectId, "arch-s1" as EventId),
          ).toBeNull();
          if (suiteOptions.archive)
            expect(next.maskSnapshotId).toEqual(expect.any(String));
          else expect(next.maskSnapshotId).toBe(`mask-${created.id}`);
          expect(next.filesBlobKey).toBe(
            `erasure/${projectId}/${created.id}/files.json`,
          );
        }
        if (next.state === "archive-erased")
          if (suiteOptions.archive)
            expect(next.rewriteSnapshotId).toEqual(expect.any(String));
          else expect(next.rewriteSnapshotId).toBe(`rewrite-${created.id}`);
        current = next;
        if (next.state === "archive-erased") break;
      }
      expect(states).toEqual([
        "active-purged",
        "archive-masked",
        "archive-erased",
      ]);
      // The drain deadline (100 s of queue retention) has not passed yet.
      expect(await worker.step(current as ErasureRequest)).toBeNull();
      e.s.clock.advance(100_001);
      const done = await worker.step(current as ErasureRequest);
      expect(done).toMatchObject({ state: "done", version: 4 });
      await expectSubjectGone(e);
      await expectNoPii(e, created.id);
    });

    it("does not complete before the queue retention deadline, and keeps the suppression until then", async () => {
      const e = await erasureScenario(factory);
      const created = await e.service.request(projectId, {
        kind: "email",
        value: SUBJECT,
      });
      const queued = {
        projectId,
        eventId: "queued" as EventId,
        receivedAt: created.requestedAt,
        user: { email: SUBJECT },
      };
      await e.worker({ retentionSec: 3600, drainMarginSec: 600 }).run();
      expect((await e.request(created.id)).state).toBe("archive-erased");
      e.s.clock.advance(4199_000);
      await e.worker({ retentionSec: 3600, drainMarginSec: 600 }).run();
      expect((await e.request(created.id)).state).toBe("archive-erased");
      expect(await e.suppression.matches(queued)).toBe(true);
      e.s.clock.advance(2_000);
      await e.worker({ retentionSec: 3600, drainMarginSec: 600 }).run();
      expect((await e.request(created.id)).state).toBe("done");
      expect(await e.suppression.matches(queued)).toBe(false);
    });

    it("waits for an operator when the queue declares no retention, then completes on confirmation", async () => {
      const e = await erasureScenario(factory);
      const created = await e.service.request(projectId, {
        kind: "email",
        value: SUBJECT,
      });
      e.s.clock.advance(365 * 86_400_000);
      await e.worker({ retentionSec: null }).run();
      expect((await e.request(created.id)).state).toBe("archive-erased");
      expect(await e.service.confirmDrain(projectId, "missing" as never)).toBe(
        false,
      );
      expect(await e.service.confirmDrain(projectId, created.id)).toBe(true);
      await e.worker({ retentionSec: null }).run();
      expect((await e.request(created.id)).state).toBe("done");
      expect(await e.service.confirmDrain(projectId, created.id)).toBe(false);
      await expectSubjectGone(e);
      await expectNoPii(e, created.id);
    });

    it("waits for an operator when the queue has a dead-letter queue with no declared retention", async () => {
      const e = await erasureScenario(factory);
      const created = await e.service.request(projectId, {
        kind: "email",
        value: SUBJECT,
      });
      e.s.clock.advance(365 * 86_400_000);
      await e.worker({ retentionSec: 100, dlq: true }).run();
      expect((await e.request(created.id)).state).toBe("archive-erased");
      await e.worker({ retentionSec: 100, dlq: true }).run();
      expect((await e.request(created.id)).state).toBe("archive-erased");
      expect(await e.service.confirmDrain(projectId, created.id)).toBe(true);
      await e.worker({ retentionSec: 100, dlq: true }).run();
      expect((await e.request(created.id)).state).toBe("done");
    });

    it("uses a dead-letter retention longer than the main queue's as the completion deadline", async () => {
      const e = await erasureScenario(factory);
      const created = await e.service.request(projectId, {
        kind: "email",
        value: SUBJECT,
      });
      const options = {
        retentionSec: 3600,
        dlq: true,
        deadLetterRetentionSec: 7200,
        drainMarginSec: 600,
      };
      await e.worker(options).run();
      expect((await e.request(created.id)).state).toBe("archive-erased");
      // Past the main queue's deadline (4200 s), short of the dead-letter one (7800 s).
      e.s.clock.advance(7799_000);
      await e.worker(options).run();
      expect((await e.request(created.id)).state).toBe("archive-erased");
      e.s.clock.advance(2_000);
      await e.worker(options).run();
      expect((await e.request(created.id)).state).toBe("done");
    });

    it("ignores the dead-letter retention of a queue without a dead-letter queue", async () => {
      const e = await erasureScenario(factory);
      const created = await e.service.request(projectId, {
        kind: "email",
        value: SUBJECT,
      });
      const options = {
        retentionSec: 3600,
        dlq: false,
        deadLetterRetentionSec: 7200,
      };
      await e.worker(options).run();
      e.s.clock.advance(3601_000);
      await e.worker(options).run();
      expect((await e.request(created.id)).state).toBe("done");
    });

    it("hard-erases a many-file mask in chunks under derived ids and records the last snapshot", async () => {
      const e = await erasureScenario(factory);
      const created = await e.service.request(projectId, {
        kind: "email",
        value: SUBJECT,
      });
      // The real masked file plus fabricated names the engine never sees (so any engine runs this).
      const fake = ["f1", "f2", "f3", "f4"].map((n) => `no-such-file-${n}`);
      const calls: { erasureId: string; files: string[] }[] = [];
      const inner = e.s.archive;
      const archive = new Proxy(inner, {
        get(target, property) {
          const value = Reflect.get(target, property, target) as unknown;
          if (property === "deleteWhere")
            return async (...a: Parameters<ArchiveStore["deleteWhere"]>) => {
              const r = await target.deleteWhere(...a);
              return r.files.length
                ? { ...r, files: [...r.files, ...fake] }
                : r;
            };
          if (property === "hardErase")
            return async (...[r]: Parameters<ArchiveStore["hardErase"]>) => {
              calls.push({ erasureId: r.erasureId, files: r.files });
              const real = r.files.filter((f) => !fake.includes(f));
              return real.length
                ? target.hardErase({ ...r, files: real })
                : { snapshotId: `noop-${r.erasureId}` };
            };
          return typeof value === "function" ? value.bind(target) : value;
        },
      }) as ArchiveStore;
      await e.worker({ archive, hardEraseChunkSize: 2 }).run();
      const done = await e.request(created.id);
      expect(done.state).toBe("archive-erased");
      const erase = calls.filter((c) => !c.erasureId.endsWith("~reconcile"));
      expect(erase.length).toBeGreaterThan(1);
      expect(erase.every((c) => c.files.length <= 2)).toBe(true);
      expect(erase.map((c) => c.erasureId)).toEqual(
        erase.map((_, n) => `${created.id}~h${n}`),
      );
      expect(erase.flatMap((c) => c.files)).toEqual(
        expect.arrayContaining(fake),
      );
      expect(done.rewriteSnapshotId).toBeTruthy();
      expect(done.rewriteSnapshotId).toContain(
        erase[erase.length - 1]?.erasureId ?? "never",
      );
      e.s.clock.advance(101_000);
      await e.worker({ archive, hardEraseChunkSize: 2 }).run();
      await expectNoPii(e, created.id);
    });

    it("erases by event ids and leaves the same subject's other events", async () => {
      const e = await erasureScenario(factory);
      const created = await e.service.request(projectId, {
        kind: "eventIds",
        eventIds: ["arch-s1" as EventId, "act-s2" as EventId],
      });
      await e.converge(created.id);
      expect(
        await e.s.store.events.get(projectId, "act-s2" as EventId),
      ).toBeNull();
      expect(
        await e.s.archive.getEvent(projectId, "arch-s1" as EventId),
      ).toBeNull();
      expect(
        await e.s.archive.getEvent(projectId, "arch-s2" as EventId),
      ).not.toBeNull();
      expect(
        await e.s.store.events.get(projectId, "act-s1" as EventId),
      ).not.toBeNull();
    });

    it("never erases data received after the request", async () => {
      const e = await erasureScenario(factory);
      const created = await e.service.request(projectId, {
        kind: "email",
        value: SUBJECT,
      });
      // New data of the same subject, after the request: kept by the mask and the purge.
      e.s.clock.advance(60_000);
      await e.addEvent("after", "2024-03-01T00:00:30.000Z", SUBJECT);
      await e.converge(created.id);
      expect(
        await e.s.store.events.get(projectId, "after" as EventId),
      ).not.toBeNull();
    });

    it("rejects a request the project cannot honor and malformed selectors", async () => {
      const e = await erasureScenario(factory);
      const unsupported = new ErasureService({
        meta: e.s.store.meta,
        suppression: e.suppression,
        reducer: new IdentitySubjectReducer(new Set(["ipAddress" as const])),
        kv: e.kv,
        clock: e.s.clock,
      });
      await expect(
        unsupported.request(projectId, {
          kind: "ipAddress",
          value: "10.0.0.1",
        }),
      ).rejects.toThrow(/not available/);
      expect(
        (await e.s.store.meta.listErasureRequests({ projectId })).items,
      ).toEqual([]);
    });

    it("is idempotent: reruns after done, and a second request of the same subject, change nothing", async () => {
      const e = await erasureScenario(factory);
      const first = await e.service.request(projectId, {
        kind: "email",
        value: SUBJECT,
      });
      await e.converge(first.id);
      const before = JSON.stringify(await e.request(first.id));
      const result = await e.worker().run();
      expect(result).toMatchObject({ requests: 0, transitions: 0 });
      expect(JSON.stringify(await e.request(first.id))).toBe(before);
      const second = await e.service.request(projectId, {
        kind: "email",
        value: SUBJECT,
      });
      await e.converge(second.id);
      await expectSubjectGone(e);
      await expectNoPii(e, second.id);
      await expectNoPii(e, first.id);
    });

    it("works without an archive tier", async () => {
      const e = await erasureScenario(factory, { seedArchive: false });
      const created = await e.service.request(projectId, {
        kind: "email",
        value: SUBJECT,
      });
      await e.converge(created.id, undefined, { noArchive: true });
      for (const id of ["act-s1", "act-s2"])
        expect(await e.s.store.events.get(projectId, id as EventId)).toBeNull();
      expect(
        await e.s.store.events.get(projectId, "act-b1" as EventId),
      ).not.toBeNull();
      expect(await e.request(created.id)).toMatchObject({
        state: "done",
        maskSnapshotId: null,
      });
    });

    describe("archive lease (Verification (e))", () => {
      it("waits while an archival holder is live and takes over once it expired", async () => {
        const e = await erasureScenario(factory, { seedArchive: false });
        const created = await e.service.request(projectId, {
          kind: "email",
          value: SUBJECT,
        });
        const faults = new FaultInjector().arm({
          op: "events.deleteBatch",
          nth: 1,
          when: "after",
        });
        await expect(
          e.s.worker({ faults }).run(projectId),
        ).rejects.toBeInstanceOf(InjectedFault);
        const result = await e.worker().run();
        expect(result.blocked).toBe(1);
        expect((await e.request(created.id)).state).toBe("received");
        await e.converge(created.id);
        await expectSubjectGone(e);
        const state = await e.s.store.meta.getArchiveState(projectId);
        expect(state?.batch).toBeUndefined();
        expect(state?.lease).toBeUndefined();
      });

      it.each<[string, string, "before" | "after", number]>([
        ["after the append but before MARK", "archive.append", "after", 1],
        ["before the append took effect", "archive.append", "before", 1],
        ["after MARK", "meta.compareAndSetArchiveState", "after", 3],
      ])(
        "drives an in-flight batch %s to completion before masking, so the subject cannot be committed after the mask",
        async (_name, op, when, nth) => {
          const e = await erasureScenario(factory, { seedArchive: false });
          const created = await e.service.request(projectId, {
            kind: "email",
            value: SUBJECT,
          });
          const faults = new FaultInjector().arm({ op, nth, when });
          await expect(
            e.s.worker({ faults }).run(projectId),
          ).rejects.toBeInstanceOf(InjectedFault);
          const state = await e.s.store.meta.getArchiveState(projectId);
          expect(state?.batch).toBeDefined();
          await e.converge(created.id);
          await expectSubjectGone(e);
          // The abandoned or finished batch left nothing of the subject in the archive.
          expect(
            (await e.s.archive.query({ projectId, limit: 100 })).items.map(
              (item) => item.eventId,
            ),
          ).not.toContain("arch-s1");
        },
      );

      it("catches rows a stale archival holder appends after the mask, at completion", async () => {
        const e = await erasureScenario(factory, { seedArchive: false });
        const created = await e.service.request(projectId, {
          kind: "email",
          value: SUBJECT,
        });
        let release!: () => void;
        const gate = new Promise<void>((resolve) => {
          release = resolve;
        });
        let entered!: () => void;
        const parked = new Promise<void>((resolve) => {
          entered = resolve;
        });
        // The archival holder scanned the subject's rows and stalls before its append lands.
        const stale = e.s
          .worker({ archive: gatedArchive(e.s.archive, gate, entered) })
          .run(projectId);
        await parked;
        e.s.clock.advance(2 * TIMEOUT_MS + 1);
        await e.worker({ retentionSec: 3600 }).run();
        expect((await e.request(created.id)).state).toBe("archive-erased");
        expect(
          await e.s.archive.getEvent(projectId, "arch-s1" as EventId),
        ).toBeNull();
        // The stale holder wakes up: its rows land in the archive, unmasked, then it loses its lease.
        release();
        expect((await stale).status).toBe("lost");
        expect(
          await e.s.archive.getEvent(projectId, "arch-s1" as EventId),
        ).not.toBeNull();
        e.s.clock.advance(3601_000);
        await e.worker({ retentionSec: 3600 }).run();
        expect((await e.request(created.id)).state).toBe("done");
        await expectSubjectGone(e);
        await expectNoPii(e, created.id);
      });

      it("catches a late event archived after the mask when it completes", async () => {
        const e = await erasureScenario(factory);
        const created = await e.service.request(projectId, {
          kind: "email",
          value: SUBJECT,
        });
        await e.worker({ retentionSec: 3600 }).run();
        expect((await e.request(created.id)).state).toBe("archive-erased");
        // A message the consumer had already passed commits an old event of the subject, and the
        // archival worker moves it to the archive after the mask.
        e.s.clock.advance(60_000);
        await e.addEvent("late", "2024-01-01T00:03:00.000Z", SUBJECT);
        e.s.clock.advance(2 * TIMEOUT_MS);
        await e.s.worker().run(projectId);
        expect(
          await e.s.archive.getEvent(projectId, "late" as EventId),
        ).not.toBeNull();
        e.s.clock.advance(3600_000);
        await e.worker({ retentionSec: 3600 }).run();
        expect((await e.request(created.id)).state).toBe("done");
        expect(
          await e.s.archive.getEvent(projectId, "late" as EventId),
        ).toBeNull();
        await expectNoPii(e, created.id);
      });
    });

    describe("fault injection", () => {
      const ops: readonly (readonly [string, number])[] = [
        ["meta.compareAndSetErasureRequest", 1],
        ["meta.compareAndSetErasureRequest", 2],
        ["meta.compareAndSetErasureRequest", 3],
        ["meta.compareAndSetErasureRequest", 4],
        ["index.lookup", 1],
        ["index.remove", 1],
        ["index.remove", 2],
        ["events.get", 1],
        ["events.deleteBatch", 1],
        ["events.deleteBatch", 2],
        ["blob.delete", 1],
        ["blob.put", 1],
        ["blob.get", 1],
        ["archive.deleteWhere", 1],
        ["archive.deleteWhere", 2],
        ["archive.hardErase", 1],
        ["archive.expireSnapshots", 1],
      ];
      for (const [op, nth] of ops)
        for (const when of ["before", "after"] as const)
          it(`ends clean after a crash ${when} ${op} call ${nth}`, async () => {
            const e = await erasureScenario(factory);
            const created = await e.service.request(projectId, {
              kind: "email",
              value: SUBJECT,
            });
            const faults = new FaultInjector().arm({ op, nth, when });
            const done = await e.converge(created.id, faults);
            expect(done.state).toBe("done");
            expect(faults.fired).toHaveLength(1);
            await expectSubjectGone(e);
            await expectNoPii(e, created.id);
            // The mask and the rewrite ran exactly for the subject's archive rows.
            expect(
              (await e.s.archive.query({ projectId, limit: 100 })).items.map(
                (item) => item.eventId,
              ),
            ).toEqual(["arch-b1"]);
          });
    });
  });
}
