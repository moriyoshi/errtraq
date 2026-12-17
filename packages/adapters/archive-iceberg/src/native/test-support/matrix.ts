// M6l3: the M4 crash and erasure matrix against the native Workers committer, written once and run
// per lane (`registerMatrix`):
//   - `matrix.test.ts`                         Node, in-memory REST catalog and objects (`pnpm test`);
//   - `matrix.opt-in.test.ts`                  Node, Lakekeeper and winterbaume;
//   - `matrix.workerd.opt-in.test.ts`          the store inside workerd over Miniflare R2.
//
// Layers:
//   1. the M4b archival suite, the M4h housekeeping suite and the M4j erasure suite, run over the
//      native store (`{ archive }`), which carries the port-level fault matrix and the lease cases;
//   2. native injection points the port cannot reach: every object write, object delete, catalog
//      load and catalog commit (`rig.ts`), before and after, in an archival run and in a full
//      erasure (DV commit, rewrite, expiry), each ending clean, physically erased and sound;
//   2c. (M6k5) the housekeeping tick as the platform runs it, with the orphan sweep under the project
//      lease, crashed at every native injection point the sweep reaches and finished by the next tick;
//   2d. the intent records of `intents.ts`: a crash at every object put, object delete and catalog
//      commit of an append, a deletion-vector commit and a physical erasure, left or retried, then
//      swept after the grace, always ending with the warehouse holding exactly what the table
//      reaches and no intent; and a committed operation whose intent outlived the grace, swept
//      while another writer is between its uploads and its commit. The cleanliness check lists the
//      warehouse, so this layer is local-only (the Worker lane cannot list R2); the cases that need
//      a blob store of their own (write-ahead checks, the sweep's I/O) stay in `intents.test.ts`;
//   3. the commit outcomes (409 under interleaving, exhausted retries, a lost response);
//   4. Verification "Erasure (M4)" (a) to (e) read off the native table;
//   5. maintenance interaction (erasure against an archival batch, a stale holder's late append,
//      expiry while a rewrite is in flight, the orphan sweep against an upload).
//
// Layers 2d to 5 read the warehouse and steer the catalog, so they need a local rig (the store in
// this process); the Worker lane runs layers 1 and 2 (and 2c's sweep cells).
import type {
  Day,
  ErasureId,
  EventId,
  IssueId,
  ProjectId,
  StoredEvent,
  Timestamp,
} from "@moriyoshi/errtraq-core";
import { runArchiveHousekeeping } from "@moriyoshi/errtraq-core";
import {
  archivalSuite,
  erasureScenario,
  erasureSuite,
  expectArchivedExactlyOnce,
  FakeClock,
  hmacTestReducer,
  housekeepingSuite,
  InjectedFault,
  MemoryActiveStore,
  recover,
  type ScenarioArchive,
  scenario,
} from "@moriyoshi/errtraq-testing";
import { describe, expect, it } from "vitest";
import { BATCH_ID_PROPERTY } from "../append.js";
import { readAllBytes } from "../blob-io.js";
import { CommitExhaustedError } from "../commit.js";
import { ERASURE_ID_PROPERTY } from "../delete.js";
import { readManifest, readManifestList } from "../manifest.js";
import type { NativeArchiveStore } from "../store.js";
import type { NativeRig, RigOptions } from "./rig.js";

export interface MatrixLane {
  /** For test names and the cell-count line. */
  name: string;
  open(options: RigOptions): Promise<NativeRig>;
  /** The store runs in this process, so the warehouse and the catalog can be inspected and steered. */
  local: boolean;
  /** Expected least number of cells, so a vacuous matrix cannot pass. */
  minCells?: {
    archival: number;
    erasure: number;
    sweep?: number;
    intent?: number;
  };
}

const projectId = "1" as ProjectId;
const NOW = "2024-03-01T00:00:00.000Z";
const SUBJECT = "subject@example.org";
const active = async () => new MemoryActiveStore();

// ------------------------------------------------------------------ helpers

type Cell = { op: string; nth: number; when: "before" | "after" };
const cellsOf = (calls: Record<string, number>): Cell[] =>
  Object.entries(calls)
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .flatMap(([op, count]) =>
      Array.from({ length: count }, (_, i) => i + 1).flatMap((nth) =>
        (["before", "after"] as const).map((when) => ({ op, nth, when })),
      ),
    );
/** The operations the native store itself performs below the port. */
const isNativeOp = (op: string) => /^(store\.blob|catalog)\./.test(op);
/** The cells this matrix adds: the native store's own IO and the port calls into it. */
const isMatrixOp = (op: string) => /^(store\.blob|catalog|archive)\./.test(op);

async function resetFaults(rig: NativeRig) {
  rig.faults.reset();
  await rig.native.reset();
}
async function armCell(rig: NativeRig, cell: Cell) {
  if (isNativeOp(cell.op)) await rig.native.arm(cell);
  else rig.faults.arm(cell);
}
async function disarmFaults(rig: NativeRig) {
  rig.faults.disarm();
  await rig.native.disarm();
}
async function callsOf(rig: NativeRig) {
  return { ...rig.faults.calls(), ...(await rig.native.calls()) };
}
async function firedCount(rig: NativeRig) {
  return rig.shared
    ? rig.faults.fired.length
    : rig.faults.fired.length + (await rig.native.fired());
}
/** A fault injected below the port surfaces in the store's own error (a lost response, a failed load). */
async function tolerate(rig: NativeRig, error: unknown) {
  if (error instanceof InjectedFault || (await firedCount(rig)) > 0) return;
  throw error;
}

/** Every snapshot of the table, newest last, with the properties the committer tags. */
async function snapshots(rig: NativeRig) {
  const metadata = await (rig.metadata as NonNullable<NativeRig["metadata"]>)();
  return (metadata.snapshots ?? []).map((s) => ({
    id: String(s["snapshot-id"]),
    sequence: Number(s["sequence-number"]),
    parent:
      s["parent-snapshot-id"] === undefined || s["parent-snapshot-id"] === null
        ? undefined
        : String(s["parent-snapshot-id"]),
    summary: s.summary ?? {},
  }));
}

/**
 * The table is internally sound whatever happened: one snapshot per batch id, strictly increasing
 * sequence numbers, and every object a retained snapshot reaches exists. Needs a local rig.
 */
async function expectTableSound(rig: NativeRig) {
  if (!rig.metadata || !rig.blobs || !rig.keyOf) return;
  const { blobs, keyOf } = rig;
  const all = await snapshots(rig);
  const batchIds = all
    .map((s) => s.summary[BATCH_ID_PROPERTY])
    .filter((v): v is string => v !== undefined);
  expect(new Set(batchIds).size, "a batch id repeats").toBe(batchIds.length);
  // a catalog may list snapshots in any order: the sequence numbers are what must be unique, and
  // every snapshot's parent must precede it
  const sequences = all.map((s) => s.sequence);
  expect(new Set(sequences).size, "a sequence number repeats").toBe(
    sequences.length,
  );
  const sequenceOf = new Map(all.map((s) => [s.id, s.sequence]));
  for (const snapshot of all)
    if (snapshot.parent !== undefined && sequenceOf.has(snapshot.parent))
      expect(sequenceOf.get(snapshot.parent) as number).toBeLessThan(
        snapshot.sequence,
      );
  for (const snapshot of (await rig.metadata()).snapshots ?? []) {
    const listKey = keyOf(snapshot["manifest-list"] as string);
    const list = await blobs.get(listKey);
    expect(list, `manifest list ${listKey}`).not.toBeNull();
    for (const manifest of (
      await readManifestList(await readAllBytes(list as ReadableStream))
    ).manifests) {
      const body = await blobs.get(keyOf(manifest.manifestPath));
      expect(body, `manifest ${manifest.manifestPath}`).not.toBeNull();
      for (const entry of (
        await readManifest(await readAllBytes(body as ReadableStream))
      ).entries)
        if (entry.status !== 2)
          expect(
            await blobs.head(keyOf(entry.dataFile.filePath)),
            entry.dataFile.filePath,
          ).not.toBeNull();
    }
  }
}

/** A promise a test settles by hand. */
function latch() {
  let open!: () => void;
  const promise = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { promise, open };
}

const SUBJECT_IDS = ["arch-s1", "arch-s2", "act-s1", "act-s2"] as EventId[];
const OTHER_IDS = ["arch-b1", "act-b1", "recent0", "recent1"] as EventId[];

export function registerMatrix(lane: MatrixLane) {
  const nativeArchive: ScenarioArchive = async (clock) =>
    (await lane.open({ clock })).store;

  async function archivalRig(old = 4) {
    const clock = new FakeClock(NOW);
    const rig = await lane.open({ clock });
    // two events per batch, the second batch included: parent link, sequence numbers, row ids
    const s = await scenario(active, {
      old,
      overflowIndex: 1,
      maxRows: 2,
      clock,
      archive: rig.store,
    });
    return { s, rig };
  }

  async function erasureRig() {
    let rig!: NativeRig;
    // The deployed reducer: the archive keeps the subject raw, so only its normalized value finds it.
    const e = await erasureScenario(active, {
      archive: async (clock) => {
        rig = await lane.open({ clock });
        return rig.store;
      },
      reducer: hmacTestReducer(),
    });
    return { e, rig };
  }
  type Erasure = Awaited<ReturnType<typeof erasureRig>>;

  /** Neither tier returns the subject; the other user's events and the ledger are intact (Verification (d)). */
  async function expectErased({ e, rig }: Erasure, id: string) {
    for (const eventId of SUBJECT_IDS) {
      expect(await e.s.store.events.get(projectId, eventId)).toBeNull();
      expect(await e.s.archive.getEvent(projectId, eventId)).toBeNull();
    }
    for (const eventId of OTHER_IDS)
      expect(
        (await e.s.store.events.get(projectId, eventId)) ??
          (await e.s.archive.getEvent(projectId, eventId)),
        eventId,
      ).not.toBeNull();
    expect(
      (await e.s.archive.query({ projectId, limit: 100 })).items.map(
        (item) => item.eventId,
      ),
    ).toEqual(["arch-b1"]);
    const request = await e.request(id);
    expect(request.state).toBe("done");
    expect(JSON.stringify(request)).not.toContain(SUBJECT);
    expect(e.logs.join("\n")).not.toContain(SUBJECT);
    // Verification (c): a decoding scan of every object under the table location
    expect(await rig.store.scanForSubject(SUBJECT)).toEqual([]);
  }

  // ---------------------------------------------- 1. the M4 suites, native

  describe(`the M4 suites over the native store (${lane.name})`, () => {
    archivalSuite(active, { archive: nativeArchive });
    housekeepingSuite(active, { archive: nativeArchive });
    erasureSuite(active, { archive: nativeArchive });
    describe("with an HMAC reducer and raw storage", () => {
      erasureSuite(active, {
        archive: nativeArchive,
        reducer: hmacTestReducer(),
      });
    });
  });

  // ---------------------------------- 2a. archival: native injection points

  describe(`archival fault matrix at the native store's injection points (${lane.name})`, () => {
    it("survives a crash before and after every object write, load and commit, ending sound", async () => {
      const dry = await archivalRig();
      await resetFaults(dry.rig);
      await dry.s.worker({ faults: dry.rig.faults }).run(projectId);
      const calls = await callsOf(dry.rig);
      for (const op of [
        "store.blob.put",
        "catalog.load",
        "catalog.commit",
        "archive.append",
        "archive.batchEventIds",
        "meta.compareAndSetArchiveState",
      ])
        expect(calls[op], op).toBeGreaterThan(0);
      // the native store's own IO, below the port: one data file, manifest and list per batch
      expect(calls["store.blob.put"]).toBeGreaterThanOrEqual(2 * 3);
      expect(calls["catalog.commit"]).toBe(2);
      let cells = 0;
      let orphans = 0;
      for (const cell of cellsOf(calls)) {
        // the other port-level cells run in the M4b suite above
        if (!isMatrixOp(cell.op)) continue;
        const label = `${cell.op}#${cell.nth} ${cell.when}`;
        try {
          const { s, rig } = await archivalRig();
          await resetFaults(rig);
          await armCell(rig, cell);
          await s
            .worker({ faults: rig.faults })
            .run(projectId)
            .catch((error: unknown) => tolerate(rig, error));
          expect(await firedCount(rig)).toBe(1);
          await disarmFaults(rig);
          await recover(s, rig.faults);
          const ids = s.fixture.old.map((e) => e.eventId);
          await expectArchivedExactlyOnce(s, ids);
          await expectTableSound(rig);
          // what a crashed attempt left behind is swept, and the table still reads the same
          s.clock.advance(3 * 3_600_000);
          const swept = await rig.store.sweepOrphans({ graceMs: 3_600_000 });
          orphans += swept.deleted.length;
          await expectArchivedExactlyOnce(s, ids);
          await expectTableSound(rig);
          cells++;
        } catch (error) {
          throw new Error(`archival cell ${label}: ${String(error)}`, {
            cause: error,
          });
        }
      }
      // a crash between writing files and committing leaves objects only the sweep can remove
      expect(orphans).toBeGreaterThan(0);
      expect(cells).toBeGreaterThanOrEqual(lane.minCells?.archival ?? 40);
      console.log(
        `native archival matrix (${lane.name}): ${cells} cells passed, ${orphans} orphan objects swept`,
      );
    }, 900_000);
  });

  // ------------------------- 2c. housekeeping: the orphan sweep under the lease (M6k5)

  describe(`housekeeping orphan sweep fault matrix (${lane.name})`, () => {
    const GRACE_MS = 3_600_000;
    const quiet = { info() {}, warn() {}, error() {} };
    /** A project's archive with the orphans of a crashed append, a grace past them. */
    async function orphanedRig() {
      const { s, rig } = await archivalRig();
      await resetFaults(rig);
      await armCell(rig, { op: "catalog.commit", nth: 1, when: "before" });
      await s
        .worker({ faults: rig.faults })
        .run(projectId)
        .catch((error: unknown) => tolerate(rig, error));
      await disarmFaults(rig);
      await recover(s, rig.faults);
      s.clock.advance(3 * GRACE_MS);
      await resetFaults(rig);
      return { s, rig };
    }
    /** The housekeeping tick the Cloudflare platform runs: retention and expiry off, the sweep on. */
    const tick = (
      s: Awaited<ReturnType<typeof archivalRig>>["s"],
      rig: NativeRig,
    ) =>
      runArchiveHousekeeping(
        {
          store: s.store,
          blobs: s.blobs,
          archive: s.archive,
          worker: s.worker({ owner: "housekeeper" }),
          logger: quiet,
          sweepOrphans: {
            graceMs: GRACE_MS,
            run: (options) => rig.store.sweepOrphans(options),
          },
        },
        NOW as Timestamp,
      );

    it("sweeps the orphans of a crashed append once, and survives a crash at every object read, list, delete and catalog load of the sweep", async () => {
      const dry = await orphanedRig();
      const first = await tick(dry.s, dry.rig);
      expect(first.orphansDeleted).toBeGreaterThan(0);
      const calls = await callsOf(dry.rig);
      for (const op of ["store.blob.list", "store.blob.delete", "catalog.load"])
        expect(calls[op], op).toBeGreaterThan(0);
      // a second tick has nothing left, and the archive is as it was
      expect((await tick(dry.s, dry.rig)).orphansDeleted).toBe(0);
      await expectArchivedExactlyOnce(
        dry.s,
        dry.s.fixture.old.map((e) => e.eventId),
      );
      let cells = 0;
      for (const cell of cellsOf(
        Object.fromEntries(
          Object.entries(calls).filter(([op]) => isNativeOp(op)),
        ),
      )) {
        const label = `${cell.op}#${cell.nth} ${cell.when}`;
        try {
          const { s, rig } = await orphanedRig();
          await armCell(rig, cell);
          await tick(s, rig).catch((error: unknown) => tolerate(rig, error));
          expect(await firedCount(rig)).toBe(1);
          await disarmFaults(rig);
          // the crashed tick's lease expires; the next tick finishes the sweep
          s.clock.advance(2 * 60_000 + 1);
          await tick(s, rig);
          expect(
            (await rig.store.sweepOrphans({ graceMs: GRACE_MS })).deleted,
            label,
          ).toEqual([]);
          await expectArchivedExactlyOnce(
            s,
            s.fixture.old.map((e) => e.eventId),
          );
          await expectTableSound(rig);
          expect(
            (await s.store.meta.getArchiveState(projectId))?.lease,
          ).toBeUndefined();
          cells++;
        } catch (error) {
          throw new Error(`sweep cell ${label}: ${String(error)}`, {
            cause: error,
          });
        }
      }
      expect(cells).toBeGreaterThanOrEqual(lane.minCells?.sweep ?? 10);
      console.log(`native sweep matrix (${lane.name}): ${cells} cells passed`);
    }, 900_000);
  });

  // ---------------------------------- 2b. erasure: native injection points

  describe(`erasure fault matrix at the native store's injection points (${lane.name})`, () => {
    it("ends clean, sound and physically erased after a crash before and after every object write, delete, load and commit", async () => {
      const dry = await erasureRig();
      const created = await dry.e.service.request(projectId, {
        kind: "email",
        value: SUBJECT,
      });
      await resetFaults(dry.rig);
      await dry.e.converge(created.id, dry.rig.faults);
      const calls = await callsOf(dry.rig);
      // the DV commit, the erasure record, the rewrite and the expiry all go through these
      for (const op of [
        "store.blob.put",
        "store.blob.get",
        "store.blob.list",
        "store.blob.delete",
        "catalog.load",
        "catalog.commit",
        "archive.deleteWhere",
        "archive.hardErase",
        "archive.expireSnapshots",
      ])
        expect(calls[op], op).toBeGreaterThan(0);
      // DV commit, rewrite commit and remove-snapshots, at least
      expect(calls["catalog.commit"]).toBeGreaterThanOrEqual(3);
      let cells = 0;
      for (const cell of cellsOf(calls)) {
        if (!isMatrixOp(cell.op)) continue;
        const label = `${cell.op}#${cell.nth} ${cell.when}`;
        try {
          const run = await erasureRig();
          const request = await run.e.service.request(projectId, {
            kind: "email",
            value: SUBJECT,
          });
          await resetFaults(run.rig);
          await armCell(run.rig, cell);
          const done = await run.e.converge(request.id, run.rig.faults);
          expect(done.state).toBe("done");
          expect(await firedCount(run.rig)).toBe(1);
          await expectErased(run, request.id);
          await expectTableSound(run.rig);
          cells++;
        } catch (error) {
          throw new Error(`erasure cell ${label}: ${String(error)}`, {
            cause: error,
          });
        }
      }
      expect(cells).toBeGreaterThanOrEqual(lane.minCells?.erasure ?? 80);
      console.log(
        `native erasure matrix (${lane.name}): ${cells} cells passed`,
      );
    }, 1_800_000);
  });

  // The Worker lane cannot list R2 from Node, and the cleanliness check below needs the listing:
  // layers 2d to 5 run on local rigs only (no test-only listing endpoint was added on purpose).
  if (!lane.local) return;

  // ---------------------------------------------------- 2d. intent records

  describe(`intent records: crash cells and the committed-intent sweep (${lane.name})`, () => {
    const HOUR = 3_600_000;
    const DAY_RANGE: [Day, Day] = ["2024-03-01" as Day, "2024-03-01" as Day];
    type Blobs = NonNullable<NativeRig["blobs"]>;
    const intentEvent = (id: string, n: number): StoredEvent => ({
      projectId,
      eventId: id as EventId,
      issueId: "i" as IssueId,
      timestamp:
        `2024-03-01T10:00:${String(n).padStart(2, "0")}.000Z` as Timestamp,
      receivedAt:
        `2024-03-01T10:00:${String(n).padStart(2, "0")}.000Z` as Timestamp,
      level: "error",
      tags: {},
      payload: { id },
      user: { email: "s@example.org" },
    });
    const intentRows = (prefix: string, count = 2) =>
      Array.from({ length: count }, (_, i) => intentEvent(`${prefix}${i}`, i));

    interface Harness {
      rig: NativeRig;
      clock: FakeClock;
      store: NativeArchiveStore;
    }
    async function harness(): Promise<Harness> {
      const clock = new FakeClock("2024-03-01T00:00:00.000Z");
      const rig = await lane.open({ clock, fileRows: 2 });
      rig.faults.reset();
      return { rig, clock, store: rig.store as unknown as NativeArchiveStore };
    }
    const keys = (h: Harness, prefix: string) =>
      (h.rig.keys as NonNullable<NativeRig["keys"]>)(prefix);
    const metadata = (h: Harness) =>
      (h.rig.metadata as NonNullable<NativeRig["metadata"]>)();
    const keyOf = (h: Harness, location: string) =>
      (h.rig.keyOf as NonNullable<NativeRig["keyOf"]>)(location);
    /** The key prefix of the table's own location (the catalog chooses it). */
    async function tablePrefix(h: Harness) {
      const location = (await metadata(h)).location;
      expect(location, "the table has a location").toBeTruthy();
      return `${keyOf(h, location as string).replace(/\/$/, "")}/`;
    }
    /** Data and metadata objects, what the catalog and the sweeps see. */
    async function objects(h: Harness) {
      const prefix = await tablePrefix(h);
      return [
        ...(await keys(h, `${prefix}data/`)),
        ...(await keys(h, `${prefix}metadata/`)),
      ];
    }
    async function intentKeys(h: Harness) {
      return keys(h, `${await tablePrefix(h)}errtraq/intents/`);
    }
    /** Everything the snapshots of the table reach: lists, manifests and the files they name. */
    async function reachable(h: Harness): Promise<Set<string>> {
      const blobs = h.rig.blobs as Blobs;
      const out = new Set<string>();
      for (const snapshot of (await metadata(h)).snapshots ?? []) {
        const listKey = keyOf(h, snapshot["manifest-list"] as string);
        out.add(listKey);
        const list = await readManifestList(
          await readAllBytes((await blobs.get(listKey)) as ReadableStream),
        );
        for (const manifest of list.manifests) {
          const key = keyOf(h, manifest.manifestPath);
          out.add(key);
          for (const entry of (
            await readManifest(
              await readAllBytes((await blobs.get(key)) as ReadableStream),
            )
          ).entries)
            out.add(keyOf(h, entry.dataFile.filePath));
        }
      }
      return out;
    }
    /** The warehouse holds exactly what the table reaches, and no intent is left. */
    async function expectClean(h: Harness, label: string) {
      const reached = await reachable(h);
      const strays = (await objects(h))
        .filter((k) => !k.endsWith(".metadata.json"))
        .filter((k) => !reached.has(k));
      expect(strays, `${label}: stray objects`).toEqual([]);
      for (const key of reached)
        expect(
          await (h.rig.blobs as Blobs).head(key),
          `${label}: ${key}`,
        ).not.toBeNull();
      expect(await intentKeys(h), `${label}: intents`).toEqual([]);
    }
    const append = (h: Harness, id: string, count = 2) =>
      h.store.append({
        batchId: id,
        dayRange: DAY_RANGE,
        rows: intentRows(id, count),
      });
    const sweep = (h: Harness) =>
      h.store.sweepOrphans({ graceMs: HOUR, fullSweep: "skip" });
    async function crash(
      h: Harness,
      plan: Cell,
      run: () => Promise<unknown>,
    ): Promise<"returned" | "failed"> {
      h.rig.faults.reset();
      h.rig.faults.arm(plan);
      try {
        await run();
        return "returned";
      } catch {
        return "failed";
      } finally {
        h.rig.faults.disarm();
      }
    }
    const intentCells = (calls: Record<string, number>): Cell[] =>
      cellsOf(
        Object.fromEntries(
          Object.entries(calls).filter(([op]) =>
            /^(store\.blob\.(put|delete)|catalog\.commit)$/.test(op),
          ),
        ),
      );
    let totalCells = 0;

    /**
     * Runs `work` once to count its calls, then once per cell with a crash there; each run is
     * finished by a retry (what the caller would do) or left, then swept after the grace.
     */
    async function intentMatrix(options: {
      prepare(h: Harness): Promise<unknown>;
      work(h: Harness, prepared: unknown): Promise<unknown>;
      expectCommitted?(h: Harness): Promise<void>;
    }) {
      const dry = await harness();
      const prepared = await options.prepare(dry);
      dry.rig.faults.reset();
      await options.work(dry, prepared);
      const cells = intentCells(dry.rig.faults.calls());
      expect(cells.length).toBeGreaterThan(8);
      for (const cell of cells)
        for (const retried of [false, true]) {
          const label = `${cell.op}#${cell.nth} ${cell.when} ${retried ? "retried" : "left"}`;
          const h = await harness();
          const state = await options.prepare(h);
          await crash(h, cell, () => options.work(h, state));
          expect(h.rig.faults.fired.length, label).toBe(1);
          if (retried) await options.work(h, state);
          h.clock.advance(3 * HOUR);
          await sweep(h);
          await expectClean(h, label);
          if (retried) await options.expectCommitted?.(h);
        }
      totalCells += cells.length;
      return cells.length;
    }
    const erase = (h: Harness) =>
      h.store.deleteWhere({
        erasureId: "x1" as ErasureId,
        projectId,
        selector: {
          kind: "reduced",
          keys: [
            { field: "email", version: "identity", digest: "s@example.org" },
          ],
        },
        before: "2024-03-01T10:00:59.000Z" as Timestamp,
      });

    it("append", async () => {
      const count = await intentMatrix({
        prepare: async () => undefined,
        work: (h) => append(h, "b1"),
        expectCommitted: async (h) =>
          expect(await h.store.hasBatch("b1", DAY_RANGE)).toBe(true),
      });
      // before the intent put, after some uploads, after the commit, after the intent delete
      expect(count).toBeGreaterThanOrEqual(14);
    });

    it("deletion-vector commit", async () => {
      await intentMatrix({
        prepare: async (h) => append(h, "seed", 4),
        work: (h) => erase(h),
      });
    });

    it("physical erasure", async () => {
      await intentMatrix({
        prepare: async (h) => {
          await append(h, "seed", 4);
          return (await erase(h)).files;
        },
        work: (h, files) =>
          h.store.hardErase({
            erasureId: "x1" as ErasureId,
            files: files as string[],
          }),
      });
    });

    it("keeps the files of a committed operation whose intent outlived the grace, while another writer appends", async () => {
      const h = await harness();
      // the commit lands; the intent deletes fail: the intents stay
      const outcome = await crash(
        h,
        { op: "store.blob.delete", nth: 1, when: "before" },
        () => append(h, "committed"),
      );
      expect(outcome).toBe("returned"); // a failed intent delete never fails the operation
      expect(await intentKeys(h)).not.toEqual([]);
      h.clock.advance(3 * HOUR);
      // another writer is between its uploads and its commit while the sweep runs
      const reached = latch();
      const release = latch();
      const other = (h.rig.peer as NonNullable<NativeRig["peer"]>)({
        gate: async () => {
          reached.open();
          await release.promise;
        },
      });
      const pending = other.append({
        batchId: "other",
        dayRange: DAY_RANGE,
        rows: intentRows("o"),
      });
      await reached.promise;
      const before = await objects(h);
      const swept = (await sweep(h)) as unknown as {
        deleted: string[];
        intents: { committed: number };
      };
      expect(swept.deleted).toEqual([]);
      expect(swept.intents.committed).toBe(1);
      // the committed operation's objects are all still there, so is the in-flight upload
      expect(await objects(h)).toEqual(before);
      release.open();
      await pending;
      expect(await h.store.hasBatch("committed", DAY_RANGE)).toBe(true);
      expect(await h.store.hasBatch("other", DAY_RANGE)).toBe(true);
      h.clock.advance(3 * HOUR);
      await sweep(h);
      await expectClean(h, "end");
    });

    it("ran enough crash cells", () => {
      console.log(
        `native intent-record matrix (${lane.name}): ${totalCells} cells passed`,
      );
      expect(totalCells).toBeGreaterThanOrEqual(lane.minCells?.intent ?? 30);
    });
  });

  // -------------------------------------------------- 3. commit outcomes

  describe(`commit outcomes through the archival worker (${lane.name})`, () => {
    /** A foreign batch, committed through the peer writer. */
    const foreign = (
      peer: NonNullable<ReturnType<NonNullable<NativeRig["peer"]>>>,
      n: number,
    ) =>
      peer.append({
        batchId: `foreign-${n}`,
        dayRange: ["2024-03-01" as Day, "2024-03-01" as Day],
        rows: [
          {
            projectId: "9" as ProjectId,
            eventId: `foreign-${n}` as EventId,
            issueId: "i" as IssueId,
            timestamp: NOW as Timestamp,
            receivedAt: NOW as Timestamp,
            level: "error",
            tags: {},
            payload: {},
          } satisfies StoredEvent,
        ],
      });
    /** Lands a foreign commit before each of our commits `when` selects (1-based), so ours gets the 409. */
    function interleave(rig: NativeRig, when: (ours: number) => boolean) {
      const peer = (rig.peer as NonNullable<NativeRig["peer"]>)();
      let landed = 0;
      (rig.hooks as NonNullable<NativeRig["hooks"]>).beforeCommit = async (
        ours,
      ) => {
        if (when(ours)) await foreign(peer, ++landed);
      };
      return () => landed;
    }

    it("retries a 409 (another writer committed first) against fresh metadata, once per batch", async () => {
      const { s, rig } = await archivalRig();
      // our first commit of each batch loses the race (our commits 1 and 3), the retries win
      const landed = interleave(rig, (ours) => ours === 1 || ours === 3);
      await s.worker().run(projectId);
      expect(landed()).toBe(2);
      await expectArchivedExactlyOnce(
        s,
        s.fixture.old.map((e) => e.eventId),
      );
      await expectTableSound(rig);
      const ids = (await snapshots(rig)).map(
        (x) => x.summary[BATCH_ID_PROPERTY],
      );
      expect(ids.filter((id) => id?.startsWith("foreign-"))).toHaveLength(2);
      expect(ids.filter((id) => id?.startsWith("1/"))).toHaveLength(2);
    });

    it("gives up after the retry bound, crashes the worker, and the takeover archives exactly once", async () => {
      const { s, rig } = await archivalRig();
      // a foreign commit lands before each of the six attempts of the first batch's commit
      interleave(rig, (ours) => ours <= 6);
      await expect(s.worker().run(projectId)).rejects.toBeInstanceOf(
        CommitExhaustedError,
      );
      (rig.hooks as NonNullable<NativeRig["hooks"]>).beforeCommit = undefined;
      await recover(s);
      await expectArchivedExactlyOnce(
        s,
        s.fixture.old.map((e) => e.eventId),
      );
      await expectTableSound(rig);
    });

    it("recognises its own commit after a lost response (applied, then lost), without appending twice", async () => {
      const { s, rig } = await archivalRig();
      await resetFaults(rig);
      await armCell(rig, { op: "catalog.commit", nth: 1, when: "after" });
      const result = await s.worker({ faults: rig.faults }).run(projectId);
      // the append reloads the table, finds its batch id and returns: no crash, one snapshot
      expect(result.status).toBe("done");
      expect(await firedCount(rig)).toBe(1);
      await expectArchivedExactlyOnce(
        s,
        s.fixture.old.map((e) => e.eventId),
      );
      expect(
        (await snapshots(rig)).filter(
          (x) => x.summary[BATCH_ID_PROPERTY] === "1/0",
        ),
      ).toHaveLength(1);
      await expectTableSound(rig);
    });

    it("re-sends a commit whose request was lost (dropped before it applied), once", async () => {
      const { s, rig } = await archivalRig();
      await resetFaults(rig);
      await armCell(rig, { op: "catalog.commit", nth: 1, when: "before" });
      const result = await s.worker({ faults: rig.faults }).run(projectId);
      expect(result.status).toBe("done");
      expect(await firedCount(rig)).toBe(1);
      await expectArchivedExactlyOnce(
        s,
        s.fixture.old.map((e) => e.eventId),
      );
      await expectTableSound(rig);
    });
  });

  // -------------------------- 4. Verification "Erasure (M4)" (a) to (e)

  describe(`Verification Erasure (a) to (e) on the native table (${lane.name})`, () => {
    it("masks with deletion vectors only, rewrites the files, and leaves no byte of the subject", async () => {
      const run = await erasureRig();
      const { e, rig } = run;
      const { blobs, keyOf } = rig as Required<
        Pick<NativeRig, "blobs" | "keyOf">
      >;
      const created = await e.service.request(projectId, {
        kind: "email",
        value: SUBJECT,
      });
      // the archived rows hold the subject's address before anything ran: the scan can see it
      expect((await rig.store.scanForSubject(SUBJECT)).length).toBeGreaterThan(
        0,
      );
      const worker = e.worker();
      let current = created;
      while (current.state !== "archive-masked") {
        const next = await worker.step(current);
        if (!next) throw new Error(`stuck in ${current.state}`);
        current = next;
      }
      // (a) the federated read returns nothing for the subject right after the mask
      for (const id of ["arch-s1", "arch-s2"] as EventId[])
        expect(await e.s.archive.getEvent(projectId, id)).toBeNull();
      expect(
        (await e.s.archive.query({ projectId, limit: 100 })).items.map(
          (i) => i.eventId,
        ),
      ).toEqual(["arch-b1"]);
      // (b) the mask snapshot adds Puffin deletion vectors and no data file
      const metadata = await (
        rig.metadata as NonNullable<NativeRig["metadata"]>
      )();
      const mask = (metadata.snapshots ?? []).find(
        (s) => String(s["snapshot-id"]) === current.maskSnapshotId,
      );
      expect(mask, "mask snapshot").toBeDefined();
      expect(mask?.summary?.[ERASURE_ID_PROPERTY]).toBe(created.id);
      expect(mask?.summary?.["added-data-files"] ?? "0").toBe("0");
      const list = await readManifestList(
        await readAllBytes(
          (await blobs.get(
            keyOf(String(mask?.["manifest-list"])),
          )) as ReadableStream,
        ),
      );
      const added = list.manifests.filter(
        (m) => String(m.addedSnapshotId) === current.maskSnapshotId,
      );
      expect(added.length).toBeGreaterThan(0);
      for (const manifest of added) {
        expect(manifest.content, "added manifests are delete manifests").toBe(
          1,
        );
        const entries = (
          await readManifest(
            await readAllBytes(
              (await blobs.get(keyOf(manifest.manifestPath))) as ReadableStream,
            ),
          )
        ).entries;
        expect(entries.length).toBeGreaterThan(0);
        for (const entry of entries)
          expect(entry.dataFile.fileFormat.toLowerCase()).toBe("puffin");
      }
      // the masked rows are still physically there (positive control for the scan below)
      expect((await rig.store.scanForSubject(SUBJECT)).length).toBeGreaterThan(
        0,
      );
      const erased = await worker.step(current);
      expect(erased?.state).toBe("archive-erased");
      // the rewrite replaced the files, but an older snapshot still reaches the originals until expiry
      expect((await rig.store.scanForSubject(SUBJECT)).length).toBeGreaterThan(
        0,
      );
      // (c) the completion pass expires snapshots; a decoding scan of every object finds nothing,
      // (d) the other user's events are intact, and (e) is the lease cases of the suite above
      e.s.clock.advance(100_001);
      const done = await worker.step(erased as typeof created);
      expect(done?.state).toBe("done");
      await expectErased(run, created.id);
      expect(
        await e.s.archive.getEvent(projectId, "arch-b1" as EventId),
      ).toMatchObject({
        eventId: "arch-b1",
        user: { email: "bystander@example.org" },
      });
      await expectTableSound(rig);
    });
  });

  // ------------------------------------------- 5. maintenance interaction

  describe(`maintenance interaction on the native table (${lane.name})`, () => {
    it("an erasure racing an archival batch whose files are written but not committed still ends clean", async () => {
      const run = await erasureRig();
      const { e, rig } = run;
      const created = await e.service.request(projectId, {
        kind: "email",
        value: SUBJECT,
      });
      await e.addEvent("late", "2024-01-01T00:03:00.000Z", SUBJECT);
      // the archival holder scanned the subject's late row, wrote its files and parks before its commit
      const reached = latch();
      const release = latch();
      const stale = e.s
        .worker({
          archive: (rig.peer as NonNullable<NativeRig["peer"]>)({
            gate: async () => {
              reached.open();
              await release.promise;
            },
          }),
        })
        .run(projectId);
      await reached.promise;
      e.s.clock.advance(2 * 60_000 + 1);
      await e.worker({ retentionSec: 3600 }).run();
      expect((await e.request(created.id)).state).toBe("archive-erased");
      expect(
        await e.s.archive.getEvent(projectId, "late" as EventId),
      ).toBeNull();
      // the holder wakes: its commit loses the race to the DV and rewrite commits, retries, and lands
      release.open();
      expect((await stale).status).toBe("lost");
      expect(
        await e.s.archive.getEvent(projectId, "late" as EventId),
      ).not.toBeNull();
      // the completion pass finds the late row (it is at or before the request) and erases it
      e.s.clock.advance(3601_000);
      await e.worker({ retentionSec: 3600 }).run();
      expect((await e.request(created.id)).state).toBe("done");
      expect(
        await e.s.archive.getEvent(projectId, "late" as EventId),
      ).toBeNull();
      await expectErased(run, created.id);
      await expectTableSound(rig);
    });

    async function maskedTable() {
      const run = await erasureRig();
      const { e, rig } = run;
      const masked = await rig.store.deleteWhere({
        erasureId: "m1" as ErasureId,
        projectId,
        selector: {
          kind: "eventIds",
          eventIds: ["arch-s1", "arch-s2"] as EventId[],
        },
        before: e.s.clock.now(),
      });
      expect(masked.files.length).toBeGreaterThan(0);
      return { ...run, masked };
    }

    it("expiry while a rewrite is in flight keeps the rewrite's files, and the rewrite then lands", async () => {
      const { e, rig, masked } = await maskedTable();
      const reached = latch();
      const release = latch();
      const slow = (rig.peer as NonNullable<NativeRig["peer"]>)({
        gate: async () => {
          reached.open();
          await release.promise;
        },
      });
      const erase = slow.hardErase({
        erasureId: "m1" as ErasureId,
        files: masked.files,
      });
      await reached.promise;
      // the rewritten files exist, no snapshot reaches them yet; an expiry now must not take them
      e.s.clock.advance(60_000);
      await rig.store.expireSnapshots(
        new Date(
          Date.parse(e.s.clock.now()) + 3_600_000,
        ).toISOString() as Timestamp,
      );
      release.open();
      await erase;
      await expectTableSound(rig);
      expect(
        (await e.s.archive.query({ projectId, limit: 100 })).items.map(
          (i) => i.eventId,
        ),
      ).toEqual(["arch-b1"]);
      e.s.clock.advance(60_000);
      await rig.store.expireSnapshots(e.s.clock.now());
      expect(await rig.store.scanForSubject(SUBJECT)).toEqual([]);
    });

    it("an expiry that crashes between its commit and its deletes leaves files the next expiry and the sweep remove", async () => {
      const { e, rig, masked } = await maskedTable();
      await rig.store.hardErase({
        erasureId: "m1" as ErasureId,
        files: masked.files,
      });
      await resetFaults(rig);
      await armCell(rig, { op: "store.blob.delete", nth: 1, when: "before" });
      e.s.clock.advance(60_000);
      // the snapshots are removed by the commit; the first delete of what they reached crashes
      await rig.store
        .expireSnapshots(e.s.clock.now())
        .catch((error: unknown) => tolerate(rig, error));
      expect(await firedCount(rig)).toBe(1);
      await disarmFaults(rig);
      // the leftovers are unreferenced; past the orphan grace the next expiry and the sweep take them
      e.s.clock.advance(3 * 3_600_000);
      await rig.store.expireSnapshots(e.s.clock.now());
      await rig.store.sweepOrphans({ graceMs: 3_600_000 });
      expect(await rig.store.scanForSubject(SUBJECT)).toEqual([]);
      expect(
        (await rig.store.sweepOrphans({ graceMs: 3_600_000 })).deleted,
      ).toEqual([]);
      await expectTableSound(rig);
    });

    it("negative control: an expiry with no grace takes an in-flight rewrite's files, which is why the grace exceeds the lease", async () => {
      const { e, rig, masked } = await maskedTable();
      const reached = latch();
      const release = latch();
      const peer = rig.peer as NonNullable<NativeRig["peer"]>;
      const slow = peer({
        gate: async () => {
          reached.open();
          await release.promise;
        },
      });
      const erase = slow.hardErase({
        erasureId: "m1" as ErasureId,
        files: masked.files,
      });
      await reached.promise;
      e.s.clock.advance(60_000);
      await peer({ orphanGraceMs: 0 }).expireSnapshots(e.s.clock.now());
      release.open();
      await erase;
      await expect(expectTableSound(rig)).rejects.toThrow();
    });

    it("the orphan sweep and an expiry leave an append's uploads alone while its grace holds", async () => {
      const { s, rig } = await archivalRig(2);
      const keys = rig.keys as NonNullable<NativeRig["keys"]>;
      const reached = latch();
      const release = latch();
      const slow = (rig.peer as NonNullable<NativeRig["peer"]>)({
        gate: async () => {
          reached.open();
          await release.promise;
        },
      });
      const events = [0, 1].map((i) => ({
        projectId,
        eventId: `inflight${i}` as EventId,
        issueId: "i" as IssueId,
        timestamp: `2024-01-01T00:00:0${i}.000Z` as Timestamp,
        receivedAt: `2024-01-01T00:00:0${i}.000Z` as Timestamp,
        level: "error" as const,
        tags: {},
        payload: { i },
      }));
      const day = "2024-01-01" as Day;
      const append = slow.append({
        batchId: "inflight",
        dayRange: [day, day],
        rows: events,
      });
      await reached.promise;
      // the sweep and the expiry write their own small state objects (`intents.ts`)
      const warehouse = async () =>
        (await keys("")).filter((k) => !k.includes("/errtraq/intent-state/"))
          .length;
      const uploaded = await warehouse();
      expect(uploaded).toBeGreaterThan(0);
      s.clock.advance(60_000);
      const swept = await rig.store.sweepOrphans({ graceMs: 3_600_000 });
      expect(swept.deleted).toEqual([]);
      await rig.store.expireSnapshots(s.clock.now());
      expect(await warehouse()).toBe(uploaded);
      release.open();
      await append;
      expect(await rig.store.hasBatch("inflight", [day, day])).toBe(true);
      await expectTableSound(rig);
    });
  });
}
