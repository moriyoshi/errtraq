// Intent records (design note ARCHIVE_SWEEP_BOUND_DESIGN.md, option B): the invariants of the
// per-tick orphan sweep, the crash cells of each write path, the expiry guard, the per-tick bound
// and the daily full sweep. Node, in-memory REST catalog and objects.
import type {
  BlobStore,
  Day,
  ErasureId,
  EventId,
  IssueId,
  ProjectId,
  StoredEvent,
  Timestamp,
} from "@moriyoshi/errtraq-core";
import {
  FakeClock,
  type FaultPlan,
  MemoryBlobStore,
} from "@moriyoshi/errtraq-testing";
import { describe, expect, it } from "vitest";
import type { TableMetadata } from "../catalog/types.js";
import { readAllBytes, s3LocationMapper } from "./blob-io.js";
import { openIntentLog, parseIntent, recordExpiry } from "./intents.js";
import { readManifest, readManifestList } from "./manifest.js";
import { objectNonce } from "./names.js";
import type { NativeArchiveStore } from "./store.js";
import { fakeCatalog } from "./test-support/fake-catalog.js";
import {
  buildLocalRig,
  type NativeRig,
  type RigOptions,
} from "./test-support/rig.js";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const START = "2024-03-01T00:00:00.000Z";
const project = "1" as ProjectId;
const DAY_RANGE: [Day, Day] = ["2024-03-01" as Day, "2024-03-01" as Day];
const LOCATION = "s3://wh/ns/events";
const INTENTS = "ns/events/errtraq/intents/";
const STATE = "ns/events/errtraq/intent-state/";

const event = (id: string, n: number, who = "s@example.org"): StoredEvent => ({
  projectId: project,
  eventId: id as EventId,
  issueId: "i" as IssueId,
  timestamp: `2024-03-01T10:00:${String(n).padStart(2, "0")}.000Z` as Timestamp,
  receivedAt:
    `2024-03-01T10:00:${String(n).padStart(2, "0")}.000Z` as Timestamp,
  level: "error",
  tags: {},
  payload: { id },
  user: { email: who },
});
const rows = (prefix: string, count = 2) =>
  Array.from({ length: count }, (_, i) => event(`${prefix}${i}`, i));
const email = (value: string) =>
  ({
    kind: "reduced",
    keys: [{ field: "email", version: "identity", digest: value }],
  }) as const;

interface Harness {
  rig: NativeRig;
  clock: FakeClock;
  store: NativeArchiveStore;
  blobs: MemoryBlobStore;
  alerts: Array<{ message: string; fields: Record<string, unknown> }>;
  /** Keys of the warehouse under a prefix. */
  keys(prefix?: string): Promise<string[]>;
  /** Data and metadata objects (what the catalog and the sweeps see). */
  objects(): Promise<string[]>;
  metadata(): Promise<TableMetadata>;
}

async function harness(
  options: {
    blobs?: MemoryBlobStore;
    storeOptions?: RigOptions["storeOptions"];
  } = {},
): Promise<Harness> {
  const clock = new FakeClock(START);
  const fake = fakeCatalog();
  const blobs = options.blobs ?? new MemoryBlobStore();
  const alerts: Harness["alerts"] = [];
  const rig = await buildLocalRig({
    options: {
      clock,
      fileRows: 2,
      storeOptions: {
        onAlert: (message, fields) => void alerts.push({ message, fields }),
        ...options.storeOptions,
      },
    },
    catalog: (wrap) => fake.clientOver(wrap),
    blobs,
    locations: s3LocationMapper({ bucket: "wh" }),
    namespace: "ns",
    metadata: async () => fake.tables.get("ns.events") as TableMetadata,
  });
  rig.faults.reset();
  const keys = async (prefix = "") =>
    (rig.keys as NonNullable<typeof rig.keys>)(prefix);
  return {
    rig,
    clock,
    store: rig.store as unknown as NativeArchiveStore,
    blobs,
    alerts,
    keys,
    objects: async () => [
      ...(await keys("ns/events/data/")),
      ...(await keys("ns/events/metadata/")),
    ],
    metadata: () => (rig.metadata as NonNullable<typeof rig.metadata>)(),
  };
}

const keyOf = (location: string) => location.replace("s3://wh/", "");

/** Everything the snapshots of the table reach: lists, manifests and the files they name. */
async function reachable(h: Harness): Promise<Set<string>> {
  const out = new Set<string>();
  for (const snapshot of (await h.metadata()).snapshots ?? []) {
    const listKey = keyOf(snapshot["manifest-list"] as string);
    out.add(listKey);
    const list = await readManifestList(
      await readAllBytes((await h.blobs.get(listKey)) as ReadableStream),
    );
    for (const manifest of list.manifests) {
      const key = keyOf(manifest.manifestPath);
      out.add(key);
      for (const entry of (
        await readManifest(
          await readAllBytes((await h.blobs.get(key)) as ReadableStream),
        )
      ).entries)
        out.add(keyOf(entry.dataFile.filePath));
    }
  }
  return out;
}

/** The warehouse holds exactly what the table reaches, and no intent is left. */
async function expectClean(h: Harness, label: string) {
  const reached = await reachable(h);
  const objects = (await h.objects()).filter(
    (k) => !k.endsWith(".metadata.json"),
  );
  const strays = objects.filter((k) => !reached.has(k));
  expect(strays, `${label}: stray objects`).toEqual([]);
  for (const key of reached)
    expect(await h.blobs.head(key), `${label}: ${key}`).not.toBeNull();
  expect(await h.keys(INTENTS), `${label}: intents`).toEqual([]);
}

async function intentRecords(h: Harness) {
  const out = [];
  for (const key of await h.keys(INTENTS)) {
    const record = parseIntent(
      await readAllBytes((await h.blobs.get(key)) as ReadableStream),
    );
    out.push({ key, record });
  }
  return out;
}

async function crash(
  h: Harness,
  plan: FaultPlan,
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

const append = (h: Harness, id: string, count = 2) =>
  h.store.append({ batchId: id, dayRange: DAY_RANGE, rows: rows(id, count) });
const sweep = (
  h: Harness,
  options: Parameters<NativeArchiveStore["sweepOrphans"]>[0] = {},
) => h.store.sweepOrphans({ graceMs: HOUR, fullSweep: "skip", ...options });

// ---------------------------------------------------------------------------

describe("intent records: write-ahead of every object", () => {
  /** A blob store that checks, at every put, that an intent already names the object. */
  class CheckingBlobs extends MemoryBlobStore {
    readonly undeclared: string[] = [];
    readonly intentPuts: string[] = [];
    override async put(
      key: string,
      body: Uint8Array | ReadableStream<Uint8Array>,
      metadata?: { contentType?: string; size?: number },
    ): Promise<void> {
      if (key.includes("/errtraq/intents/")) this.intentPuts.push(key);
      else if (/\/(data|metadata)\//.test(key)) {
        const declared = new Set<string>();
        for (const intent of (await this.list(INTENTS, undefined, 1000))
          .items) {
          const record = parseIntent(
            await readAllBytes((await this.get(intent)) as ReadableStream),
          );
          for (const k of record?.data ?? []) declared.add(k);
          for (const k of record?.manifests ?? []) declared.add(k);
          for (const list of record?.lists ?? []) declared.add(list.key);
        }
        if (!declared.has(key)) this.undeclared.push(key);
      }
      return super.put(key, body, metadata);
    }
  }

  it("names every appended object in an intent put before it, across a 409 retry, and leaves none behind", async () => {
    const blobs = new CheckingBlobs();
    const h = await harness({ blobs });
    // a competing commit lands between our load and our first commit: one retry, two lists
    let raced = false;
    (h.rig.hooks as NonNullable<typeof h.rig.hooks>).beforeCommit =
      async () => {
        if (raced) return;
        raced = true;
        await h.rig.peer?.()?.append({
          batchId: "competitor",
          dayRange: DAY_RANGE,
          rows: rows("c"),
        });
      };
    await append(h, "mine");
    expect(blobs.undeclared).toEqual([]);
    expect((await h.metadata()).snapshots).toHaveLength(2);
    // a retry leaves the attempts' intents for the sweep; nothing is deleted behind its back
    const lists = (await intentRecords(h)).flatMap(
      (r) => r.record?.lists ?? [],
    );
    expect(lists.length).toBeGreaterThanOrEqual(2);
    // none of the intents is inside the prefixes the catalog owns
    expect(
      (await h.keys("ns/events/data/")).concat(
        await h.keys("ns/events/metadata/"),
      ),
    ).not.toContainEqual(expect.stringContaining("intents"));
    h.clock.advance(2 * HOUR);
    const swept = await sweep(h);
    expect(swept.deleted).toHaveLength(1); // the losing attempt's list
    await expectClean(h, "after the sweep");
    expect(await h.store.hasBatch("mine", DAY_RANGE)).toBe(true);
  });

  it("clears the intents of a single-attempt append at once, and declares deletes and rewrites too", async () => {
    const blobs = new CheckingBlobs();
    const h = await harness({ blobs });
    await append(h, "seed", 4);
    expect(await h.keys(INTENTS)).toEqual([]);
    // data and manifest in one intent, then the list: two puts and two deletes per append
    expect(blobs.intentPuts.length).toBe(2);
    const erased = await h.store.deleteWhere({
      erasureId: "x1" as ErasureId,
      projectId: project,
      selector: email("s@example.org"),
      before: "2024-03-01T10:00:59.000Z" as Timestamp,
    });
    expect(erased.files.length).toBeGreaterThan(0);
    expect(await h.keys(INTENTS), "after deleteWhere").toEqual([]);
    await h.store.hardErase({
      erasureId: "x1" as ErasureId,
      files: erased.files,
    });
    expect(blobs.undeclared).toEqual([]);
    expect(await h.keys(INTENTS)).toEqual([]);
    // the record of the intent writes: one object per phase, never a rewrite of one key
    expect(new Set(blobs.intentPuts).size).toBe(blobs.intentPuts.length);
  });

  it("aborts before any upload when the intent cannot be put", async () => {
    const h = await harness();
    const outcome = await crash(
      h,
      { op: "store.blob.put", nth: 1, when: "before" },
      () => append(h, "b"),
    );
    expect(outcome).toBe("failed");
    expect(await h.keys("")).toEqual([]);
  });
});

describe("crash cells: every put, delete and commit of each write path", () => {
  type Cell = { op: string; nth: number; when: "before" | "after" };
  const cellsOf = (calls: Record<string, number>): Cell[] =>
    Object.entries(calls)
      .filter(([op]) =>
        /^(store\.blob\.(put|delete)|catalog\.commit)$/.test(op),
      )
      .flatMap(([op, count]) =>
        Array.from({ length: count }, (_, i) =>
          (["before", "after"] as const).map((when) => ({
            op,
            nth: i + 1,
            when,
          })),
        ).flat(),
      );

  /**
   * Runs `work` once to count its calls, then once per cell with a crash there; each run is
   * finished by `retry` (what the caller would do) or left, then swept after the grace.
   */
  async function matrix(options: {
    prepare(h: Harness): Promise<unknown>;
    work(h: Harness, prepared: unknown): Promise<unknown>;
    expectCommitted?(h: Harness): Promise<void>;
  }) {
    const dry = await harness();
    const prepared = await options.prepare(dry);
    dry.rig.faults.reset();
    await options.work(dry, prepared);
    const cells = cellsOf(dry.rig.faults.calls());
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
    return cells.length;
  }

  it("append", async () => {
    const count = await matrix({
      prepare: async () => undefined,
      work: (h) => append(h, "b1"),
      expectCommitted: async (h) =>
        expect(await h.store.hasBatch("b1", DAY_RANGE)).toBe(true),
    });
    // before the intent put, after some uploads, after the commit, after the intent delete
    expect(count).toBeGreaterThanOrEqual(14);
  });

  it("deletion-vector commit", async () => {
    await matrix({
      prepare: async (h) => append(h, "seed", 4),
      work: (h) =>
        h.store.deleteWhere({
          erasureId: "x1" as ErasureId,
          projectId: project,
          selector: email("s@example.org"),
          before: "2024-03-01T10:00:59.000Z" as Timestamp,
        }),
    });
  });

  it("physical erasure", async () => {
    await matrix({
      prepare: async (h) => {
        await append(h, "seed", 4);
        return (
          await h.store.deleteWhere({
            erasureId: "x1" as ErasureId,
            projectId: project,
            selector: email("s@example.org"),
            before: "2024-03-01T10:00:59.000Z" as Timestamp,
          })
        ).files;
      },
      work: (h, files) =>
        h.store.hardErase({
          erasureId: "x1" as ErasureId,
          files: files as string[],
        }),
    });
  });
});

describe("the per-tick sweep decides from the metadata alone", () => {
  /** An append that crashed after its first upload: an intent and a data file, no commit. */
  async function crashedAppend(h: Harness, id: string) {
    await crash(h, { op: "store.blob.put", nth: 2, when: "after" }, () =>
      append(h, id),
    );
    expect(h.rig.faults.fired.length).toBe(1);
  }

  it("lists the intent prefix and nothing under data/ or metadata/, and reads no manifest", async () => {
    const h = await harness();
    await append(h, "kept", 4);
    await crashedAppend(h, "lost");
    h.clock.advance(2 * HOUR);
    h.rig.faults.reset();
    const swept = await sweep(h);
    expect(swept.deleted).toHaveLength(2); // the data file and the manifest name (never uploaded)
    const calls = h.rig.faults.calls();
    // one list of the intent prefix; the table is loaded, but no object read but the intents
    expect(calls["store.blob.list"]).toBe(2);
    // the intent, and the expiry marker that tells whether a missing witness can be trusted
    expect(calls["store.blob.get"]).toBe(1);
    await expectClean(h, "sweep");
    expect(await h.store.hasBatch("kept", DAY_RANGE)).toBe(true);
  });

  it("touches only operations older than the grace", async () => {
    const h = await harness();
    await crashedAppend(h, "young");
    h.clock.advance(HOUR - 1);
    expect((await sweep(h)).deleted).toEqual([]);
    expect(await h.keys(INTENTS)).not.toEqual([]);
    h.clock.advance(2);
    expect((await sweep(h)).deleted).toHaveLength(2);
    await expectClean(h, "after the grace");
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
    expect(await intentRecords(h)).not.toEqual([]);
    h.clock.advance(3 * HOUR);
    // another writer is between its uploads and its commit while the sweep runs
    let reached!: () => void;
    const parked = new Promise<void>((resolve) => {
      reached = resolve;
    });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const other = (h.rig.peer as NonNullable<typeof h.rig.peer>)({
      gate: async () => {
        reached();
        await gate;
      },
    });
    const pending = other.append({
      batchId: "other",
      dayRange: DAY_RANGE,
      rows: rows("o"),
    });
    await parked;
    const before = await h.objects();
    const swept = await sweep(h);
    expect(swept.deleted).toEqual([]);
    expect(swept.intents.committed).toBe(1);
    // the committed operation's objects are all still there, so is the in-flight upload
    expect(await h.objects()).toEqual(before);
    release();
    await pending;
    expect(await h.store.hasBatch("committed", DAY_RANGE)).toBe(true);
    expect(await h.store.hasBatch("other", DAY_RANGE)).toBe(true);
    h.clock.advance(3 * HOUR);
    await sweep(h);
    await expectClean(h, "end");
  });

  it("bounds the operations per call and takes the oldest first", async () => {
    const h = await harness();
    const created: string[] = [];
    for (let i = 0; i < 5; i++) {
      await crashedAppend(h, `lost${i}`);
      created.push(...(await h.keys("ns/events/data/")));
      h.clock.advance(1_000);
    }
    h.clock.advance(3 * HOUR);
    const dataOf = async () => (await h.keys("ns/events/data/")).sort();
    const all = await dataOf();
    expect(all).toHaveLength(5);
    const first = await sweep(h, { maxIntents: 2 });
    expect(first.intents.resolved).toBe(2);
    // data file names start with their creation time: the two oldest are the ones gone
    expect(await dataOf()).toEqual(all.slice(2));
    expect((await sweep(h, { maxIntents: 2 })).intents.resolved).toBe(2);
    expect(await dataOf()).toEqual(all.slice(4));
    expect((await sweep(h, { maxIntents: 2 })).intents.resolved).toBe(1);
    expect(await h.objects()).toEqual([]);
    expect(await h.keys(INTENTS)).toEqual([]);
  });

  it("leaves an operation older than the retention window minus the margin alone, and reports it", async () => {
    const h = await harness();
    await append(h, "kept", 2);
    await crashedAppend(h, "ancient");
    const objects = await h.objects();
    h.clock.advance(6 * DAY + HOUR); // past 7 days minus the 1 day margin
    const swept = await sweep(h);
    expect(swept.deleted).toEqual([]);
    expect(swept.intents.expired).toHaveLength(1);
    expect(h.alerts.map((a) => a.message).join("\n")).toContain("retention");
    expect(await h.objects()).toEqual(objects);
    expect(await intentRecords(h)).not.toEqual([]);
    // the full sweep reads reachability from the manifests: it is the authority for these
    const full = await sweep(h, { fullSweep: "force" });
    expect(full.deleted).toHaveLength(1);
    await expectClean(h, "after the full sweep");
    expect(await h.store.hasBatch("kept", DAY_RANGE)).toBe(true);
  });

  it("honours a configured retention", async () => {
    const h = await harness({ storeOptions: { snapshotRetentionDays: 2 } });
    await crashedAppend(h, "lost");
    h.clock.advance(DAY + HOUR); // 2 days minus the 1 day margin
    expect((await sweep(h)).intents.expired).toHaveLength(1);
  });

  it("never reads a missing witness as 'never committed' after an expiry reached back past the operation", async () => {
    const h = await harness();
    // operation A commits and leaves its intents; B commits after it; an expiry removes A's snapshot
    await crash(h, { op: "store.blob.delete", nth: 1, when: "before" }, () =>
      append(h, "a", 2),
    );
    h.clock.advance(HOUR);
    await append(h, "b", 2);
    h.clock.advance(HOUR);
    await h.store.expireSnapshots(h.clock.now());
    expect(((await h.metadata()).snapshots ?? []).length).toBe(1);
    h.clock.advance(3 * HOUR);
    const swept = await sweep(h);
    expect(swept.deleted).toEqual([]);
    expect(swept.intents.undecided).toHaveLength(1);
    // A's rows are in the retained snapshot's files: they still read
    expect(await h.store.hasBatch("a", DAY_RANGE)).toBe(true);
    expect(await h.store.hasBatch("b", DAY_RANGE)).toBe(true);
    const full = await sweep(h, { fullSweep: "force" });
    expect(full.deleted).toEqual([]);
    expect(await h.store.hasBatch("a", DAY_RANGE)).toBe(true);
    await expectClean(h, "after the full sweep");
  });

  it("decides a crashed operation again once the expiry marker is older than it", async () => {
    const h = await harness();
    await append(h, "b", 2);
    h.clock.advance(HOUR);
    await h.store.expireSnapshots(h.clock.now()); // nothing to remove, no marker
    await crashedAppend(h, "lost");
    h.clock.advance(3 * HOUR);
    expect((await sweep(h)).intents.resolved).toBe(1);
  });

  it("leaves an unparseable, unknown-version or foreign intent alone and reports it", async () => {
    const h = await harness();
    await crashedAppend(h, "lost");
    const old = objectNonce(Date.parse(START));
    const put = (key: string, text: string) =>
      h.blobs.put(key, new TextEncoder().encode(text));
    await put(`${INTENTS}${old}/0001.json`, "{not json");
    const future = objectNonce(Date.parse(START) + 1);
    await put(
      `${INTENTS}${future}/0001.json`,
      JSON.stringify({ v: 2, op: future, createdAt: 1, everything: true }),
    );
    // a valid record that names an object outside the table's data and metadata
    const foreign = objectNonce(Date.parse(START) + 2);
    await h.blobs.put("ns/events/other/precious.parquet", new Uint8Array([1]));
    await put(
      `${INTENTS}${foreign}/0001.json`,
      JSON.stringify({
        v: 1,
        op: foreign,
        createdAt: Date.parse(START) + 2,
        data: ["ns/events/other/precious.parquet"],
        manifests: [],
        lists: [],
      }),
    );
    await put(`${INTENTS}garbage.json`, "{}");
    h.clock.advance(3 * HOUR);
    const swept = await sweep(h);
    expect(swept.intents.resolved).toBe(1); // only the real crashed operation
    expect(swept.intents.corrupt).toHaveLength(4);
    expect(
      await h.blobs.head("ns/events/other/precious.parquet"),
    ).not.toBeNull();
    // moved aside after the report, so they cannot fill the per-tick budget; the stray name stays
    expect((await h.keys(INTENTS)).length).toBe(1);
    expect((await h.keys("ns/events/errtraq/intents-corrupt/")).length).toBe(3);
    expect(h.alerts.map((a) => a.message).join("\n")).toContain("unreadable");
  });
});

describe("expiry markers and corrupt operations", () => {
  const markerKey = (cutoffMs: number) =>
    `${STATE}expiries/${objectNonce(cutoffMs)}.json`;
  const locs = s3LocationMapper({ bucket: "wh" });

  it("keeps the highest cutoff when a lower one is written after it", async () => {
    const h = await harness();
    const start = Date.parse(START);
    // an erasure's expiry (cutoff now) and a housekeeping one (7 days earlier) interleave:
    // the lower one lands last
    await recordExpiry(h.blobs, locs, LOCATION, start + 3 * HOUR);
    await recordExpiry(h.blobs, locs, LOCATION, start - 7 * DAY);
    // an operation that committed after the lower cutoff and whose snapshot the higher expiry removed
    await crash(h, { op: "store.blob.delete", nth: 1, when: "before" }, () =>
      append(h, "b", 2),
    );
    h.clock.advance(HOUR);
    await append(h, "c", 2);
    h.clock.advance(3 * HOUR);
    await h.store.expireSnapshots(h.clock.now());
    h.clock.advance(HOUR);
    expect(((await h.metadata()).snapshots ?? []).length).toBe(1);
    const swept = await sweep(h);
    expect(swept.deleted).toEqual([]);
    expect(swept.intents.undecided.length).toBeGreaterThan(0);
    expect(await h.store.hasBatch("b", DAY_RANGE)).toBe(true);
    expect(await h.store.hasBatch("c", DAY_RANGE)).toBe(true);
  });

  it("treats a marker whose name does not parse as an expiry that may reach any operation", async () => {
    const h = await harness();
    await crash(h, { op: "store.blob.put", nth: 2, when: "after" }, () =>
      append(h, "lost"),
    );
    await h.blobs.put(`${STATE}expiries/garbage.json`, new Uint8Array([1]));
    h.clock.advance(3 * HOUR);
    const swept = await sweep(h);
    expect(swept.deleted).toEqual([]);
    expect(swept.intents.undecided).toHaveLength(1);
  });

  it("prunes markers older than the horizon, a few per call, and keeps the rest", async () => {
    const h = await harness();
    const start = Date.parse(START);
    for (let i = 0; i < 15; i++)
      await h.blobs.put(markerKey(start - 30 * DAY - i), new Uint8Array([1]));
    const recent = markerKey(start - HOUR);
    await h.blobs.put(recent, new Uint8Array([1]));
    const left = async () => (await h.keys(`${STATE}expiries/`)).length;
    await sweep(h);
    expect(await left()).toBe(15 + 1 - 10);
    await sweep(h);
    expect(await left()).toBe(1);
    expect(await h.blobs.head(recent)).not.toBeNull();
  });

  it("does not let unreadable operations fill the per-tick budget", async () => {
    const h = await harness();
    const start = Date.parse(START);
    for (let i = 0; i < 4; i++) {
      const op = objectNonce(start - 10 * HOUR + i);
      await h.blobs.put(
        `${INTENTS}${op}/0001.json`,
        new TextEncoder().encode("{broken"),
      );
    }
    await crash(h, { op: "store.blob.put", nth: 2, when: "after" }, () =>
      append(h, "lost"),
    );
    h.clock.advance(3 * HOUR);
    const first = await sweep(h, { maxIntents: 2 });
    expect(first.intents.corrupt).toHaveLength(2);
    const second = await sweep(h, { maxIntents: 2 });
    expect(second.intents.corrupt).toHaveLength(2);
    // the corrupt head is out of the way: the real operation is reached
    const third = await sweep(h, { maxIntents: 2 });
    expect(third.intents.resolved).toBe(1);
    expect((await h.keys("ns/events/errtraq/intents-corrupt/")).length).toBe(4);
  });
});

describe("the full sweep", () => {
  it("runs at most once a day, on top of the intent sweep", async () => {
    const h = await harness();
    await append(h, "kept", 2);
    const names = [0, 1].map(
      (offset) =>
        `ns/events/data/received_at_day=2024-03-01/${objectNonce(Date.parse(START) + offset)}.parquet`,
    );
    const stray = (i: number) => names[i] as string;
    // written before intents existed: no intent names it
    await h.blobs.put(stray(0), new Uint8Array([1]));
    h.clock.advance(2 * HOUR);
    const first = await h.store.sweepOrphans({ graceMs: HOUR });
    expect(first.fullSweep).toBe(true);
    expect(first.deleted).toEqual([stray(0)]);
    expect(await h.blobs.head(`${STATE}full-sweep.json`)).not.toBeNull();
    // a second orphan within the day waits
    await h.blobs.put(stray(1), new Uint8Array([1]));
    h.clock.advance(2 * HOUR);
    const second = await h.store.sweepOrphans({ graceMs: HOUR });
    expect(second.fullSweep).toBe(false);
    expect(second.deleted).toEqual([]);
    expect(await h.blobs.head(stray(1))).not.toBeNull();
    // listings: the intent prefix only
    h.rig.faults.reset();
    await h.store.sweepOrphans({ graceMs: HOUR });
    expect(h.rig.faults.calls()["store.blob.list"]).toBe(2);
    h.clock.advance(DAY);
    const third = await h.store.sweepOrphans({ graceMs: HOUR });
    expect(third.fullSweep).toBe(true);
    expect(third.deleted).toEqual([stray(1)]);
  });

  it("skips every key a live intent names, and every key of a committed table", async () => {
    const h = await harness();
    await append(h, "kept", 2);
    h.clock.advance(5 * HOUR);
    // an object whose name is old, named by an operation that is still young
    const inFlight = `ns/events/data/received_at_day=2024-03-01/${objectNonce(Date.parse(START))}.parquet`;
    await h.blobs.put(inFlight, new Uint8Array([1]));
    const log = openIntentLog({
      blobs: h.blobs,
      locations: s3LocationMapper({ bucket: "wh" }),
      now: () => Date.parse(h.clock.now()),
    });
    await log.declare(LOCATION, { data: [`s3://wh/${inFlight}`] });
    const full = await h.store.sweepOrphans({
      graceMs: HOUR,
      fullSweep: "force",
    });
    expect(full.deleted).toEqual([]);
    expect(await h.blobs.head(inFlight)).not.toBeNull();
    // once the operation is past the grace the object is an orphan, and its intent goes with it
    h.clock.advance(2 * HOUR);
    const later = await h.store.sweepOrphans({ graceMs: HOUR });
    expect(later.deleted).toContain(inFlight);
    await expectClean(h, "end");
  });

  it("clears the intents of old operations it resolved, and none it could not", async () => {
    const h = await harness();
    await crash(h, { op: "store.blob.put", nth: 2, when: "after" }, () =>
      append(h, "lost"),
    );
    h.clock.advance(3 * HOUR);
    // truncated by maxDeletes: the intents stay for the next call
    const stray = `ns/events/data/received_at_day=2024-03-01/${objectNonce(Date.parse(START))}.parquet`;
    await h.blobs.put(stray, new Uint8Array([1]));
    const partial = await h.store.sweepOrphans({
      graceMs: HOUR,
      fullSweep: "force",
      maxDeletes: 1,
      maxIntents: 0,
    });
    expect(partial.deleted).toHaveLength(1);
    expect(await h.keys(INTENTS)).not.toEqual([]);
    const done = await h.store.sweepOrphans({
      graceMs: HOUR,
      fullSweep: "force",
      maxIntents: 0,
    });
    expect(done.deleted).toHaveLength(1);
    expect(await h.keys(INTENTS)).toEqual([]);
  });
});

describe("intent records: format", () => {
  it("parses only version 1 records of the documented shape", () => {
    const enc = (v: unknown) => new TextEncoder().encode(JSON.stringify(v));
    const ok = {
      v: 1,
      op: "x",
      createdAt: 1,
      data: ["a"],
      manifests: [],
      lists: [{ key: "l", manifests: [], data: ["a"] }],
    };
    expect(parseIntent(enc(ok))).toMatchObject({ v: 1, op: "x" });
    for (const bad of [
      { ...ok, v: 2 },
      { ...ok, data: "a" },
      { ...ok, lists: [{ key: 1 }] },
      { ...ok, createdAt: "1" },
      null,
    ])
      expect(parseIntent(enc(bad))).toBeUndefined();
    expect(parseIntent(new TextEncoder().encode("nope"))).toBeUndefined();
  });

  it("writes one small object per phase under the table's errtraq/intents prefix", async () => {
    const blobs: BlobStore = new MemoryBlobStore();
    const log = openIntentLog({
      blobs,
      locations: s3LocationMapper({ bucket: "wh" }),
      now: () => Date.parse(START),
    });
    await log.declare(LOCATION, { data: [`${LOCATION}/data/a.parquet`] });
    await log.declare(LOCATION, { manifests: [`${LOCATION}/metadata/m.avro`] });
    const keys = (await blobs.list(INTENTS, undefined, 100)).items;
    expect(keys).toHaveLength(2);
    expect(keys[0]).toMatch(
      /\/errtraq\/intents\/[0-9a-f]{12}-[0-9a-f-]{36}\/0001\.json$/,
    );
    expect(keys[1]).toMatch(/\/0002\.json$/);
    // sweepIntents needs a table; an expiry marker is the other small object
    await recordExpiry(blobs, s3LocationMapper({ bucket: "wh" }), LOCATION, 5);
    expect(
      (await blobs.list(`${STATE}expiries/`, undefined, 10)).items,
    ).toHaveLength(1);
  });
});
