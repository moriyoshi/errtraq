import type {
  Day,
  ErasureId,
  EventId,
  ProjectId,
  StoredEvent,
  Timestamp,
} from "@moriyoshi/errtraq-core";
import { UnsupportedQueryError } from "@moriyoshi/errtraq-core";
import { describe, expect, it } from "vitest";
import { configSchema } from "../stack.js";
import type { EngineSession, ObjectStorage } from "./session.js";
import { backoffDelay, DuckDbArchiveStore, isCommitConflict } from "./store.js";

const project = "p1" as ProjectId;
const range: [Day, Day] = ["2024-03-01" as Day, "2024-03-01" as Day];
const event = (
  id: string,
  receivedAt = "2024-03-01T10:00:00.000Z",
): StoredEvent => ({
  projectId: project,
  eventId: id as EventId,
  issueId: "i1" as StoredEvent["issueId"],
  timestamp: receivedAt as Timestamp,
  receivedAt: receivedAt as Timestamp,
  level: "error",
  tags: {},
  payload: {},
});

type Call = {
  sql: string;
  params: readonly unknown[] | undefined;
  streamed?: boolean;
};
function fakeSession(
  handler: (call: Call) => Record<string, unknown>[] | Error,
) {
  const calls: Call[] = [];
  let closed = 0;
  const session: EngineSession = {
    async all(sql, params) {
      calls.push({ sql, params });
      const result = handler({ sql, params });
      if (result instanceof Error) throw result;
      return result;
    },
    // One chunk per row, so a caller that keeps only the last chunk fails.
    async each(sql, params, onRows) {
      calls.push({ sql, params, streamed: true });
      const result = handler({ sql, params });
      if (result instanceof Error) throw result;
      for (const row of result) onRows([row]);
    },
    async run(sql, params) {
      await this.all(sql, params);
    },
    close() {
      closed++;
    },
  };
  return { session, calls, closed: () => closed };
}
const config = (engine: object = {}) =>
  configSchema.parse({ catalog: { uri: "http://lk", warehouse: "w" }, engine })
    .engine;
function makeStore(
  handler: (call: Call) => Record<string, unknown>[] | Error,
  engine: object = {},
) {
  const fake = fakeSession(handler);
  const sleeps: number[] = [];
  const store = new DuckDbArchiveStore({
    namespace: "errtraq",
    engine: config({
      retry: { baseDelayMs: 100, maxDelayMs: 1000, maxAttempts: 4 },
      ...engine,
    }),
    openSession: async () => fake.session,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    random: () => 0.5,
  });
  return { store, fake, sleeps };
}

describe("isCommitConflict", () => {
  it("recognizes lost optimistic commits and nothing else", () => {
    for (const message of [
      "Failed to commit: HTTP 409 Conflict",
      "CommitFailedException: Requirement failed: branch main has changed",
      "Iceberg commit conflict",
      "assert-ref-snapshot-id failed",
    ])
      expect(isCommitConflict(new Error(message))).toBe(true);
    for (const message of [
      "Catalog Error: Table does not exist",
      "IO Error: timeout",
      "HTTP 500",
    ])
      expect(isCommitConflict(new Error(message))).toBe(false);
  });
  it("backs off with full jitter, capped", () => {
    expect(backoffDelay(0, 100, 1000, () => 0.5)).toBe(50);
    expect(backoffDelay(3, 100, 1000, () => 0.5)).toBe(400);
    expect(backoffDelay(10, 100, 1000, () => 0.999)).toBe(999);
    expect(backoffDelay(2, 100, 1000, () => 0)).toBe(0);
  });
});

describe("capabilities", () => {
  it("reports the delete mode of the configured format version", () => {
    expect(makeStore(() => []).store.capabilities.rowDelete).toBe(
      "deletion-vector",
    );
    expect(
      makeStore(() => [], { formatVersion: 2 }).store.capabilities.rowDelete,
    ).toBe("position-delete");
  });
});

describe("housekeeping deletes", () => {
  it("reports the affected count and retries commit conflicts", async () => {
    let deletes = 0;
    const { store, fake } = makeStore(({ sql }) => {
      if (sql.startsWith("DELETE") && deletes++ === 0)
        return new Error("HTTP 409 CommitFailed");
      return [{ Count: "4" }];
    });
    expect(
      await store.deleteOlderThan(
        project,
        "2024-03-01T00:00:00.000Z" as Timestamp,
      ),
    ).toEqual({ rowsDeleted: 4 });
    expect(fake.calls.filter((c) => c.sql.startsWith("DELETE"))).toHaveLength(
      2,
    );
    expect(await store.deleteProject(project)).toEqual({ rowsDeleted: 4 });
  });
  it("reports zero when the engine returns no row", async () => {
    const { store } = makeStore(() => []);
    expect(await store.deleteProject(project)).toEqual({ rowsDeleted: 0 });
  });
});

describe("append", () => {
  it("rejects an empty batch without touching the engine", async () => {
    const { store, fake } = makeStore(() => []);
    await expect(
      store.append({ batchId: "b", dayRange: range, rows: [] }),
    ).rejects.toThrow(/Empty/);
    expect(fake.calls).toHaveLength(0);
  });

  it("probes, inserts once and reports the snapshot that holds the batch", async () => {
    let inserted = false;
    const { store, fake } = makeStore(({ sql }) => {
      if (sql.startsWith("INSERT")) {
        inserted = true;
        return [{ Count: "2" }];
      }
      if (sql.includes("iceberg_snapshots"))
        return [
          { snapshot_id: "10" },
          { snapshot_id: "20" },
          { snapshot_id: "30" },
        ];
      if (sql.includes("AT (VERSION =>"))
        return inserted && /VERSION => (20|30)\)/.test(sql)
          ? [{ found: 1 }]
          : [];
      // the plain probe, before the insert
      return inserted ? [{ found: 1 }] : [];
    });
    const result = await store.append({
      batchId: "b",
      dayRange: range,
      rows: [event("a"), event("b")],
    });
    expect(result).toEqual({ snapshotId: "20", rowCount: 2 });
    expect(fake.calls.filter((c) => c.sql.startsWith("INSERT"))).toHaveLength(
      1,
    );
  });

  it("does not insert a batch that is already committed", async () => {
    const { store, fake } = makeStore(({ sql }) => {
      if (sql.includes("iceberg_snapshots")) return [{ snapshot_id: "7" }];
      return [{ found: 1 }];
    });
    expect(
      await store.append({ batchId: "b", dayRange: range, rows: [event("a")] }),
    ).toEqual({ snapshotId: "7", rowCount: 1 });
    expect(fake.calls.some((c) => c.sql.startsWith("INSERT"))).toBe(false);
  });

  it("retries a commit conflict with jittered backoff and re-probes before each attempt", async () => {
    let inserts = 0;
    let committed = false;
    const { store, fake, sleeps } = makeStore(({ sql }) => {
      if (sql.startsWith("INSERT")) {
        inserts++;
        if (inserts < 3) return new Error("HTTP 409 CommitFailedException");
        committed = true;
        return [{ Count: "1" }];
      }
      if (sql.includes("iceberg_snapshots")) return [{ snapshot_id: "5" }];
      return committed ? [{ found: 1 }] : [];
    });
    expect(
      await store.append({ batchId: "b", dayRange: range, rows: [event("a")] }),
    ).toEqual({ snapshotId: "5", rowCount: 1 });
    expect(inserts).toBe(3);
    expect(sleeps).toEqual([50, 100]);
    // probe, insert, probe, insert, probe, insert, then snapshot lookup and its probes
    expect(fake.calls.slice(0, 5).map((c) => c.sql.split(" ")[0])).toEqual([
      "SELECT",
      "INSERT",
      "SELECT",
      "INSERT",
      "SELECT",
    ]);
  });

  it("treats a conflicted insert that actually committed as done", async () => {
    let committed = false;
    const { store } = makeStore(({ sql }) => {
      if (sql.startsWith("INSERT")) {
        committed = true;
        return new Error("HTTP 409 (response lost)");
      }
      if (sql.includes("iceberg_snapshots")) return [{ snapshot_id: "9" }];
      return committed ? [{ found: 1 }] : [];
    });
    expect(
      await store.append({ batchId: "b", dayRange: range, rows: [event("a")] }),
    ).toEqual({ snapshotId: "9", rowCount: 1 });
  });

  it("gives up after maxAttempts conflicts and never retries other errors", async () => {
    let inserts = 0;
    const conflicted = makeStore(({ sql }) => {
      if (sql.startsWith("INSERT")) {
        inserts++;
        return new Error("HTTP 409");
      }
      return [];
    });
    await expect(
      conflicted.store.append({
        batchId: "b",
        dayRange: range,
        rows: [event("a")],
      }),
    ).rejects.toThrow(/409/);
    expect(inserts).toBe(4);
    let others = 0;
    const broken = makeStore(({ sql }) => {
      if (sql.startsWith("INSERT")) {
        others++;
        return new Error("IO Error: disk full");
      }
      return [];
    });
    await expect(
      broken.store.append({
        batchId: "b",
        dayRange: range,
        rows: [event("a")],
      }),
    ).rejects.toThrow(/disk full/);
    expect(others).toBe(1);
  });

  it("serializes concurrent appends of one batch into a single insert", async () => {
    let committed = false;
    let inserts = 0;
    const { store } = makeStore(({ sql }) => {
      if (sql.startsWith("INSERT")) {
        inserts++;
        committed = true;
        return [{ Count: "1" }];
      }
      if (sql.includes("iceberg_snapshots")) return [{ snapshot_id: "4" }];
      return committed ? [{ found: 1 }] : [];
    });
    const batch = { batchId: "b", dayRange: range, rows: [event("a")] };
    const [x, y] = await Promise.all([
      store.append(batch),
      store.append(batch),
    ]);
    expect(x).toEqual(y);
    expect(inserts).toBe(1);
  });
});

describe("reads", () => {
  it("answers hasBatch from the pruned probe", async () => {
    const hit = makeStore(() => [{ found: 1 }]);
    expect(await hit.store.hasBatch("b", range)).toBe(true);
    expect(hit.fake.calls[0]?.params).toEqual([
      "b",
      "2024-03-01T00:00:00.000Z",
      "2024-03-02T00:00:00.000Z",
    ]);
    expect(await makeStore(() => []).store.hasBatch("b", range)).toBe(false);
  });

  it("lists batch event ids", async () => {
    const { store } = makeStore(() => [{ event_id: "a" }, { event_id: "b" }]);
    expect(await store.batchEventIds(project, "b", range)).toEqual(["a", "b"]);
  });

  it("pages with limit + 1 and a keyset cursor", async () => {
    const rows = ["a", "b", "c"].map((id) => ({
      event: JSON.stringify(event(id)),
    }));
    const { store, fake } = makeStore(() => rows);
    const page = await store.query({
      projectId: project,
      limit: 2,
      order: "asc",
    });
    expect(page.items.map((e) => e.eventId)).toEqual(["a", "b"]);
    expect(page.hasMore).toBe(true);
    expect(page.nextCursor).not.toBeNull();
    expect(fake.calls[0]?.params?.at(-1)).toBe(3);
    const next = await store.query({
      projectId: project,
      limit: 2,
      order: "asc",
      ...(page.nextCursor ? { cursor: page.nextCursor } : {}),
    });
    expect(next.items.length).toBeGreaterThan(0);
    expect(fake.calls[1]?.params).toContain("b");
    const last = makeStore(() => rows.slice(0, 2));
    expect(
      await last.store.query({ projectId: project, limit: 2 }),
    ).toMatchObject({
      hasMore: false,
      nextCursor: null,
    });
  });

  it("rejects a cursor from another query", async () => {
    const { store } = makeStore(() => []);
    await expect(
      store.query({ projectId: project, cursor: "garbage" as never }),
    ).rejects.toThrow();
  });

  it("finds an event with the hint day first and falls back without it", async () => {
    const found = event("e1");
    const { store, fake } = makeStore(({ params }) =>
      (params?.length ?? 0) > 2 ? [] : [{ event: JSON.stringify(found) }],
    );
    expect(
      await store.getEvent(
        project,
        "e1" as EventId,
        "2024-05-05T00:00:00.000Z" as Timestamp,
      ),
    ).toEqual(found);
    expect(fake.calls).toHaveLength(2);
    expect(
      await makeStore(() => []).store.getEvent(project, "x" as EventId),
    ).toBeNull();
  });
});

describe("ensureTable", () => {
  it("skips an existing table", async () => {
    const { store, fake } = makeStore(() => [{ c: "1" }]);
    expect(await store.ensureTable()).toEqual({ created: false });
    // the table check, then the erasure table check (also present)
    expect(fake.calls).toHaveLength(2);
    expect(fake.closed()).toBe(1);
  });
  it("runs the DDL in order in its own session and closes it", async () => {
    const { store, fake } = makeStore(({ sql }) =>
      sql.includes("duckdb_tables") ? [{ c: "0" }] : [],
    );
    expect(await store.ensureTable()).toEqual({ created: true });
    expect(
      fake.calls.map((c) => c.sql.split(" ").slice(0, 2).join(" ")),
    ).toEqual([
      "SELECT count(*)",
      "CREATE SCHEMA",
      "CREATE TABLE",
      "ALTER TABLE",
      "ALTER TABLE",
      "ALTER TABLE",
      // five metrics properties (no bounds for subject columns), then the erasure table
      "ALTER TABLE",
      "ALTER TABLE",
      "ALTER TABLE",
      "ALTER TABLE",
      "ALTER TABLE",
      "SELECT count(*)",
      "CREATE TABLE",
    ]);
    expect(fake.closed()).toBe(1);
  });
  it("closes its session when the DDL fails", async () => {
    const { store, fake } = makeStore(({ sql }) =>
      sql.includes("duckdb_tables") ? [{ c: "0" }] : new Error("boom"),
    );
    await expect(store.ensureTable()).rejects.toThrow("boom");
    expect(fake.closed()).toBe(1);
  });
});

const S3 = "s3://bucket/wh/t";
const dataFile = (name: string) => `${S3}/data/d=1/${name}.parquet`;
type Snapshot = {
  snapshot_id: string;
  sequence_number: string;
  operation: string;
};

/** An erasure-aware fake of the statements the store sends. */
function erasureFake(
  options: {
    records?: Record<string, unknown>[];
    matching?: number;
    snapshots?: Snapshot[];
    deleted?: number;
    named?: string[];
    current?: string[];
    formatVersion?: number;
    afterRewrite?: string[];
    /** Rows of the raw-subject candidates query. */
    candidates?: Record<string, unknown>[];
  } = {},
) {
  const state = {
    records: [...(options.records ?? [])],
    snapshots: [
      ...(options.snapshots ?? [
        { snapshot_id: "10", sequence_number: "1", operation: "append" },
      ]),
    ],
    current: [...(options.current ?? [dataFile("a")])],
    rewrites: 0,
    deletes: 0,
    expires: [] as string[],
    inserted: [] as unknown[][],
  };
  const make = makeStore(({ sql, params }) => {
    if (sql.includes("duckdb_tables()")) return [{ c: "1" }];
    if (sql.includes(" AS subject FROM")) return options.candidates ?? [];
    if (sql.startsWith("INSERT INTO") && sql.includes('"erasures"')) {
      state.inserted.push([...(params ?? [])]);
      return [];
    }
    if (sql.includes('FROM lake."errtraq"."erasures"'))
      return state.records.slice(0, 1);
    if (
      sql.includes("SELECT CAST(count(*)") &&
      sql.includes("WHERE project_id")
    )
      return [{ n: String(options.matching ?? 2) }];
    if (sql.includes("SELECT DISTINCT filename"))
      return (options.named ?? [dataFile("a")]).map((file) => ({ file }));
    if (
      sql.includes("FROM iceberg_snapshots") &&
      sql.includes("sequence_number")
    )
      return state.snapshots;
    if (sql.startsWith("DELETE FROM")) {
      state.deletes++;
      if ((options.deleted ?? 2) > 0)
        state.snapshots.push({
          snapshot_id: "11",
          sequence_number: "2",
          operation: "delete",
        });
      return [{ Count: String(options.deleted ?? 2) }];
    }
    if (sql.includes("f.referenced_data_file AS file"))
      return [{ file: dataFile("a") }, { file: dataFile("b") }];
    if (sql.includes("FROM iceberg_files") && sql.includes("content = 0"))
      return state.current.map((file) => ({ file }));
    if (sql.includes("iceberg_load_table_response"))
      return [
        { location: S3, format_version: String(options.formatVersion ?? 3) },
      ];
    if (sql.startsWith("CALL iceberg_rewrite_data_files")) {
      state.rewrites++;
      state.current = options.afterRewrite ?? [dataFile("new")];
      return [];
    }
    if (sql.startsWith("CALL iceberg_expire_snapshots")) {
      state.expires.push(sql);
      return [];
    }
    return [];
  });
  return { ...make, state };
}
const request = (erasureId: string) => ({
  erasureId: erasureId as ErasureId,
  projectId: project,
  selector: {
    kind: "reduced" as const,
    keys: [{ field: "email" as const, version: "identity", digest: "a@x" }],
  },
  before: "2024-03-05T00:00:00.000Z" as Timestamp,
});

describe("deleteWhere", () => {
  it("records the intent, deletes, then records the result with the named files", async () => {
    const { store, state } = erasureFake();
    const result = await store.deleteWhere(request("e1"));
    expect(result).toEqual({
      snapshotId: "11",
      rowsDeleted: 2,
      files: [dataFile("a"), dataFile("b")],
    });
    expect(state.deletes).toBe(1);
    expect(state.inserted.map((row) => row[1])).toEqual(["pending", "done"]);
    expect(state.inserted[0]).toEqual([
      "e1",
      "pending",
      null,
      2,
      JSON.stringify([dataFile("a")]),
    ]);
  });
  it("returns a finished erasure without deleting again", async () => {
    const { store, state } = erasureFake({
      records: [
        {
          state: "done",
          snapshot_id: "11",
          rows_deleted: "2",
          files: JSON.stringify([dataFile("a")]),
        },
      ],
    });
    expect(await store.deleteWhere(request("e1"))).toEqual({
      snapshotId: "11",
      rowsDeleted: 2,
      files: [dataFile("a")],
    });
    expect(state.deletes).toBe(0);
    expect(state.inserted).toEqual([]);
  });
  it("finishes an erasure whose DELETE committed before the crash with the recorded intent", async () => {
    const { store, state } = erasureFake({
      records: [
        {
          state: "pending",
          snapshot_id: null,
          rows_deleted: "2",
          files: JSON.stringify([dataFile("a")]),
        },
      ],
      deleted: 0,
      snapshots: [
        { snapshot_id: "10", sequence_number: "1", operation: "append" },
        { snapshot_id: "11", sequence_number: "2", operation: "delete" },
      ],
    });
    // the rerun deletes nothing (the rows are gone) yet reports the first run's rows and files
    const result = await store.deleteWhere(request("e1"));
    expect(result).toMatchObject({ rowsDeleted: 2, files: [dataFile("a")] });
    expect(result.snapshotId).toBe("11");
    expect(state.inserted.map((row) => row[1])).toEqual(["done"]);
  });
  it("reports no snapshot and no files when nothing matches, and records that", async () => {
    const { store, state } = erasureFake({ matching: 0, deleted: 0 });
    expect(await store.deleteWhere(request("none"))).toEqual({
      snapshotId: null,
      rowsDeleted: 0,
      files: [],
    });
    expect(state.inserted.map((row) => row[1])).toEqual(["done"]);
  });
  it("streams the candidates of a raw field and deletes the rows whose value normalizes to it", async () => {
    const { store, fake } = erasureFake({
      candidates: [
        { event_id: "r1", subject: " Raw.Subject@Example.ORG " },
        { event_id: "r2", subject: "raw.subject@example.org" },
        { event_id: "r3", subject: "not an email" },
        { event_id: "r4", subject: "Raw.Subject@EXAMPLE.org" },
      ],
    });
    await store.deleteWhere({
      ...request("raw"),
      selector: {
        kind: "reduced",
        keys: [],
        raw: [{ field: "email", value: "Raw.Subject@example.org" }],
      },
    });
    const scans = fake.calls.filter((call) =>
      call.sql.includes(" AS subject FROM"),
    );
    expect(scans.map((call) => call.streamed)).toEqual([true]);
    const deletes = fake.calls.filter((call) =>
      call.sql.startsWith("DELETE FROM"),
    );
    expect(deletes).toHaveLength(1);
    expect(deletes[0]?.sql).toContain("event_id IN (?, ?)");
    expect(deletes[0]?.params?.slice(-2)).toEqual(["r1", "r4"]);
  });
  it("retries a lost commit of the DELETE", async () => {
    let deletes = 0;
    const { store } = makeStore(({ sql }) => {
      if (sql.includes("duckdb_tables()")) return [{ c: "1" }];
      if (sql.includes("sequence_number")) return [];
      if (sql.includes("SELECT CAST(count(*)")) return [{ n: "0" }];
      if (sql.startsWith("DELETE") && deletes++ === 0)
        return new Error("HTTP 409 CommitFailed");
      if (sql.startsWith("DELETE")) return [{ Count: "0" }];
      return [];
    });
    await store.deleteWhere(request("retry"));
    expect(deletes).toBe(2);
  });
});

describe("hardErase", () => {
  it("rejects on a v3 table while a named file is still referenced", async () => {
    const { store, state } = erasureFake({ formatVersion: 3 });
    await expect(
      store.hardErase({
        erasureId: "e1" as ErasureId,
        files: [dataFile("a")],
      }),
    ).rejects.toBeInstanceOf(UnsupportedQueryError);
    expect(state.rewrites).toBe(0);
  });
  it("succeeds without a rewrite once maintenance already dropped the files", async () => {
    const { store, state } = erasureFake({
      formatVersion: 3,
      current: [dataFile("compacted")],
    });
    expect(
      await store.hardErase({
        erasureId: "e1" as ErasureId,
        files: [dataFile("a")],
      }),
    ).toEqual({ snapshotId: "10" });
    expect(state.rewrites).toBe(0);
  });
  it("rewrites a v2 table and checks that the files left", async () => {
    const { store, state } = erasureFake({ formatVersion: 2 });
    expect(
      await store.hardErase({
        erasureId: "e1" as ErasureId,
        files: [dataFile("a")],
      }),
    ).toEqual({ snapshotId: "10" });
    expect(state.rewrites).toBe(1);
  });
  it("fails when the rewrite leaves a named file in the table", async () => {
    const { store } = erasureFake({
      formatVersion: 2,
      afterRewrite: [dataFile("a")],
    });
    await expect(
      store.hardErase({
        erasureId: "e1" as ErasureId,
        files: [dataFile("a")],
      }),
    ).rejects.toThrow(/left 1 file/);
  });
});

describe("expireSnapshots", () => {
  const bound = "2026-11-28T10:00:00.000Z" as Timestamp;
  it("only edits the metadata without an object store", async () => {
    const { store, state } = erasureFake();
    await store.expireSnapshots(bound);
    expect(state.expires).toEqual([
      `CALL iceberg_expire_snapshots(lake."errtraq"."events", older_than := TIMESTAMP '2026-11-28 10:00:00.000')`,
    ]);
  });
  it("deletes dropped files at once and strays only past the grace, never live files or table metadata", async () => {
    const now = Date.parse("2026-11-28T12:00:00.000Z");
    const objects = new Map<string, number>([
      [`${S3}/data/d=1/live.parquet`, 0],
      [`${S3}/data/d=1/dropped.parquet`, now],
      [`${S3}/data/d=1/stray-old.parquet`, now - 2 * 3_600_000],
      [`${S3}/data/d=1/stray-new.parquet`, now - 60_000],
      [`${S3}/metadata/ml-old.avro`, now],
      [`${S3}/metadata/live-manifest.avro`, 0],
      [`${S3}/metadata/00001.gz.metadata.json`, 0],
      [`${S3}/metadata/version-hint.text`, 0],
    ]);
    const deleted: string[] = [];
    const storage: ObjectStorage = {
      list: async (prefix) =>
        [...objects]
          .filter(([uri]) => uri.startsWith(prefix))
          .map(([uri, lastModified]) => ({ uri, lastModified })),
      get: async () => new Uint8Array(),
      delete: async (uris) => void deleted.push(...uris),
    };
    // before the expiry two manifest lists exist, afterwards only one
    let expired = false;
    const fake = fakeSession(({ sql }) => {
      if (sql.includes("iceberg_load_table_response"))
        return [{ location: `${S3}/`, format_version: "2" }];
      if (sql.includes("manifest_list FROM iceberg_snapshots"))
        return expired
          ? [{ manifest_list: `${S3}/metadata/ml-live.avro` }]
          : [
              { manifest_list: `${S3}/metadata/ml-live.avro` },
              { manifest_list: `${S3}/metadata/ml-old.avro` },
            ];
      if (sql.includes("FROM read_avro") && sql.includes("manifest_path"))
        return [{ manifest_path: `${S3}/metadata/live-manifest.avro` }];
      if (sql.includes("FROM read_avro"))
        return [
          { status: 1, file: `${S3}/data/d=1/live.parquet` },
          { status: 2, file: `${S3}/data/d=1/dropped.parquet` },
        ];
      if (sql.startsWith("CALL iceberg_expire_snapshots")) expired = true;
      return [];
    });
    const store = new DuckDbArchiveStore({
      namespace: "errtraq",
      engine: config(),
      openSession: async () => fake.session,
      objects: storage,
      now: () => now,
    });
    await store.expireSnapshots(bound);
    expect(deleted.sort()).toEqual(
      [
        `${S3}/data/d=1/dropped.parquet`,
        `${S3}/data/d=1/stray-old.parquet`,
        `${S3}/metadata/ml-old.avro`,
      ].sort(),
    );
  });
});
