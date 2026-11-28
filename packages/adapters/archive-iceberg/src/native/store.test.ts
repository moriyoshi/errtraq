import { readFileSync } from "node:fs";
import type {
  Cursor,
  Day,
  ErasureId,
  EventId,
  EventQuery,
  IssueId,
  ProjectId,
  StoredEvent,
  Timestamp,
} from "@moriyoshi/errtraq-core";
import {
  archiveRow,
  EventQueryService,
  InvalidCursorError,
  summarizeBatch,
  UnsupportedQueryError,
} from "@moriyoshi/errtraq-core";
import {
  archiveStoreContract,
  MemoryActiveStore,
  MemoryBlobStore,
} from "@moriyoshi/errtraq-testing";
import { parquetMetadata, parquetReadObjects } from "hyparquet/src/index.js";
import { parquetWriteBuffer } from "hyparquet-writer/src/index.js";
import { describe, expect, it } from "vitest";
import { IcebergRestCatalog } from "../catalog/client.js";
import { parseJsonPreservingLongs } from "../catalog/json.js";
import type { TableMetadata } from "../catalog/types.js";
import { mainSnapshotId, tableLayout } from "./append.js";
import { s3LocationMapper } from "./blob-io.js";
import { crc32 } from "./crc32.js";
import {
  type DataFile,
  FILE_CONTENT,
  MANIFEST_STATUS,
  type ManifestEntry,
  readManifest,
  readManifestList,
  writeManifest,
  writeManifestList,
} from "./manifest.js";
import { nonceTimestamp, objectNonce } from "./names.js";
import {
  type ArchiveParquetOptions,
  compareUtf8,
  truncateLower,
  truncateUpper,
  writeArchiveParquet,
} from "./parquet.js";
import {
  DELETION_VECTOR_V1,
  decodeDeletionVector,
  encodeDeletionVector,
  readPuffin,
  writePuffin,
} from "./puffin.js";
import { type ReadEvent, type ReadTrace, stringBoundsExclude } from "./read.js";
import { RoaringPositionBitmap } from "./roaring.js";
import { BatchTooLargeError, NativeArchiveStore } from "./store.js";
import { sweepOrphans } from "./sweep.js";

// ------------------------------------------------------------ fake REST server

type Json = Record<string, unknown>;
const reply = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
const conflict = () =>
  reply(409, {
    error: { message: "conflict", type: "CommitFailedException", code: 409 },
  });

function fakeCatalog() {
  const tables = new Map<string, TableMetadata>();
  const namespaces = new Set<string>();
  const state = {
    commits: 0,
    /** Runs before the nth commit is applied (to interleave another writer). */
    beforeCommit: undefined as ((n: number) => Promise<void>) | undefined,
    /** The nth commit is applied, then answered with a 503 (the outcome is unknown to the caller). */
    failAfterApply: undefined as number | undefined,
  };
  const handler = async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    if (url.pathname === "/v1/config")
      return reply(200, { defaults: {}, overrides: {} });
    if (url.pathname === "/v1/namespaces" && method === "POST") {
      const ns = (
        (JSON.parse(String(init?.body)) as Json).namespace as string[]
      )[0] as string;
      if (namespaces.has(ns))
        return reply(409, {
          error: {
            message: "exists",
            type: "AlreadyExistsException",
            code: 409,
          },
        });
      namespaces.add(ns);
      return reply(200, { namespace: [ns] });
    }
    let match = /^\/v1\/namespaces\/([^/]+)\/tables$/.exec(url.pathname);
    if (match && method === "POST") {
      const body = JSON.parse(String(init?.body)) as Json;
      const key = `${match[1]}.${body.name}`;
      if (tables.has(key))
        return reply(409, {
          error: {
            message: "exists",
            type: "AlreadyExistsException",
            code: 409,
          },
        });
      const properties = body.properties as Record<string, string>;
      const version = Number(properties["format-version"]);
      const metadata: TableMetadata = {
        "format-version": version,
        "table-uuid": "11111111-2222-3333-4444-555555555555",
        location: `s3://wh/${match[1]}/${body.name}`,
        "last-sequence-number": 0,
        ...(version >= 3 ? { "next-row-id": 0 } : {}),
        schemas: [body.schema as Json],
        "current-schema-id": 0,
        "partition-specs": [body["partition-spec"] as Json],
        "default-spec-id": 0,
        "sort-orders": [body["write-order"] as Json],
        "default-sort-order-id": 1,
        properties,
        snapshots: [],
        refs: {},
      };
      tables.set(key, metadata);
      return reply(200, { "metadata-location": "s3://wh/m.json", metadata });
    }
    match = /^\/v1\/namespaces\/([^/]+)\/tables\/([^/]+)$/.exec(url.pathname);
    const metadata = match ? tables.get(`${match[1]}.${match[2]}`) : undefined;
    if (!metadata)
      return reply(404, {
        error: { message: "no table", type: "NoSuchTableException", code: 404 },
      });
    if (method === "GET") return reply(200, { metadata });
    const n = ++state.commits;
    await state.beforeCommit?.(n);
    const body = parseJsonPreservingLongs(String(init?.body)) as Json;
    for (const r of body.requirements as Json[]) {
      if (r.type === "assert-ref-snapshot-id") {
        const current =
          metadata.refs?.[r.ref as string]?.["snapshot-id"] ?? null;
        const want = r["snapshot-id"] ?? null;
        if (
          (current === null ? null : String(current)) !==
          (want === null ? null : String(want))
        )
          return conflict();
      }
    }
    for (const u of body.updates as Json[]) {
      if (u.action === "add-snapshot") {
        const s = u.snapshot as Json;
        if (metadata["format-version"] >= 3) {
          if (String(s["first-row-id"]) !== String(metadata["next-row-id"]))
            return reply(400, {
              error: {
                message: "first-row-id",
                type: "ValidationException",
                code: 400,
              },
            });
          metadata["next-row-id"] =
            Number(metadata["next-row-id"]) + Number(s["added-rows"]);
        }
        metadata["last-sequence-number"] = Number(s["sequence-number"]);
        metadata.snapshots = [
          ...(metadata.snapshots ?? []),
          {
            ...(s as object),
            "snapshot-id": String(s["snapshot-id"]),
          } as never,
        ];
      } else if (u.action === "remove-snapshots") {
        const gone = new Set((u["snapshot-ids"] as unknown[]).map(String));
        for (const ref of Object.values(metadata.refs ?? {}))
          if (gone.has(String(ref["snapshot-id"])))
            return reply(400, {
              error: {
                message: "snapshot is referenced",
                type: "ValidationException",
                code: 400,
              },
            });
        metadata.snapshots = (metadata.snapshots ?? []).filter(
          (x) => !gone.has(String(x["snapshot-id"])),
        );
      } else if (u.action === "set-snapshot-ref") {
        metadata.refs = {
          ...metadata.refs,
          [u["ref-name"] as string]: {
            "snapshot-id": String(u["snapshot-id"]),
            type: "branch",
          },
        };
        metadata["current-snapshot-id"] = String(u["snapshot-id"]);
      }
    }
    if (state.failAfterApply === n)
      return reply(503, {
        error: {
          message: "unavailable",
          type: "ServiceUnavailable",
          code: 503,
        },
      });
    return reply(200, { "metadata-location": "s3://wh/m.json", metadata });
  };
  return {
    state,
    tables,
    catalog: new IcebergRestCatalog({
      uri: "http://fake.test",
      fetch: handler as typeof fetch,
    }),
  };
}

// ----------------------------------------------------------------- fixtures

const project = "p1" as ProjectId;
const t = (iso: string) => iso as Timestamp;
const event = (
  id: string,
  receivedAt: string,
  overrides: Partial<StoredEvent> = {},
): StoredEvent => ({
  projectId: project,
  eventId: id as EventId,
  issueId: "issue" as IssueId,
  timestamp: t(receivedAt),
  receivedAt: t(receivedAt),
  level: "error",
  tags: { k: "v" },
  payload: { id },
  ...overrides,
});
const days = (a: string, b: string): [Day, Day] => [a as Day, b as Day];

async function setup(
  options: {
    now?: () => number;
    fileRows?: number;
    parquet?: ArchiveParquetOptions;
    trace?: ReadTrace;
    blobs?: MemoryBlobStore;
    formatVersion?: 2 | 3;
  } = {},
) {
  const fake = fakeCatalog();
  const blobs = options.blobs ?? new MemoryBlobStore();
  const store = new NativeArchiveStore({
    catalog: fake.catalog,
    namespace: ["ns"],
    blobs,
    locations: s3LocationMapper({ bucket: "wh" }),
    ...(options.now ? { now: options.now } : {}),
    ...(options.fileRows ? { fileRows: options.fileRows } : {}),
    ...(options.parquet ? { parquet: options.parquet } : {}),
    ...(options.trace ? { trace: options.trace } : {}),
    ...(options.formatVersion ? { formatVersion: options.formatVersion } : {}),
    retry: { sleep: async () => {}, random: () => 0 },
  });
  expect(await store.ensureTable()).toEqual({ created: true });
  expect(await store.ensureTable()).toEqual({ created: false });
  const keys = async (prefix = "") =>
    (await blobs.list(prefix, undefined, 1000)).items;
  const meta = () => fake.tables.get("ns.events") as TableMetadata;
  return { fake, blobs, store, keys, meta };
}

const bytesOf = async (blobs: MemoryBlobStore, key: string) => {
  const body = await blobs.get(key);
  return new Uint8Array(
    await new Response(body as ReadableStream).arrayBuffer(),
  );
};

// ------------------------------------------------------------------- tests

describe("object names", () => {
  it("carry the creation time and a nonce, and only such names are recognised", () => {
    const a = objectNonce(1_700_000_000_000);
    const b = objectNonce(1_700_000_000_000);
    expect(a).not.toBe(b);
    expect(nonceTimestamp(`warehouse/x/data/d=1/${a}.parquet`)).toBe(
      1_700_000_000_000,
    );
    expect(nonceTimestamp(`m/${a}-m0.avro`)).toBe(1_700_000_000_000);
    expect(nonceTimestamp(`m/snap-123-${a}.avro`)).toBe(1_700_000_000_000);
    expect(nonceTimestamp("m/00001-abc.metadata.json")).toBeUndefined();
    expect(nonceTimestamp("data/duckdb-0198a1b2.parquet")).toBeUndefined();
    expect(() => objectNonce(-1)).toThrow();
  });
});

describe("bound truncation", () => {
  it("cuts the lower bound on a code point boundary", () => {
    expect(truncateLower("abcdef", 4)).toBe("abcd");
    expect(truncateLower("é".repeat(5), 4)).toBe("éé");
    expect(truncateLower("a😀b", 5)).toBe("a😀");
    expect(truncateLower("a😀b", 4)).toBe("a");
  });
  it("makes the upper bound a prefix with the last code point incremented", () => {
    expect(truncateUpper("short", 16)).toBe("short");
    const value = "abcdefghijklmnopqrstuvwxyz";
    const upper = truncateUpper(value, 16) as string;
    expect(upper).toBe("abcdefghijklmnoq");
    expect(compareUtf8(upper, value)).toBeGreaterThan(0);
    expect(truncateUpper(`${"a".repeat(15)}\u{10ffff}z`, 16)).toBe(
      `${"a".repeat(14)}b`,
    );
    expect(truncateUpper("\u{10ffff}".repeat(5), 4)).toBeUndefined();
  });
  it("orders strings by UTF-8 bytes, not UTF-16 code units", () => {
    expect(compareUtf8("\u{10000}", "￿")).toBeGreaterThan(0);
    expect("\u{10000}" < "￿").toBe(true);
    expect(compareUtf8("a", "ab")).toBeLessThan(0);
  });
});

describe("the Parquet file", () => {
  it("carries the table's field ids, micros timestamps and a tags map, and no PII statistics", async () => {
    const { meta, store } = await setup();
    void store;
    const layout = tableLayout(meta());
    const rows = [
      archiveRow(
        "b1",
        event("e2", "2024-03-01T10:00:00.250Z", {
          user: {
            id: "u-secret",
            email: "secret@example.org",
            username: "name",
            ipAddress: "10.0.0.1",
          },
          release: `${"r".repeat(40)}`,
          environment: "prod",
          tags: { a: "1", b: "2" },
        }),
      ),
      archiveRow("b1", event("e1", "2024-03-01T09:00:00.000Z")),
    ];
    const written = writeArchiveParquet(rows, layout);
    expect(written.recordCount).toBe(2n);
    expect(written.sortedByDefaultOrder).toBe(true);
    const buffer = written.bytes.buffer.slice(
      written.bytes.byteOffset,
      written.bytes.byteOffset + written.bytes.byteLength,
    ) as ArrayBuffer;
    const footer = parquetMetadata(buffer);
    const ids = Object.fromEntries(
      footer.schema
        .filter((s) => s.field_id !== undefined)
        .map((s) => [s.name, s.field_id]),
    );
    expect(ids).toMatchObject({
      project_id: 1,
      received_at: 5,
      tags: 9,
      key: 16,
      value: 17,
      archive_batch: 15,
    });
    const receivedAt = footer.schema.find((s) => s.name === "received_at");
    expect(receivedAt?.logical_type).toMatchObject({
      type: "TIMESTAMP",
      isAdjustedToUTC: true,
      unit: "MICROS",
    });
    const stats = (name: string) =>
      footer.row_groups.flatMap((g) =>
        g.columns
          .filter((c) => c.meta_data?.path_in_schema[0] === name)
          .map((c) => c.meta_data?.statistics),
      );
    for (const name of [
      "user_id",
      "user_email",
      "user_name",
      "user_ip",
      "event",
      "tags",
    ])
      for (const s of stats(name)) {
        expect(s?.min_value, name).toBeUndefined();
        expect(s?.max_value, name).toBeUndefined();
      }
    expect(stats("project_id")[0]?.min_value).toBe("p1");
    // Sorted by (project, issue, received_at): e1 before e2.
    const back = (await parquetReadObjects({ file: buffer })) as Array<
      Record<string, unknown>
    >;
    expect(back.map((r) => r.event_id)).toEqual(["e1", "e2"]);
    expect(back[1]?.received_at).toEqual(new Date("2024-03-01T10:00:00.250Z"));
    expect(back[1]?.tags).toEqual({ a: "1", b: "2" });
    expect(written.columns.user_email).toBeUndefined();
    expect(written.columns.event).toBeUndefined();
    expect(written.columns.tags).toBeUndefined();
    expect(written.columns.release).toMatchObject({
      lower: "r".repeat(16),
      upper: `${"r".repeat(15)}s`,
    });
    expect(written.columns.project_id).toMatchObject({
      lower: "p1",
      upper: "p1",
      nullCount: 0n,
    });
    expect(written.columns.received_at).toMatchObject({
      lower: 1_709_283_600_000_000n,
      upper: 1_709_287_200_250_000n,
    });
    expect(written.splitOffsets).toEqual([4n]);
  });
});

describe("append", () => {
  it("writes one file per UTC day under nonce names and tags the snapshot", async () => {
    const { store, keys, blobs, meta } = await setup();
    const rows = [
      event("d2", "2024-03-02T10:00:00.000Z"),
      event("d1", "2024-03-01T23:59:59.999Z"),
      event("d1b", "2024-03-01T00:00:00.000Z"),
    ];
    const result = await store.append({
      batchId: "batch-1",
      dayRange: days("2024-03-01", "2024-03-02"),
      rows,
    });
    expect(result.rowCount).toBe(3);
    const data = (await keys("ns/events/data/")).filter((k) =>
      k.endsWith(".parquet"),
    );
    expect(data).toHaveLength(2);
    expect(
      data.map((k) => /data\/received_at_day=([\d-]+)\//.exec(k)?.[1]),
    ).toEqual(["2024-03-01", "2024-03-02"]);
    for (const key of data) expect(nonceTimestamp(key)).toBeDefined();
    const snapshot = meta().snapshots?.[0];
    expect(snapshot?.summary).toMatchObject({
      "errtraq.batch-id": "batch-1",
      "errtraq.row-count": "3",
      "added-data-files": "2",
    });
    const list = await readManifestList(
      await bytesOf(
        blobs,
        String(snapshot?.["manifest-list"]).replace("s3://wh/", ""),
      ),
    );
    const manifest = await readManifest(
      await bytesOf(
        blobs,
        list.manifests[0]?.manifestPath.replace("s3://wh/", "") as string,
      ),
    );
    expect(
      manifest.entries.map((e) => e.dataFile.partition.received_at_day),
    ).toEqual([19783, 19784]);
    for (const entry of manifest.entries) {
      expect(entry.dataFile.sortOrderId).toBe(1);
      expect(entry.dataFile.splitOffsets?.length).toBeGreaterThan(0);
      // No metrics for event or the PII columns (field ids 10 to 14), nor tags (9).
      for (const id of [9, 10, 11, 12, 13, 14]) {
        expect(entry.dataFile.lowerBounds?.has(id) ?? false).toBe(false);
        expect(entry.dataFile.valueCounts?.has(id) ?? false).toBe(false);
      }
      expect(entry.dataFile.valueCounts?.get(1)).toBeDefined();
    }
  });

  it("splits a day larger than fileRows into several sorted files", async () => {
    const fake = fakeCatalog();
    const blobs = new MemoryBlobStore();
    const store = new NativeArchiveStore({
      catalog: fake.catalog,
      namespace: ["ns"],
      blobs,
      locations: s3LocationMapper({ bucket: "wh" }),
      fileRows: 2,
    });
    await store.ensureTable();
    await store.append({
      batchId: "wide",
      dayRange: days("2024-03-01", "2024-03-01"),
      rows: ["e5", "e3", "e1", "e4", "e2"].map((id) =>
        event(id, "2024-03-01T10:00:00.000Z"),
      ),
    });
    const files = (await blobs.list("ns/events/data/", undefined, 100)).items;
    expect(files).toHaveLength(3);
    const order: string[][] = [];
    for (const key of files) {
      const data = await bytesOf(blobs, key);
      const rows = (await parquetReadObjects({
        file: data.buffer.slice(
          data.byteOffset,
          data.byteOffset + data.byteLength,
        ) as ArrayBuffer,
      })) as Array<Record<string, unknown>>;
      order.push(rows.map((r) => String(r.event_id)));
    }
    expect(order.flat().sort()).toEqual(["e1", "e2", "e3", "e4", "e5"]);
    expect(order.map((o) => o.length).sort()).toEqual([1, 2, 2]);
    expect(fake.tables.get("ns.events")?.snapshots).toHaveLength(1);
  });

  it("is idempotent on the batch id and writes nothing for a repeat", async () => {
    const { store, keys } = await setup();
    const batch = {
      batchId: "same",
      dayRange: days("2024-03-01", "2024-03-01"),
      rows: [event("a", "2024-03-01T10:00:00.000Z")],
    };
    const first = await store.append(batch);
    const before = await keys();
    expect(await store.append(batch)).toEqual(first);
    expect(await keys()).toEqual(before);
    const [x, y] = await Promise.all([
      store.append({ ...batch, batchId: "race" }),
      store.append({ ...batch, batchId: "race" }),
    ]);
    expect(y).toEqual(x);
  });

  it("rejects empty, malformed and oversized batches before writing", async () => {
    const { store, keys } = await setup();
    const day = days("2024-03-01", "2024-03-01");
    await expect(
      store.append({ batchId: "e", dayRange: day, rows: [] }),
    ).rejects.toThrow("Empty");
    await expect(
      store.append({
        batchId: "",
        dayRange: day,
        rows: [event("a", "2024-03-01T10:00:00.000Z")],
      }),
    ).rejects.toThrow("batch id");
    await expect(
      store.append({
        batchId: "bad-range",
        dayRange: days("2024-03-02", "2024-03-01"),
        rows: [event("a", "2024-03-01T10:00:00.000Z")],
      }),
    ).rejects.toThrow("Invalid day range");
    await expect(
      store.append({
        batchId: "outside",
        dayRange: day,
        rows: [event("a", "2024-03-05T10:00:00.000Z")],
      }),
    ).rejects.toThrow("outside the batch day range");
    const small = new NativeArchiveStore({
      catalog: fakeCatalog().catalog,
      namespace: ["ns"],
      blobs: new MemoryBlobStore(),
      locations: s3LocationMapper({ bucket: "wh" }),
      batchLimits: { maxRows: 2, maxBytes: 1_000_000 },
    });
    await expect(
      small.append({
        batchId: "big",
        dayRange: day,
        rows: ["a", "b", "c"].map((id) =>
          event(id, "2024-03-01T10:00:00.000Z"),
        ),
      }),
    ).rejects.toBeInstanceOf(BatchTooLargeError);
    const tight = new NativeArchiveStore({
      catalog: fakeCatalog().catalog,
      namespace: ["ns"],
      blobs: new MemoryBlobStore(),
      locations: s3LocationMapper({ bucket: "wh" }),
      batchLimits: { maxRows: 100, maxBytes: 300 },
    });
    await expect(
      tight.append({
        batchId: "heavy",
        dayRange: day,
        rows: ["a", "b"].map((id) => event(id, "2024-03-01T10:00:00.000Z")),
      }),
    ).rejects.toBeInstanceOf(BatchTooLargeError);
    expect(await keys()).toEqual([]);
  });

  it("reads hasBatch and batchEventIds from the tagged snapshot, scoped by day and project", async () => {
    const { store } = await setup();
    await store.append({
      batchId: "ids",
      dayRange: days("2024-03-01", "2024-03-02"),
      rows: [
        event("d1", "2024-03-01T10:00:00.000Z"),
        event("d2", "2024-03-02T10:00:00.000Z"),
        event("x1", "2024-03-02T11:00:00.000Z", {
          projectId: "p2" as ProjectId,
        }),
      ],
    });
    const ids = async (p: string, b: string, a: string, z: string) =>
      [...(await store.batchEventIds(p as ProjectId, b, days(a, z)))].sort();
    expect(await ids("p1", "ids", "2024-03-01", "2024-03-02")).toEqual([
      "d1",
      "d2",
    ]);
    expect(await ids("p2", "ids", "2024-03-01", "2024-03-02")).toEqual(["x1"]);
    expect(await ids("p1", "ids", "2024-03-02", "2024-03-02")).toEqual(["d2"]);
    expect(await ids("p1", "ids", "2024-04-01", "2024-04-02")).toEqual([]);
    expect(await ids("p1", "unknown", "2024-03-01", "2024-03-02")).toEqual([]);
    expect(await store.hasBatch("ids", days("2024-03-02", "2024-03-09"))).toBe(
      true,
    );
    expect(await store.hasBatch("ids", days("2024-03-03", "2024-03-09"))).toBe(
      false,
    );
    expect(
      await store.hasBatch("unknown", days("2024-03-01", "2024-03-02")),
    ).toBe(false);
  });

  it("finds a batch by its archive_batch column when no snapshot carries the tag", async () => {
    const { store, meta } = await setup();
    await store.append({
      batchId: "legacy",
      dayRange: days("2024-03-01", "2024-03-01"),
      rows: [event("l1", "2024-03-01T10:00:00.000Z")],
    });
    // The snapshot summary disappears (expired, or written by an engine that cannot set it).
    for (const s of meta().snapshots ?? [])
      if (s.summary) delete s.summary["errtraq.batch-id"];
    expect(
      await store.hasBatch("legacy", days("2024-03-01", "2024-03-01")),
    ).toBe(true);
    expect(
      await store.hasBatch("legacy", days("2024-03-02", "2024-03-02")),
    ).toBe(false);
    expect(
      await store.hasBatch("other", days("2024-03-01", "2024-03-01")),
    ).toBe(false);
    expect(
      await store.batchEventIds(
        "p1" as ProjectId,
        "legacy",
        days("2024-03-01", "2024-03-01"),
      ),
    ).toEqual(["l1"]);
  });
});

describe("orphan sweep", () => {
  const HOUR = 3_600_000;
  it("deletes only unreferenced, aged, nonce-named data and metadata objects", async () => {
    let clock = 1_700_000_000_000;
    const { store, blobs, keys, fake, meta } = await setup({
      now: () => clock,
    });
    const batch = {
      batchId: "kept",
      dayRange: days("2024-03-01", "2024-03-01"),
      rows: [event("a", "2024-03-01T10:00:00.000Z")],
    };
    await store.append(batch);
    const referenced = await keys();
    // An attempt that wrote files and never committed (crashed before the REST call).
    const old = objectNonce(clock);
    const orphanData = `ns/events/data/received_at_day=2024-03-01/${old}.parquet`;
    const orphanList = `ns/events/metadata/snap-1-${old}.avro`;
    const orphanManifest = `ns/events/metadata/${old}-m0.avro`;
    // Never touched: catalog metadata JSON, foreign names, and a fresh orphan inside the grace.
    const metadataJson = "ns/events/metadata/00001-aaaa.metadata.json";
    const foreign = "ns/events/data/duckdb-0198.parquet";
    clock += 2 * HOUR;
    const fresh = `ns/events/data/received_at_day=2024-03-01/${objectNonce(clock)}.parquet`;
    for (const key of [
      orphanData,
      orphanList,
      orphanManifest,
      metadataJson,
      foreign,
      fresh,
    ])
      await blobs.put(key, new Uint8Array([1]));
    const result = await store.sweepOrphans({ graceMs: HOUR });
    expect(result.deleted.sort()).toEqual(
      [orphanData, orphanList, orphanManifest].sort(),
    );
    // the three orphans plus the batch's own data file, manifest and manifest list
    expect(result.candidates).toBe(6);
    expect(await keys()).toEqual(
      [...referenced, metadataJson, foreign, fresh].sort(),
    );
    // Everything the snapshot references survives and still reads.
    expect(await store.hasBatch("kept", batch.dayRange)).toBe(true);
    expect(meta().snapshots).toHaveLength(1);
    // A second sweep finds nothing; the fresh orphan goes once its grace has passed.
    expect((await store.sweepOrphans({ graceMs: HOUR })).deleted).toEqual([]);
    clock += 2 * HOUR;
    expect((await store.sweepOrphans({ graceMs: HOUR })).deleted).toEqual([
      fresh,
    ]);
    void fake;
  });

  it("removes the manifest list a 409 retry leaves behind, keeping the committed one", async () => {
    let clock = 1_700_000_000_000;
    const { store, keys, fake, meta } = await setup({ now: () => clock });
    // A competing commit lands between our load and our first commit, forcing one retry.
    const other = new NativeArchiveStore({
      catalog: fake.catalog,
      namespace: ["ns"],
      blobs: (store as unknown as { options: { blobs: MemoryBlobStore } })
        .options.blobs,
      locations: s3LocationMapper({ bucket: "wh" }),
      now: () => clock,
    });
    fake.state.beforeCommit = async (n) => {
      fake.state.beforeCommit = undefined;
      if (n === 1)
        await other.append({
          batchId: "competitor",
          dayRange: days("2024-03-01", "2024-03-01"),
          rows: [event("c1", "2024-03-01T10:00:00.000Z")],
        });
    };
    await store.append({
      batchId: "mine",
      dayRange: days("2024-03-01", "2024-03-01"),
      rows: [event("m1", "2024-03-01T11:00:00.000Z")],
    });
    expect(meta().snapshots).toHaveLength(2);
    const lists = (await keys("ns/events/metadata/")).filter((k) =>
      k.includes("/snap-"),
    );
    expect(lists).toHaveLength(3); // competitor, the lost attempt, mine
    clock += 3 * HOUR;
    const result = await store.sweepOrphans({ graceMs: HOUR });
    expect(result.deleted).toHaveLength(1);
    expect(result.deleted[0]).toMatch(/\/snap-/);
    expect(
      (await keys("ns/events/metadata/")).filter((k) => k.includes("/snap-")),
    ).toHaveLength(2);
    expect(await store.hasBatch("mine", days("2024-03-01", "2024-03-01"))).toBe(
      true,
    );
    expect(
      await store.hasBatch("competitor", days("2024-03-01", "2024-03-01")),
    ).toBe(true);
  });

  it("does nothing without candidates and bounds the deletes per call", async () => {
    let clock = 1_700_000_000_000;
    const { blobs, fake } = await setup({ now: () => clock });
    const metadata = fake.tables.get("ns.events") as TableMetadata;
    const options = {
      blobs,
      locations: s3LocationMapper({ bucket: "wh" }),
      metadata,
      graceMs: HOUR,
      now: () => clock,
    };
    expect(await sweepOrphans(options)).toEqual({
      scanned: 0,
      candidates: 0,
      deleted: [],
    });
    for (let i = 0; i < 3; i++)
      await blobs.put(
        `ns/events/data/received_at_day=2024-03-01/${objectNonce(clock)}.parquet`,
        new Uint8Array([1]),
      );
    clock += 2 * HOUR;
    const first = await sweepOrphans({ ...options, maxDeletes: 2 });
    expect(first.deleted).toHaveLength(2);
    expect(
      (await sweepOrphans({ ...options, maxDeletes: 2 })).deleted,
    ).toHaveLength(1);
    // A location outside the warehouse bucket is rejected, never mapped.
    expect(() =>
      s3LocationMapper({ bucket: "wh" }).toKey("s3://other/x"),
    ).toThrow("outside");
  });
});

// -------------------------------------------------------------- read path

const T0 = Date.parse("2024-03-01T00:00:00.000Z");
const DAY_MS = 86_400_000;
const iso = (ms: number) => new Date(ms).toISOString();

function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const byKey = (a: StoredEvent, b: StoredEvent) =>
  a.receivedAt < b.receivedAt
    ? -1
    : a.receivedAt > b.receivedAt
      ? 1
      : a.eventId < b.eventId
        ? -1
        : a.eventId > b.eventId
          ? 1
          : 0;

function expectedIds(
  all: StoredEvent[],
  q: {
    issueId?: string;
    from?: string;
    to?: string;
    order?: "asc" | "desc";
  },
): string[] {
  const rows = all
    .filter(
      (e) =>
        (!q.issueId || e.issueId === q.issueId) &&
        (!q.from || e.receivedAt >= q.from) &&
        (!q.to || e.receivedAt < q.to),
    )
    .sort(byKey);
  if (q.order !== "asc") rows.reverse();
  return rows.map((e) => e.eventId);
}

/** Pages to the end through `nextCursor`, checking `hasMore` is exact on every page. */
async function pageThrough(
  store: NativeArchiveStore,
  q: Omit<EventQuery, "cursor">,
  limit: number,
): Promise<string[]> {
  const ids: string[] = [];
  let cursor: Cursor | undefined;
  for (let pages = 0; pages < 500; pages++) {
    const page = await store.query({
      ...q,
      limit,
      ...(cursor ? { cursor } : {}),
    });
    expect(page.items.length).toBeLessThanOrEqual(limit);
    expect(page.hasMore).toBe(page.nextCursor !== null);
    ids.push(...page.items.map((e) => e.eventId));
    if (!page.hasMore) return ids;
    expect(page.items).toHaveLength(limit);
    cursor = page.nextCursor as Cursor;
  }
  throw new Error("paging did not terminate");
}

class CountingBlobs extends MemoryBlobStore {
  heads: string[] = [];
  override head(key: string) {
    this.heads.push(key);
    return super.head(key);
  }
}

describe("read path: keyset merge", () => {
  it("pages the sorted, deduplicated union of many files, days and batches in both orders", async () => {
    for (const seed of [1, 2, 3]) {
      const rand = rng(seed);
      const { store } = await setup({
        fileRows: 4,
        parquet: { rowGroupRows: 2 },
      });
      const all: StoredEvent[] = Array.from({ length: 40 }, (_, i) =>
        event(
          `e${String(i).padStart(3, "0")}`,
          iso(
            T0 +
              Math.floor(rand() * 3) * DAY_MS +
              Math.floor(rand() * 5) * 1000,
          ),
          { issueId: (rand() < 0.5 ? "i1" : "i2") as IssueId },
        ),
      );
      const batchDays = (rows: StoredEvent[]) => {
        const d = rows.map((e) => e.receivedAt.slice(0, 10)).sort();
        return days(d[0] as string, d.at(-1) as string);
      };
      const first = all.slice(0, 25);
      // The second batch repeats three events of the first: the page lists each once.
      const second = [...all.slice(25), ...first.slice(0, 3)];
      await store.append({
        batchId: "k1",
        dayRange: batchDays(first),
        rows: first,
      });
      await store.append({
        batchId: "k2",
        dayRange: batchDays(second),
        rows: second,
      });
      const mid = [...all].sort(byKey)[20]?.receivedAt as string;
      const ranges = [
        {},
        { issueId: "i1" },
        { from: mid },
        { to: mid },
        { issueId: "i2", from: iso(T0 + 1000), to: mid },
      ];
      for (const order of ["asc", "desc"] as const)
        for (const limit of [1, 3, 7, 100])
          for (const range of ranges) {
            const q = {
              projectId: project,
              order,
              ...(range.issueId ? { issueId: range.issueId as IssueId } : {}),
              ...(range.from ? { from: range.from as Timestamp } : {}),
              ...(range.to ? { to: range.to as Timestamp } : {}),
            };
            const label = JSON.stringify({ seed, order, limit, range });
            const want = expectedIds(all, { ...range, order });
            expect(await pageThrough(store, q, limit), label).toEqual(want);
            // The same pages through the exclusive `after` position.
            const ids: string[] = [];
            let after: EventQuery["after"];
            for (let i = 0; i < 200; i++) {
              const page = await store.query({
                ...q,
                limit,
                ...(after ? { after } : {}),
              });
              ids.push(...page.items.map((e) => e.eventId));
              const last = page.items.at(-1);
              if (!page.hasMore || !last) break;
              after = { receivedAt: last.receivedAt, eventId: last.eventId };
            }
            expect(ids, label).toEqual(want);
          }
    }
  }, 120_000);

  it("serves the federation: the archive tier behind the watermark gives gapless, duplicate-free pages", async () => {
    for (const seed of [1, 2, 3, 4]) {
      const rand = rng(seed);
      const active = new MemoryActiveStore();
      const { store } = await setup({
        fileRows: 3,
        parquet: { rowGroupRows: 2 },
      });
      const all: StoredEvent[] = Array.from({ length: 12 + seed * 4 }, (_, i) =>
        event(
          `f${String(i).padStart(3, "0")}`,
          iso(
            T0 +
              Math.floor(rand() * 3) * DAY_MS +
              Math.floor(rand() * 5) * 1000,
          ),
          { issueId: (rand() < 0.5 ? "i1" : "i2") as IssueId },
        ),
      );
      const cold: StoredEvent[] = [];
      for (const e of all) {
        const r = rand();
        // 40% hot only, 40% archived only, 20% in both (the delete-step window of archival)
        if (r < 0.4 || r >= 0.8)
          await active.recordEvent(
            {
              projectId: project,
              issueId: e.issueId,
              eventId: e.eventId,
              fingerprint: `fp-${e.issueId}`,
              timestamp: e.timestamp,
              receivedAt: e.receivedAt,
              title: "t",
              culprit: "",
              level: "error",
              type: "error",
              metadata: {},
            },
            e,
          );
        if (r >= 0.4) cold.push(e);
      }
      for (let i = 0; i < cold.length; i += 5) {
        const rows = cold.slice(i, i + 5);
        await store.append({
          batchId: `b${i}`,
          dayRange: summarizeBatch(rows).dayRange,
          rows,
        });
      }
      const max = cold.reduce(
        (m, e) => (e.receivedAt > m ? e.receivedAt : m),
        "",
      );
      await active.meta.compareAndSetArchiveState(project, null, {
        projectId: project,
        version: 0,
        archivedThrough: new Date(
          Date.parse(max || "2024-01-01") + 1,
        ).toISOString() as Timestamp,
        seq: 1,
      });
      const service = new EventQueryService({ store: active, archive: store });
      for (const order of ["asc", "desc"] as const)
        for (const limit of [1, 3, 100]) {
          const ids: string[] = [];
          let cursor: Cursor | undefined;
          for (let i = 0; i < 500; i++) {
            const page = await service.listByIssue({
              projectId: project,
              order,
              limit,
              ...(cursor ? { cursor } : {}),
            });
            ids.push(...page.items.map((e) => e.eventId));
            if (!page.hasMore) break;
            cursor = page.nextCursor as Cursor;
          }
          expect(ids, JSON.stringify({ seed, order, limit })).toEqual(
            expectedIds(all, { order }),
          );
        }
    }
  }, 120_000);

  it("scopes a cursor to its query, and rejects a malformed or foreign one", async () => {
    const { store } = await setup();
    await store.append({
      batchId: "c1",
      dayRange: days("2024-03-01", "2024-03-01"),
      rows: [1, 2, 3, 4].map((i) => event(`c${i}`, iso(T0 + i * 1000))),
    });
    const page = await store.query({ projectId: project, limit: 2 });
    const cursor = page.nextCursor as Cursor;
    expect(cursor).toBeTruthy();
    const next = await store.query({ projectId: project, limit: 2, cursor });
    expect(next.items.map((e) => e.eventId)).toEqual(["c2", "c1"]);
    for (const other of [
      { projectId: project, limit: 2, order: "asc" as const },
      { projectId: project, limit: 2, issueId: "issue" as IssueId },
      { projectId: project, limit: 2, from: iso(T0) as Timestamp },
      { projectId: "p2" as ProjectId, limit: 2 },
    ])
      await expect(store.query({ ...other, cursor })).rejects.toBeInstanceOf(
        InvalidCursorError,
      );
    await expect(
      store.query({ projectId: project, cursor: "nonsense" as Cursor }),
    ).rejects.toBeInstanceOf(InvalidCursorError);
    await expect(
      store.query({ projectId: project, limit: 0 }),
    ).rejects.toBeInstanceOf(InvalidCursorError);
  });

  it("answers an empty table and a project with nothing", async () => {
    const { store } = await setup();
    const empty = { items: [], hasMore: false, nextCursor: null };
    expect(await store.query({ projectId: project })).toEqual(empty);
    expect(await store.getEvent(project, "x" as EventId)).toBeNull();
    await store.append({
      batchId: "z",
      dayRange: days("2024-03-01", "2024-03-01"),
      rows: [event("z1", iso(T0))],
    });
    expect(await store.query({ projectId: "other" as ProjectId })).toEqual(
      empty,
    );
    expect(
      await store.query({
        projectId: project,
        from: iso(T0 + 10) as Timestamp,
        to: iso(T0 + 10) as Timestamp,
      }),
    ).toEqual(empty);
  });
});

describe("read path: pruning, by counting reads", () => {
  // Per day: project p1 issue i1 (4 rows), p1 issue i2 (4), p2 issue i1 (4), so three files per
  // day and two row groups of two rows per file. Event ids interleave across files on purpose.
  async function seeded() {
    const reads: ReadEvent[] = [];
    const blobs = new CountingBlobs();
    const { store } = await setup({
      blobs,
      fileRows: 4,
      parquet: { rowGroupRows: 2 },
      trace: (e) => reads.push(e),
    });
    const rows: StoredEvent[] = [];
    for (const d of [1, 2, 3])
      for (const [p, i] of [
        ["p1", "i1"],
        ["p1", "i2"],
        ["p2", "i1"],
      ] as const)
        for (let k = 0; k < 4; k++)
          rows.push(
            event(
              `${p}-${k}-${d}-${i}`,
              iso(T0 + (d - 1) * DAY_MS + (i === "i1" ? 0 : 10_000) + k * 1000),
              { projectId: p as ProjectId, issueId: i as IssueId },
            ),
          );
    await store.append({
      batchId: "prune",
      dayRange: days("2024-03-01", "2024-03-03"),
      rows,
    });
    const count = (kind: ReadEvent["kind"]) =>
      reads.filter((r) => r.kind === kind).length;
    const files = () =>
      reads
        .filter((r) => r.kind === "data-file")
        .map((r) => r.path.replace(/^.*received_at_day=/, "").slice(0, 10));
    const reset = () => {
      reads.length = 0;
      blobs.heads.length = 0;
    };
    return { store, reads, blobs, count, files, reset };
  }

  it("reads one manifest list and manifest and only the file of a day, an issue and a project", async () => {
    const { store, count, files, blobs, reset } = await seeded();
    reset();
    const page = await store.query({
      projectId:
        project === ("p1" as ProjectId) ? project : ("p1" as ProjectId),
      issueId: "i1" as IssueId,
      from: iso(T0 + DAY_MS) as Timestamp,
      to: iso(T0 + 2 * DAY_MS) as Timestamp,
      order: "asc",
    });
    expect(page.items.map((e) => e.eventId)).toEqual([
      "p1-0-2-i1",
      "p1-1-2-i1",
      "p1-2-2-i1",
      "p1-3-2-i1",
    ]);
    expect(count("manifest-list")).toBe(1);
    expect(count("manifest")).toBe(1);
    expect(files()).toEqual(["2024-03-02"]);
    expect(count("data-file")).toBe(1);
    expect(count("row-group")).toBe(2);
    expect(count("event-read")).toBe(2);
    expect(blobs.heads.filter((k) => k.endsWith(".parquet"))).toHaveLength(1);
  });

  it("skips the row groups whose statistics cannot match", async () => {
    const { store, count, reset } = await seeded();
    reset();
    // k=2 and k=3 of day 2, issue i1: the second row group only.
    const page = await store.query({
      projectId: "p1" as ProjectId,
      issueId: "i1" as IssueId,
      from: iso(T0 + DAY_MS + 2000) as Timestamp,
      to: iso(T0 + 2 * DAY_MS) as Timestamp,
      order: "asc",
    });
    expect(page.items.map((e) => e.eventId)).toEqual([
      "p1-2-2-i1",
      "p1-3-2-i1",
    ]);
    expect(count("data-file")).toBe(1);
    expect(count("row-group")).toBe(1);
    expect(count("event-read")).toBe(1);
  });

  it("never opens the files of another project", async () => {
    const { store, files, reset } = await seeded();
    reset();
    const page = await store.query({
      projectId: "p2" as ProjectId,
      order: "asc",
      limit: 100,
    });
    expect(page.items).toHaveLength(12);
    expect(files().sort()).toEqual(["2024-03-01", "2024-03-02", "2024-03-03"]);
  });

  it("stops at the newest files when a page is full", async () => {
    const { store, files, count, reset } = await seeded();
    reset();
    const page = await store.query({
      projectId: "p1" as ProjectId,
      limit: 2,
    });
    expect(page.items.map((e) => e.receivedAt)).toEqual([
      iso(T0 + 2 * DAY_MS + 13_000),
      iso(T0 + 2 * DAY_MS + 12_000),
    ]);
    expect(page.hasMore).toBe(true);
    // Six files hold p1; only the newest day's can hold the first three keys.
    expect(files().length).toBeLessThanOrEqual(2);
    expect(files().every((f) => f === "2024-03-03")).toBe(true);
    expect(count("row-group")).toBeLessThanOrEqual(4);
    // And an ascending page starts at the oldest day.
    reset();
    await store.query({ projectId: "p1" as ProjectId, limit: 2, order: "asc" });
    expect(files().every((f) => f === "2024-03-01")).toBe(true);
  });

  it("looks a hinted event up in its day, falls back for a wrong hint, and scans less with a hint", async () => {
    const { store, files, count, reset } = await seeded();
    const id = "p1-2-2-i2" as EventId;
    const at = iso(T0 + DAY_MS + 10_000 + 2000) as Timestamp;
    reset();
    expect(await store.getEvent("p1" as ProjectId, id)).toMatchObject({
      eventId: id,
    });
    const unhinted = count("data-file");
    reset();
    expect(await store.getEvent("p1" as ProjectId, id, at)).toMatchObject({
      eventId: id,
      issueId: "i2",
    });
    expect(files().every((f) => f === "2024-03-02")).toBe(true);
    expect(count("data-file")).toBeLessThan(unhinted);
    expect(count("event-read")).toBe(1);
    // A hint naming another day costs another pass, never a wrong answer.
    reset();
    expect(
      await store.getEvent("p1" as ProjectId, id, iso(T0) as Timestamp),
    ).toMatchObject({ eventId: id });
    expect(
      await store.getEvent(
        "p1" as ProjectId,
        id,
        "not a timestamp" as Timestamp,
      ),
    ).toMatchObject({ eventId: id });
    // Wrong project, unknown id: null.
    expect(await store.getEvent("p2" as ProjectId, id, at)).toBeNull();
    expect(
      await store.getEvent("p1" as ProjectId, "nope" as EventId),
    ).toBeNull();
  });
});

describe("string bound pruning", () => {
  const bytes = (s: string) => new TextEncoder().encode(s);
  it("excludes only what a possibly truncated bound proves", () => {
    expect(stringBoundsExclude(bytes("b"), bytes("d"), "a")).toBe(true);
    expect(stringBoundsExclude(bytes("b"), bytes("d"), "e")).toBe(true);
    expect(stringBoundsExclude(bytes("b"), bytes("d"), "c")).toBe(false);
    // truncated: the real bounds were "abcdef".."abcxyz"
    expect(stringBoundsExclude(bytes("abc"), bytes("abc"), "abcmno")).toBe(
      false,
    );
    expect(stringBoundsExclude(bytes("abc"), bytes("abd"), "abcz")).toBe(false);
    expect(stringBoundsExclude(bytes("abc"), bytes("abd"), "abe")).toBe(true);
    expect(stringBoundsExclude(undefined, undefined, "x")).toBe(false);
    // UTF-8 byte order puts an astral character above a high BMP one
    expect(stringBoundsExclude(bytes(""), undefined, "\u{1f600}")).toBe(false);
    expect(stringBoundsExclude(undefined, bytes(""), "\u{1f600}")).toBe(true);
    // a value shorter than the bound
    expect(stringBoundsExclude(bytes("abc"), undefined, "ab")).toBe(true);
  });
});

// ------------------------------------------------------- deletion vectors

/** Commit a snapshot that adds delete files to the head snapshot (the fake REST server's state). */
async function commitDeletes(
  ctx: Awaited<ReturnType<typeof setup>>,
  deletes: Array<
    | {
        kind: "vector";
        dataPath: string;
        positions?: number[];
        /** A complete deletion vector blob, used as is. */
        blob?: Uint8Array;
      }
    | {
        kind: "positions";
        dataPath: string;
        positions: number[];
        other?: string;
      }
    | { kind: "equality" }
  >,
): Promise<void> {
  const metadata = ctx.meta();
  const layout = tableLayout(metadata);
  const head = metadata.snapshots?.find(
    (s) => String(s["snapshot-id"]) === mainSnapshotId(metadata),
  );
  const parent = await readManifestList(
    await bytesOf(
      ctx.blobs,
      String(head?.["manifest-list"]).replace("s3://wh/", ""),
    ),
  );
  const snapshotId = BigInt(Date.now()) * 1000n + BigInt(deletes.length);
  const sequence = (metadata["last-sequence-number"] ?? 0) + 1;
  const base = String(metadata.location).replace(/\/+$/, "");
  const entries: ManifestEntry[] = [];
  let n = 0;
  for (const spec of deletes) {
    const path = `${base}/data/delete-${Date.now().toString(36)}-${n++}`;
    let dataFile: DataFile;
    if (spec.kind === "equality") {
      dataFile = {
        content: 2,
        filePath: `${path}.parquet`,
        fileFormat: "PARQUET",
        partition: {},
        recordCount: 1n,
        fileSizeInBytes: 1n,
        equalityIds: [2],
      };
    } else if (spec.kind === "vector") {
      let blob = spec.blob;
      if (!blob) {
        const positions = new RoaringPositionBitmap();
        for (const p of spec.positions ?? []) positions.add(p);
        blob = encodeDeletionVector(positions);
      }
      const { bytes } = writePuffin([
        {
          type: DELETION_VECTOR_V1,
          data: blob,
          properties: { "referenced-data-file": spec.dataPath },
        },
      ]);
      await ctx.blobs.put(`${path}.puffin`.replace("s3://wh/", ""), bytes);
      dataFile = {
        content: 1,
        filePath: `${path}.puffin`,
        fileFormat: "PUFFIN",
        partition: {},
        recordCount: BigInt(spec.positions?.length ?? 1),
        fileSizeInBytes: BigInt(bytes.length),
        referencedDataFile: spec.dataPath,
        contentOffset: 4n,
        contentSizeInBytes: BigInt(blob.length),
      };
    } else {
      const bytes = new Uint8Array(
        parquetWriteBuffer({
          columnData: [
            {
              name: "file_path",
              data: spec.positions.map(() => spec.other ?? spec.dataPath),
            },
            { name: "pos", data: spec.positions.map((p) => BigInt(p)) },
          ],
          codec: "SNAPPY",
        }),
      );
      await ctx.blobs.put(`${path}.parquet`.replace("s3://wh/", ""), bytes);
      dataFile = {
        content: 1,
        filePath: `${path}.parquet`,
        fileFormat: "PARQUET",
        partition: {},
        recordCount: BigInt(spec.positions.length),
        fileSizeInBytes: BigInt(bytes.length),
      };
    }
    entries.push({
      status: 1,
      snapshotId,
      sequenceNumber: null,
      fileSequenceNumber: null,
      dataFile,
    });
  }
  const manifestBytes = writeManifest({
    formatVersion: layout.formatVersion,
    content: "deletes",
    partitionFields: layout.partitionFields,
    schemaJson: layout.schemaJson,
    schemaId: layout.schemaId,
    partitionSpecJson: layout.partitionSpecJson,
    partitionSpecId: layout.specId,
    entries,
  });
  const manifestPath = `${base}/metadata/deletes-${snapshotId}.avro`;
  await ctx.blobs.put(manifestPath.replace("s3://wh/", ""), manifestBytes);
  const listPath = `${base}/metadata/snap-${snapshotId}-deletes.avro`;
  await ctx.blobs.put(
    listPath.replace("s3://wh/", ""),
    writeManifestList({
      formatVersion: layout.formatVersion,
      snapshotId,
      parentSnapshotId: BigInt(String(head?.["snapshot-id"])),
      sequenceNumber: BigInt(sequence),
      firstRowId:
        layout.formatVersion >= 3
          ? BigInt(String(metadata["next-row-id"] ?? 0))
          : null,
      manifests: [
        {
          manifestPath,
          manifestLength: BigInt(manifestBytes.length),
          partitionSpecId: layout.specId,
          content: 1,
          sequenceNumber: BigInt(sequence),
          minSequenceNumber: BigInt(sequence),
          addedSnapshotId: snapshotId,
          addedFilesCount: entries.length,
          existingFilesCount: 0,
          deletedFilesCount: 0,
          addedRowsCount: 1n,
          existingRowsCount: 0n,
          deletedRowsCount: 0n,
        },
        ...parent.manifests,
      ],
    }),
  );
  metadata.snapshots = [
    ...(metadata.snapshots ?? []),
    {
      "snapshot-id": String(snapshotId),
      "parent-snapshot-id": String(head?.["snapshot-id"]),
      "sequence-number": sequence,
      "timestamp-ms": Date.now(),
      "manifest-list": listPath,
      summary: { operation: "overwrite" },
    } as never,
  ];
  metadata["last-sequence-number"] = sequence;
  metadata.refs = {
    ...metadata.refs,
    main: { "snapshot-id": String(snapshotId), type: "branch" } as never,
  };
  metadata["current-snapshot-id"] = String(snapshotId);
}

/** One file of `count` events, one day, received a millisecond apart (so the row ordinal is the index). */
async function bigFile(
  count: number,
  version: 2 | 3 = 3,
): Promise<
  Awaited<ReturnType<typeof setup>> & {
    ids: string[];
    dataPath: string;
    reads: ReadEvent[];
  }
> {
  const reads: ReadEvent[] = [];
  const ctx = await setup({
    formatVersion: version,
    trace: (e) => reads.push(e),
  });
  const ids = Array.from(
    { length: count },
    (_, i) => `r${String(i).padStart(5, "0")}`,
  );
  await ctx.store.append({
    batchId: "big",
    dayRange: days("2024-03-01", "2024-03-01"),
    rows: ids.map((id, i) => event(id, iso(T0 + i))),
  });
  const data = (await ctx.keys("ns/events/data/")).filter((k) =>
    k.endsWith(".parquet"),
  );
  expect(data).toHaveLength(1);
  return { ...ctx, ids, dataPath: `s3://wh/${data[0]}`, reads };
}

describe("read path: deletion vectors", () => {
  async function surviving(
    ctx: Awaited<ReturnType<typeof bigFile>>,
    deleted: Set<number>,
  ) {
    const want = ctx.ids.filter((_, i) => !deleted.has(i));
    const got = await pageThrough(
      ctx.store,
      { projectId: project, order: "asc" },
      1000,
    );
    expect(got).toEqual(want);
    expect(
      await pageThrough(ctx.store, { projectId: project, order: "desc" }, 777),
    ).toEqual([...want].reverse());
    return want;
  }

  it("drops the rows of an array container, across row-group boundaries", async () => {
    const ctx = await bigFile(5000);
    const deleted = new Set([0, 1, 2047, 2048, 2049, 4095, 4096, 4999]);
    await commitDeletes(ctx, [
      { kind: "vector", dataPath: ctx.dataPath, positions: [...deleted] },
    ]);
    await surviving(ctx, deleted);
    for (const gone of deleted)
      expect(
        await ctx.store.getEvent(project, ctx.ids[gone] as EventId),
      ).toBeNull();
    expect(
      await ctx.store.getEvent(project, "r00003" as EventId),
    ).toMatchObject({ eventId: "r00003" });
  });

  it("drops the rows of a bitmap container", async () => {
    const ctx = await bigFile(9000);
    // 4500 positions in one 16-bit block: a bitset container.
    const deleted = new Set(Array.from({ length: 4500 }, (_, i) => i * 2));
    await commitDeletes(ctx, [
      { kind: "vector", dataPath: ctx.dataPath, positions: [...deleted] },
    ]);
    await surviving(ctx, deleted);
  }, 60_000);

  it("drops the rows of run containers (the official roaring test vector as a deletion vector)", async () => {
    const ctx = await bigFile(9000);
    const vector = new Uint8Array(
      readFileSync(new URL("./fixtures/bitmapwithruns.bin", import.meta.url)),
    );
    // 64-bit portable layout: one 32-bit bitmap under key 0. It holds the multiples of 1000 below
    // 100000, the multiples of 3 from 300000, and [700000, 800000) (run containers).
    const wrapped = new Uint8Array(8 + 4 + vector.length);
    new DataView(wrapped.buffer).setBigUint64(0, 1n, true);
    wrapped.set(vector, 12);
    const positions = RoaringPositionBitmap.deserialize(wrapped);
    expect(positions.has(1000)).toBe(true);
    expect(positions.has(750_000)).toBe(true);
    const body = new Uint8Array(4 + 4 + wrapped.length + 4);
    body.set([0xd1, 0xd3, 0x39, 0x64], 4);
    body.set(wrapped, 8);
    const view = new DataView(body.buffer);
    view.setUint32(0, 4 + wrapped.length, false);
    view.setUint32(
      8 + wrapped.length,
      crc32(body.subarray(4, 8 + wrapped.length)),
      false,
    );
    expect(() => decodeDeletionVector(body)).not.toThrow();
    await commitDeletes(ctx, [
      { kind: "vector", dataPath: ctx.dataPath, blob: body },
    ]);
    const deleted = new Set([0, 1, 2, 3, 4, 5, 6, 7, 8].map((i) => i * 1000));
    await surviving(ctx, deleted);
  }, 60_000);

  it("reads the deletion vector once per file and applies only the one naming that file", async () => {
    const ctx = await bigFile(100);
    await commitDeletes(ctx, [
      { kind: "vector", dataPath: ctx.dataPath, positions: [5, 6] },
      {
        kind: "vector",
        dataPath: `${ctx.dataPath}.elsewhere`,
        positions: [7, 8],
      },
    ]);
    ctx.reads.length = 0;
    const got = await pageThrough(
      ctx.store,
      { projectId: project, order: "asc" },
      30,
    );
    expect(got).toHaveLength(98);
    expect(got).toContain("r00007");
    expect(got).not.toContain("r00005");
    // four pages over one file: footer and deletion vector are read per page, never per row group
    expect(ctx.reads.filter((r) => r.kind === "delete-file")).toHaveLength(4);
  });

  it("applies v2 position-delete files, matched by file path, and refuses equality deletes", async () => {
    const ctx = await bigFile(100, 2);
    await commitDeletes(ctx, [
      { kind: "positions", dataPath: ctx.dataPath, positions: [10, 11, 99] },
      // rows of another data file: no effect on this one
      {
        kind: "positions",
        dataPath: ctx.dataPath,
        positions: [20],
        other: "s3://wh/ns/events/data/other.parquet",
      },
    ]);
    const got = await pageThrough(
      ctx.store,
      { projectId: project, order: "asc" },
      1000,
    );
    expect(got).toHaveLength(97);
    expect(got).not.toContain("r00010");
    expect(got).not.toContain("r00099");
    expect(got).toContain("r00020");
    expect(await ctx.store.getEvent(project, "r00011" as EventId)).toBeNull();
    await commitDeletes(ctx, [{ kind: "equality" }]);
    await expect(
      ctx.store.query({ projectId: project }),
    ).rejects.toBeInstanceOf(UnsupportedQueryError);
  });
});

// ------------------------------------------------------------ M6l1: deletes

describe("deletes through deletion vectors", () => {
  const email = (value: string) =>
    ({
      kind: "reduced",
      keys: [{ field: "email", version: "identity", digest: value }],
    }) as const;
  const keyOf = (location: string) => location.replace("s3://wh/", "");
  const subject = (id: string, n: number, who = "s@example.org") =>
    event(id, `2024-03-01T10:00:${String(n).padStart(2, "0")}.000Z`, {
      user: { email: who },
    });

  async function liveIds(store: NativeArchiveStore): Promise<string[]> {
    return (
      await pageThrough(store, { projectId: project, order: "asc" }, 2)
    ).map(String);
  }

  /** The head snapshot's delete manifests with their entries, sequence numbers resolved. */
  async function deleteManifests(blobs: MemoryBlobStore, meta: TableMetadata) {
    const head = meta.snapshots?.find(
      (x) => String(x["snapshot-id"]) === mainSnapshotId(meta),
    );
    const list = await readManifestList(
      await bytesOf(blobs, keyOf(head?.["manifest-list"] as string)),
    );
    const out = [];
    for (const manifest of list.manifests) {
      if (manifest.content !== 1) continue;
      const entries = (
        await readManifest(await bytesOf(blobs, keyOf(manifest.manifestPath)))
      ).entries;
      out.push({ manifest, entries });
    }
    return out;
  }

  async function seed(options: Parameters<typeof setup>[0] = {}, rows = 6) {
    const ctx = await setup({ fileRows: 2, ...options });
    await ctx.store.append({
      batchId: "seed",
      dayRange: days("2024-03-01", "2024-03-01"),
      rows: Array.from({ length: rows }, (_, i) =>
        subject(
          `e${i}`,
          i,
          i % 2 === 0 ? "s@example.org" : "other@example.org",
        ),
      ),
    });
    return ctx;
  }

  it("writes one merged DV per file, a delete manifest with its sequence number, and hides the rows", async () => {
    const { store, blobs, meta } = await seed();
    const before = meta()["last-sequence-number"] as number;
    const result = await store.deleteWhere({
      erasureId: "x1" as ErasureId,
      projectId: project,
      selector: email("s@example.org"),
      before: t("2024-03-01T10:00:59.000Z"),
    });
    expect(result.rowsDeleted).toBe(3);
    expect(result.files).toHaveLength(3);
    expect(result.snapshotId).toBe(mainSnapshotId(meta()));
    expect(await liveIds(store)).toEqual(["e1", "e3", "e5"]);
    const snapshot = meta().snapshots?.at(-1) as Record<string, unknown>;
    expect(snapshot["sequence-number"]).toBe(before + 1);
    expect(snapshot.summary).toMatchObject({
      operation: "delete",
      "errtraq.erasure-id": "x1",
      "errtraq.deleted-rows": "3",
      "errtraq.project-id": "p1",
      "added-dvs": "3",
    });
    const [only, ...rest] = await deleteManifests(blobs, meta());
    expect(rest).toEqual([]);
    expect(only?.manifest).toMatchObject({
      content: 1,
      sequenceNumber: BigInt(before + 1),
      minSequenceNumber: BigInt(before + 1),
      addedFilesCount: 3,
      addedRowsCount: 3n,
    });
    // Every entry is an ADDED puffin DV whose blob range matches the Puffin footer.
    expect(
      (only?.entries ?? []).map((e) => e.dataFile.referencedDataFile).sort(),
    ).toEqual(result.files);
    for (const entry of only?.entries ?? []) {
      const file = entry.dataFile;
      expect(entry.status).toBe(MANIFEST_STATUS.added);
      expect(file).toMatchObject({
        content: FILE_CONTENT.positionDeletes,
        fileFormat: "puffin",
        recordCount: 1n,
      });
      const bytes = await bytesOf(blobs, keyOf(file.filePath));
      expect(BigInt(bytes.length)).toBe(file.fileSizeInBytes);
      const puffin = readPuffin(bytes);
      const blob = puffin.metadata.blobs.find(
        (b) => BigInt(b.offset) === file.contentOffset,
      );
      expect(blob).toMatchObject({
        type: DELETION_VECTOR_V1,
        length: Number(file.contentSizeInBytes),
        properties: { "referenced-data-file": file.referencedDataFile },
      });
      const index = puffin.metadata.blobs.indexOf(blob as never);
      expect(decodeDeletionVector(puffin.blob(index)).cardinality).toBe(1);
    }
  });

  it("is idempotent per erasure id, also after the snapshot's summary is gone", async () => {
    const { store, blobs, meta, keys } = await seed();
    const request = {
      erasureId: "again" as ErasureId,
      projectId: project,
      selector: email("s@example.org"),
      before: t("2024-03-01T10:00:59.000Z"),
    };
    const first = await store.deleteWhere(request);
    const original = { ...(meta().snapshots?.at(-1)?.summary ?? {}) };
    const snapshots = meta().snapshots?.length;
    expect(await store.deleteWhere(request)).toEqual(first);
    expect(meta().snapshots).toHaveLength(snapshots as number);
    // The record object is the durable answer: expiry removed the snapshot and its summary.
    meta().snapshots = (meta().snapshots ?? []).slice(-1).map((x) => ({
      ...x,
      summary: { operation: "delete" },
    }));
    expect(await store.deleteWhere(request)).toEqual(first);
    // Without the record the tagged snapshot answers, files included.
    const record = (await keys("ns/events/errtraq/erasures/")).filter((k) =>
      k.endsWith("again.json"),
    );
    expect(record).toHaveLength(1);
    meta().snapshots = (meta().snapshots ?? []).map((x) => ({
      ...x,
      summary: original,
    }));
    await blobs.delete(record[0] as string);
    expect(await store.deleteWhere(request)).toEqual(first);
    expect(await keys("ns/events/errtraq/erasures/")).toEqual(record);
    // With neither, the selector matches nothing new.
    meta().snapshots = (meta().snapshots ?? []).map((x) => ({
      ...x,
      summary: { operation: "delete" },
    }));
    await blobs.delete(record[0] as string);
    expect(await store.deleteWhere(request)).toEqual({
      snapshotId: null,
      rowsDeleted: 0,
      files: [],
    });
  });

  it("merges into the live DV of a file: one live DV per data file, sequence numbers kept", async () => {
    const { store, blobs, meta } = await seed({}, 6);
    const first = await store.deleteWhere({
      erasureId: "m1" as ErasureId,
      projectId: project,
      selector: { kind: "eventIds", eventIds: ["e0", "e2"] as EventId[] },
      before: t("2024-03-01T10:00:59.000Z"),
    });
    expect(first.rowsDeleted).toBe(2);
    const firstSequence = meta()["last-sequence-number"] as number;
    // e0 and e1 share a data file; e1 joins e0's vector, e2's file is untouched.
    const second = await store.deleteWhere({
      erasureId: "m2" as ErasureId,
      projectId: project,
      selector: { kind: "eventIds", eventIds: ["e1", "e0"] as EventId[] },
      before: t("2024-03-01T10:00:59.000Z"),
    });
    expect(second.rowsDeleted).toBe(1);
    expect(second.files).toHaveLength(1);
    expect(await liveIds(store)).toEqual(["e3", "e4", "e5"]);
    const manifests = await deleteManifests(blobs, meta());
    const live = manifests.flatMap(({ entries }) =>
      entries.filter((e) => e.status !== MANIFEST_STATUS.deleted),
    );
    const byFile = new Map<string, bigint[]>();
    for (const entry of live)
      byFile.set(entry.dataFile.referencedDataFile as string, [
        ...(byFile.get(entry.dataFile.referencedDataFile as string) ?? []),
        entry.dataFile.recordCount,
      ]);
    expect([...byFile.values()].every((v) => v.length === 1)).toBe(true);
    expect([...byFile.values()].map((v) => v[0]).sort()).toEqual([1n, 2n]);
    // The first manifest held two DVs; one was superseded. It is rewritten: the old entry
    // DELETED, the other EXISTING with its original (explicit) sequence numbers.
    const rewritten = manifests.find(({ entries }) =>
      entries.some((e) => e.status === MANIFEST_STATUS.deleted),
    );
    expect(rewritten).toBeDefined();
    expect(rewritten?.manifest).toMatchObject({
      sequenceNumber: BigInt(meta()["last-sequence-number"] as number),
      minSequenceNumber: BigInt(firstSequence),
      existingFilesCount: 1,
      deletedFilesCount: 1,
    });
    const kept = rewritten?.entries.find(
      (e) => e.status === MANIFEST_STATUS.existing,
    );
    expect(kept?.sequenceNumber).toBe(BigInt(firstSequence));
    expect(kept?.fileSequenceNumber).toBe(BigInt(firstSequence));
    // The new DV is in the delete manifest added by the second snapshot, with that sequence.
    const added = manifests.find(({ entries }) =>
      entries.some((e) => e.status === MANIFEST_STATUS.added),
    );
    expect(added?.manifest.sequenceNumber).toBe(
      BigInt(meta()["last-sequence-number"] as number),
    );
    // A third delete of an already deleted row finds nothing.
    expect(
      await store.deleteWhere({
        erasureId: "m3" as ErasureId,
        projectId: project,
        selector: { kind: "eventIds", eventIds: ["e0"] as EventId[] },
        before: t("2024-03-01T10:00:59.000Z"),
      }),
    ).toEqual({ snapshotId: null, rowsDeleted: 0, files: [] });
  });

  it("drops a delete manifest whose entries were all superseded", async () => {
    const { store, blobs, meta } = await seed({ fileRows: 10 }, 4);
    await store.deleteWhere({
      erasureId: "d1" as ErasureId,
      projectId: project,
      selector: { kind: "eventIds", eventIds: ["e0"] as EventId[] },
      before: t("2024-03-01T10:00:59.000Z"),
    });
    await store.deleteWhere({
      erasureId: "d2" as ErasureId,
      projectId: project,
      selector: { kind: "eventIds", eventIds: ["e1"] as EventId[] },
      before: t("2024-03-01T10:00:59.000Z"),
    });
    const manifests = await deleteManifests(blobs, meta());
    expect(manifests).toHaveLength(1);
    expect(manifests[0]?.entries).toHaveLength(1);
    expect(manifests[0]?.entries[0]?.dataFile.recordCount).toBe(2n);
    expect(await liveIds(store)).toEqual(["e2", "e3"]);
  });

  it("masks only up to the before bound, and an empty selector or no match writes nothing", async () => {
    const { store, meta } = await seed();
    const snapshots = meta().snapshots?.length;
    const bounded = await store.deleteWhere({
      erasureId: "b1" as ErasureId,
      projectId: project,
      selector: email("s@example.org"),
      before: t("2024-03-01T10:00:02.000Z"),
    });
    expect(bounded.rowsDeleted).toBe(2); // e0 and e2; e4 is later
    expect(await liveIds(store)).toEqual(["e1", "e3", "e4", "e5"]);
    for (const selector of [
      { kind: "reduced", keys: [] },
      { kind: "eventIds", eventIds: [] },
      email("nobody@example.org"),
    ] as const)
      expect(
        await store.deleteWhere({
          erasureId: `none-${JSON.stringify(selector).length}` as ErasureId,
          projectId: project,
          selector,
          before: t("2024-03-01T10:00:59.000Z"),
        }),
      ).toEqual({ snapshotId: null, rowsDeleted: 0, files: [] });
    expect(meta().snapshots).toHaveLength((snapshots as number) + 1);
    // another project's identical subject is untouched
    expect(
      (
        await store.deleteWhere({
          erasureId: "foreign" as ErasureId,
          projectId: "other" as ProjectId,
          selector: email("s@example.org"),
          before: t("2024-03-01T10:00:59.000Z"),
        })
      ).rowsDeleted,
    ).toBe(0);
  });

  it("retention: deleteOlderThan is exclusive and deleteProject isolates projects, both idempotent", async () => {
    const { store } = await setup({ fileRows: 3 });
    await store.append({
      batchId: "r",
      dayRange: days("2024-03-01", "2024-03-03"),
      rows: [
        event("old1", "2024-03-01T10:00:00.000Z"),
        event("old2", "2024-03-02T10:00:00.000Z"),
        event("edge", "2024-03-03T00:00:00.000Z"),
        event("new", "2024-03-03T10:00:00.000Z"),
        event("foreign", "2024-03-01T10:00:00.000Z", {
          projectId: "q" as ProjectId,
        }),
      ],
    });
    const cutoff = t("2024-03-03T00:00:00.000Z");
    expect(await store.deleteOlderThan(project, cutoff)).toEqual({
      rowsDeleted: 2,
    });
    expect(await store.deleteOlderThan(project, cutoff)).toEqual({
      rowsDeleted: 0,
    });
    expect(await liveIds(store)).toEqual(["edge", "new"]);
    expect(await store.deleteProject(project)).toEqual({ rowsDeleted: 2 });
    expect(await store.deleteProject(project)).toEqual({ rowsDeleted: 0 });
    expect(await liveIds(store)).toEqual([]);
    expect(
      (await store.query({ projectId: "q" as ProjectId })).items.map(
        (e) => e.eventId,
      ),
    ).toEqual(["foreign"]);
  });

  it("rebases a 409 onto a concurrent append and onto a concurrent DV of the same file", async () => {
    const { store, fake, meta } = await seed({ fileRows: 10 }, 4);
    let raced = false;
    fake.state.beforeCommit = async () => {
      if (raced) return;
      raced = true;
      // Another writer (a second erasure on the same file) commits first.
      await store.deleteWhere({
        erasureId: "racer" as ErasureId,
        projectId: project,
        selector: { kind: "eventIds", eventIds: ["e3"] as EventId[] },
        before: t("2024-03-01T10:00:59.000Z"),
      });
    };
    const result = await store.deleteWhere({
      erasureId: "mine" as ErasureId,
      projectId: project,
      selector: { kind: "eventIds", eventIds: ["e0", "e1"] as EventId[] },
      before: t("2024-03-01T10:00:59.000Z"),
    });
    expect(result.rowsDeleted).toBe(2);
    expect(await liveIds(store)).toEqual(["e2"]);
    expect(
      meta().snapshots?.filter((x) => x.summary?.operation === "delete"),
    ).toHaveLength(2);
  });

  it("returns the committed snapshot when a commit's outcome was unknown", async () => {
    const { store, fake, meta } = await seed();
    fake.state.failAfterApply = fake.state.commits + 1;
    const withId = await store.deleteWhere({
      erasureId: "unknown" as ErasureId,
      projectId: project,
      selector: email("s@example.org"),
      before: t("2024-03-01T10:00:59.000Z"),
    });
    expect(withId.rowsDeleted).toBe(3);
    expect(withId.files).toHaveLength(3);
    expect(
      meta().snapshots?.filter((x) => x.summary?.operation === "delete"),
    ).toHaveLength(1);
    fake.state.failAfterApply = fake.state.commits + 1;
    // No erasure id: the retry finds nothing left and reports what the unknown attempt did.
    expect(await store.deleteProject(project)).toEqual({ rowsDeleted: 3 });
    expect(
      meta().snapshots?.filter((x) => x.summary?.operation === "delete"),
    ).toHaveLength(2);
    expect(await liveIds(store)).toEqual([]);
  });

  it("keeps live deletion vectors in the orphan sweep and removes superseded ones after the grace", async () => {
    let clock = 1_700_000_000_000;
    const { store, keys } = await seed({ now: () => clock, fileRows: 10 }, 4);
    const del = (id: string, eventId: string) =>
      store.deleteWhere({
        erasureId: id as ErasureId,
        projectId: project,
        selector: { kind: "eventIds", eventIds: [eventId] as EventId[] },
        before: t("2024-03-01T10:00:59.000Z"),
      });
    await del("s1", "e0");
    clock += 1000;
    await del("s2", "e1");
    const puffins = (await keys()).filter((k) => k.endsWith(".puffin"));
    expect(puffins).toHaveLength(2);
    clock += 2 * 3_600_000;
    const swept = await store.sweepOrphans({ graceMs: 3_600_000 });
    // Both DVs are referenced by a snapshot (the first by the earlier snapshot): nothing goes.
    expect(swept.deleted).toEqual([]);
    expect(await liveIds(store)).toEqual(["e2", "e3"]);
  });

  it("rejects row deletes on a v2 table, saying why, and declares position-delete", async () => {
    const { store } = await seed({ formatVersion: 2 }, 2);
    expect(store.capabilities.rowDelete).toBe("position-delete");
    await expect(
      store.deleteWhere({
        erasureId: "v2" as ErasureId,
        projectId: project,
        selector: email("s@example.org"),
        before: t("2024-03-01T10:00:59.000Z"),
      }),
    ).rejects.toBeInstanceOf(UnsupportedQueryError);
    await expect(
      store.deleteOlderThan(project, t("2025-01-01T00:00:00.000Z")),
    ).rejects.toBeInstanceOf(UnsupportedQueryError);
    await expect(store.deleteProject(project)).rejects.toBeInstanceOf(
      UnsupportedQueryError,
    );
  });
});

// -------------------------------------------- M6l2: hardErase and expireSnapshots

describe("hardErase and expireSnapshots", () => {
  const email = (value: string) =>
    ({
      kind: "reduced",
      keys: [{ field: "email", version: "identity", digest: value }],
    }) as const;
  const keyOf = (location: string) => location.replace("s3://wh/", "");
  const subject = (id: string, n: number, who: string) =>
    event(id, `2024-03-01T10:00:${String(n).padStart(2, "0")}.000Z`, {
      user: { email: who },
    });
  const cutoff = t("2024-03-01T10:00:59.000Z");
  const erase = (id: string, who = "s@example.org") => ({
    erasureId: id as ErasureId,
    projectId: project,
    selector: email(who),
    before: cutoff,
  });
  const HOUR = 3_600_000;

  /** A clock the tests move by hand; snapshot times and object names follow it. */
  function clock(start = 1_700_000_000_000) {
    const state = { ms: start };
    return { state, now: () => state.ms };
  }

  async function seed(
    options: Parameters<typeof setup>[0] = {},
    rows = 6,
    who: (i: number) => string = (i) =>
      i % 2 === 0 ? "s@example.org" : "other@example.org",
  ) {
    const ctx = await setup({ fileRows: 2, ...options });
    await ctx.store.append({
      batchId: "seed",
      dayRange: days("2024-03-01", "2024-03-01"),
      rows: Array.from({ length: rows }, (_, i) => subject(`e${i}`, i, who(i))),
    });
    return ctx;
  }

  async function headManifests(blobs: MemoryBlobStore, meta: TableMetadata) {
    const head = meta.snapshots?.find(
      (x) => String(x["snapshot-id"]) === mainSnapshotId(meta),
    );
    const list = await readManifestList(
      await bytesOf(blobs, keyOf(head?.["manifest-list"] as string)),
    );
    const out = [];
    for (const manifest of list.manifests)
      out.push({
        manifest,
        entries: (
          await readManifest(await bytesOf(blobs, keyOf(manifest.manifestPath)))
        ).entries,
      });
    return out;
  }

  /** The lineage columns of a data file: event id, `_row_id`, `_last_updated_sequence_number`. */
  async function lineageOf(blobs: MemoryBlobStore, location: string) {
    const bytes = await bytesOf(blobs, keyOf(location));
    const rows = (await parquetReadObjects({
      file: bytes.buffer.slice(
        bytes.byteOffset,
        bytes.byteOffset + bytes.byteLength,
      ) as ArrayBuffer,
    })) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: r.event_id as string,
      row: r._row_id as bigint | null,
      seq: r._last_updated_sequence_number as bigint | null,
    }));
  }

  const liveFiles = (
    manifests: Awaited<ReturnType<typeof headManifests>>,
    content: number,
  ) =>
    manifests
      .filter((m) => m.manifest.content === content)
      .flatMap((m) => m.entries)
      .filter((e) => e.status !== MANIFEST_STATUS.deleted)
      .map((e) => e.dataFile.filePath)
      .sort();

  async function liveIds(store: NativeArchiveStore): Promise<string[]> {
    return (
      await pageThrough(store, { projectId: project, order: "asc" }, 2)
    ).map(String);
  }

  it("rewrites the masked files into a replace snapshot that keeps each kept row's lineage", async () => {
    const { store, blobs, meta } = await seed();
    const dataBefore = liveFiles(await headManifests(blobs, meta()), 0);
    expect(dataBefore).toHaveLength(3);
    const deleted = await store.deleteWhere(erase("x1"));
    expect(deleted.rowsDeleted).toBe(3);
    const nextRowBefore = Number(meta()["next-row-id"]);
    const sequenceBefore = meta()["last-sequence-number"] as number;
    expect(await store.scanForSubject("s@example.org")).not.toEqual([]);

    const result = await store.hardErase({
      erasureId: "x1" as ErasureId,
      files: deleted.files,
    });
    expect(result.snapshotId).toBe(mainSnapshotId(meta()));
    const snapshot = meta().snapshots?.at(-1) as Record<string, unknown>;
    expect(snapshot["sequence-number"]).toBe(sequenceBefore + 1);
    expect(snapshot.summary).toMatchObject({
      operation: "replace",
      "errtraq.hard-erase-id": "x1",
      "added-data-files": "3",
      "deleted-data-files": "3",
      "added-records": "3",
      "deleted-records": "6",
      "removed-dvs": "3",
    });
    // The catalog advanced next-row-id by the snapshot's added-rows (every existing row of a
    // rewritten manifest counts, as Java's list writer does, plus the three added).
    expect(Number(meta()["next-row-id"])).toBe(
      nextRowBefore + Number(snapshot["added-rows"]),
    );
    expect(await liveIds(store)).toEqual(["e1", "e3", "e5"]);

    const manifests = await headManifests(blobs, meta());
    // The new data manifest: the three rewritten files ADDED.
    const addedManifest = manifests.find(
      (m) => m.manifest.content === 0 && m.manifest.addedFilesCount === 3,
    );
    expect(addedManifest?.entries.map((e) => e.status)).toEqual([
      MANIFEST_STATUS.added,
      MANIFEST_STATUS.added,
      MANIFEST_STATUS.added,
    ]);
    expect(addedManifest?.manifest.firstRowId).not.toBeNull();
    // The old data manifest: every old file DELETED with its sequence number and first_row_id
    // explicit, nothing live left.
    const replaced = manifests.find(
      (m) => m.manifest.content === 0 && m.manifest.deletedFilesCount === 3,
    );
    expect(replaced?.manifest).toMatchObject({
      existingFilesCount: 0,
      deletedRowsCount: 6n,
    });
    expect(replaced?.entries.map((e) => e.status)).toEqual([2, 2, 2]);
    expect(replaced?.entries.map((e) => e.dataFile.firstRowId).sort()).toEqual([
      0n,
      2n,
      4n,
    ]);
    expect(replaced?.entries.every((e) => e.sequenceNumber === 1n)).toBe(true);
    // The applied vectors: DELETED in a rewritten delete manifest.
    const retired = manifests.find((m) => m.manifest.content === 1);
    expect(retired?.entries.map((e) => e.status)).toEqual([2, 2, 2]);
    expect(retired?.manifest).toMatchObject({
      deletedFilesCount: 3,
      existingFilesCount: 0,
    });
    // Live: the three new data files and no delete file.
    const dataAfter = liveFiles(manifests, 0);
    expect(dataAfter).toHaveLength(3);
    expect(dataAfter.some((f) => dataBefore.includes(f))).toBe(false);
    expect(liveFiles(manifests, 1)).toEqual([]);
    // Lineage: kept rows keep `_row_id` (old first_row_id + ordinal) and the old sequence number.
    const rows = (
      await Promise.all(dataAfter.map((f) => lineageOf(blobs, f)))
    ).flat();
    expect(rows.sort((a, b) => (a.id < b.id ? -1 : 1))).toEqual([
      { id: "e1", row: 1n, seq: 1n },
      { id: "e3", row: 3n, seq: 1n },
      { id: "e5", row: 5n, seq: 1n },
    ]);
    // Row-level data survives the rewrite.
    expect(await store.getEvent(project, "e3" as EventId)).toMatchObject({
      eventId: "e3",
      user: { email: "other@example.org" },
    });
  });

  it("keeps lineage across a second rewrite, reading the columns the first one wrote", async () => {
    const { store, blobs, meta } = await seed({}, 4, () => "s@example.org");
    // e0..e3 in two files (fileRows 2): rows 0..1 and 2..3
    const first = await store.deleteWhere({
      erasureId: "r1" as ErasureId,
      projectId: project,
      selector: { kind: "eventIds", eventIds: ["e0", "e2"] as EventId[] },
      before: cutoff,
    });
    await store.hardErase({ erasureId: "r1" as ErasureId, files: first.files });
    const second = await store.deleteWhere({
      erasureId: "r2" as ErasureId,
      projectId: project,
      selector: { kind: "eventIds", eventIds: ["e1"] as EventId[] },
      before: cutoff,
    });
    await store.hardErase({
      erasureId: "r2" as ErasureId,
      files: second.files,
    });
    expect(await liveIds(store)).toEqual(["e3"]);
    const manifests = await headManifests(blobs, meta());
    const rows = (
      await Promise.all(liveFiles(manifests, 0).map((f) => lineageOf(blobs, f)))
    ).flat();
    expect(rows).toEqual([{ id: "e3", row: 3n, seq: 1n }]);
    // The rewritten manifest of the second erasure describes the first one's file with explicit
    // first_row_id (new files get their range from the catalog on commit).
    for (const m of manifests.filter((x) => x.manifest.content === 0))
      for (const e of m.entries)
        if (e.status !== MANIFEST_STATUS.added)
          expect(e.dataFile.firstRowId).not.toBeNull();
  });

  it("drops a file whose rows are all masked and still retires its vector", async () => {
    const { store, blobs, meta } = await seed({}, 4, () => "s@example.org");
    const deleted = await store.deleteWhere(erase("all"));
    expect(deleted.rowsDeleted).toBe(4);
    await store.hardErase({
      erasureId: "all" as ErasureId,
      files: deleted.files,
    });
    const manifests = await headManifests(blobs, meta());
    expect(liveFiles(manifests, 0)).toEqual([]);
    expect(liveFiles(manifests, 1)).toEqual([]);
    expect(meta().snapshots?.at(-1)?.summary).toMatchObject({
      "added-data-files": "0",
      "deleted-data-files": "2",
    });
    expect(await liveIds(store)).toEqual([]);
  });

  it("is idempotent per erasure id, and files that already left the table are not an error", async () => {
    const { store, meta } = await seed();
    const deleted = await store.deleteWhere(erase("i1"));
    const request = { erasureId: "i1" as ErasureId, files: deleted.files };
    const first = await store.hardErase(request);
    const snapshots = meta().snapshots?.length;
    expect(await store.hardErase(request)).toEqual(first);
    expect(meta().snapshots).toHaveLength(snapshots as number);
    // another id naming the same, now gone, files: nothing to rewrite
    expect(
      await store.hardErase({
        erasureId: "i2" as ErasureId,
        files: deleted.files,
      }),
    ).toEqual(first);
    expect(meta().snapshots).toHaveLength(snapshots as number);
  });

  it("leaves a named file alone when no vector masks anything in it", async () => {
    const { store, meta } = await seed();
    const files = (await store.deleteWhere(erase("n1", "nobody@example.org")))
      .files;
    expect(files).toEqual([]);
    const head = mainSnapshotId(meta());
    expect(
      await store.hardErase({ erasureId: "n1" as ErasureId, files }),
    ).toEqual({ snapshotId: head });
    expect(meta().snapshots).toHaveLength(1);
  });

  it("rebuilds on a 409, and rewrites a file again when a vector changed under it", async () => {
    const { store, fake, meta, blobs } = await seed({ fileRows: 3 }, 6, (i) =>
      i < 2 ? `gone${i}@example.org` : "s@example.org",
    );
    const deleted = await store.deleteWhere({
      erasureId: "c1" as ErasureId,
      projectId: project,
      selector: { kind: "eventIds", eventIds: ["e0"] as EventId[] },
      before: cutoff,
    });
    expect(deleted.files).toHaveLength(1);
    let injected = false;
    fake.state.beforeCommit = async () => {
      if (injected) return;
      injected = true;
      // another writer masks e1 (same file) and appends a batch before our commit lands
      await store.deleteWhere({
        erasureId: "c2" as ErasureId,
        projectId: project,
        selector: { kind: "eventIds", eventIds: ["e1"] as EventId[] },
        before: cutoff,
      });
      await store.append({
        batchId: "late",
        dayRange: days("2024-03-01", "2024-03-01"),
        rows: [subject("late", 30, "o@example.org")],
      });
    };
    const writes: string[] = [];
    const put = blobs.put.bind(blobs);
    blobs.put = async (key, body, metadata) => {
      if (key.endsWith(".parquet")) writes.push(key);
      return put(key, body, metadata);
    };
    const result = await store.hardErase({
      erasureId: "c1" as ErasureId,
      files: deleted.files,
    });
    expect(result.snapshotId).toBe(mainSnapshotId(meta()));
    // the file was rewritten twice: once per DV state (the late append wrote one more file)
    expect(writes).toHaveLength(3);
    // e0 and e1 are both gone from the surviving data; e2 lives in the second rewrite
    const manifests = await headManifests(blobs, meta());
    expect(liveFiles(manifests, 1)).toEqual([]);
    expect(await liveIds(store)).toEqual(["e2", "e3", "e4", "e5", "late"]);
    const rows = (
      await Promise.all(liveFiles(manifests, 0).map((f) => lineageOf(blobs, f)))
    ).flat();
    expect(rows.map((r) => r.id).sort()).toEqual(
      ["e2", "e3", "e4", "e5", "late"].sort(),
    );
    expect(rows.find((r) => r.id === "e2")).toMatchObject({ row: 2n, seq: 1n });
    // the abandoned first rewrite (it held e1, masked meanwhile) is gone, not left for the sweep
    expect(
      (await blobs.list("", undefined, 1000)).items.filter((k) =>
        k.endsWith(".parquet"),
      ),
    ).toHaveLength(4); // the originals A and B, the second rewrite of A, and the late append
    await store.expireSnapshots(
      new Date(Date.now() + 1000).toISOString() as Timestamp,
    );
    for (const gone of ["gone0@example.org", "gone1@example.org"])
      expect(await store.scanForSubject(gone)).toEqual([]);
    expect(await store.scanForSubject("s@example.org")).not.toEqual([]);
  });

  it("reuses a file it already wrote when a 409 left its vectors unchanged", async () => {
    const { store, fake, blobs, meta } = await seed({ fileRows: 3 });
    const deleted = await store.deleteWhere({
      erasureId: "u1" as ErasureId,
      projectId: project,
      selector: { kind: "eventIds", eventIds: ["e0"] as EventId[] },
      before: cutoff,
    });
    let injected = false;
    fake.state.beforeCommit = async () => {
      if (injected) return;
      injected = true;
      await store.append({
        batchId: "other",
        dayRange: days("2024-03-01", "2024-03-01"),
        rows: [subject("o1", 40, "o@example.org")],
      });
    };
    const writes: string[] = [];
    const put = blobs.put.bind(blobs);
    blobs.put = async (key, body, metadata) => {
      if (key.endsWith(".parquet")) writes.push(key);
      return put(key, body, metadata);
    };
    fake.state.commits = 0;
    await store.hardErase({
      erasureId: "u1" as ErasureId,
      files: deleted.files,
    });
    // one rewrite, one append file; the retry after the 409 reused the rewrite
    expect(writes).toHaveLength(2);
    expect(fake.state.commits).toBe(3);
    expect(await liveIds(store)).toEqual(["e1", "e2", "e3", "e4", "e5", "o1"]);
    expect(liveFiles(await headManifests(blobs, meta()), 1)).toEqual([]);
  });

  it("settles an unknown commit outcome by finding its own snapshot", async () => {
    const { store, fake, meta } = await seed();
    const deleted = await store.deleteWhere(erase("k1"));
    fake.state.failAfterApply = fake.state.commits + 1;
    const result = await store.hardErase({
      erasureId: "k1" as ErasureId,
      files: deleted.files,
    });
    expect(result.snapshotId).toBe(mainSnapshotId(meta()));
    expect(
      meta().snapshots?.filter((x) => x.summary?.["errtraq.hard-erase-id"]),
    ).toHaveLength(1);
  });

  it("rejects on a v2 table instead of pretending", async () => {
    const { store } = await setup({ formatVersion: 2 });
    await store.append({
      batchId: "v2",
      dayRange: days("2024-03-01", "2024-03-01"),
      rows: [subject("a", 1, "s@example.org")],
    });
    await expect(
      store.hardErase({
        erasureId: "v2" as ErasureId,
        files: ["s3://wh/ns/events/data/x.parquet"],
      }),
    ).rejects.toBeInstanceOf(UnsupportedQueryError);
  });

  describe("expireSnapshots", () => {
    it("deletes what only expired snapshots reached, at once, and nothing a retained one reaches", async () => {
      const c = clock();
      const { store, blobs, meta, keys } = await seed({ now: c.now });
      c.state.ms += HOUR;
      const deleted = await store.deleteWhere(erase("e1"));
      c.state.ms += HOUR;
      await store.hardErase({
        erasureId: "e1" as ErasureId,
        files: deleted.files,
      });
      const manifests = await headManifests(blobs, meta());
      const live = new Set([
        ...liveFiles(manifests, 0).map(keyOf),
        ...manifests.map((m) => keyOf(m.manifest.manifestPath)),
        keyOf(meta().snapshots?.at(-1)?.["manifest-list"] as string),
      ]);
      // a catalog-owned metadata file and a foreign (non-nonce) file next to ours
      const catalogFile = "ns/events/metadata/00004-abc.metadata.json";
      const foreign =
        "ns/events/data/received_at_day=2024-03-01/duckdb-1.parquet";
      await blobs.put(catalogFile, new TextEncoder().encode("{}"));
      await blobs.put(foreign, new Uint8Array([1]));
      expect(await store.scanForSubject("s@example.org")).not.toEqual([]);
      c.state.ms += HOUR;
      await store.expireSnapshots(
        new Date(c.state.ms - 1).toISOString() as Timestamp,
      );
      // only the head snapshot is left
      expect(meta().snapshots).toHaveLength(1);
      const left = await keys("ns/events/");
      for (const key of live) expect(left).toContain(key);
      expect(left).toContain(catalogFile);
      expect(left).toContain(foreign);
      // the masked rows' bytes are gone from every object, decoded and raw
      expect(await store.scanForSubject("s@example.org")).toEqual([
        // the foreign file the test planted is the only thing the helper cannot decode
        `unscanned: ${foreign}`,
      ]);
      expect(await store.scanForSubject("other@example.org")).not.toEqual([]);
      expect(await liveIds(store)).toEqual(["e1", "e3", "e5"]);
      // nothing but the head's own files, the two foreign ones and the erasure record are left
      const unexpected = left.filter(
        (k) =>
          !live.has(k) &&
          k !== catalogFile &&
          k !== foreign &&
          !k.includes("/errtraq/erasures/"),
      );
      expect(unexpected).toEqual([]);
      // a second run is a no-op
      await store.expireSnapshots(
        new Date(c.state.ms).toISOString() as Timestamp,
      );
      expect(await keys("ns/events/")).toEqual(left);
    });

    it("keeps everything a ref still points at", async () => {
      const c = clock();
      const { store, blobs, meta, keys } = await seed({ now: c.now });
      const first = meta().snapshots?.[0] as Record<string, unknown>;
      meta().refs = {
        ...meta().refs,
        keep: { "snapshot-id": String(first["snapshot-id"]), type: "tag" },
      };
      c.state.ms += HOUR;
      const deleted = await store.deleteWhere(erase("t1"));
      c.state.ms += HOUR;
      await store.hardErase({
        erasureId: "t1" as ErasureId,
        files: deleted.files,
      });
      c.state.ms += HOUR;
      await store.expireSnapshots(
        new Date(c.state.ms).toISOString() as Timestamp,
      );
      // the delete snapshot between the tag and the head is gone, the tag and head stay
      expect(meta().snapshots).toHaveLength(2);
      // the tagged snapshot's data files (the originals) are still readable
      const list = await readManifestList(
        await bytesOf(blobs, keyOf(first["manifest-list"] as string)),
      );
      const entries = (
        await readManifest(
          await bytesOf(
            blobs,
            keyOf((list.manifests[0] as { manifestPath: string }).manifestPath),
          ),
        )
      ).entries;
      for (const entry of entries)
        expect(await keys(keyOf(entry.dataFile.filePath))).toHaveLength(1);
    });

    it("removes nothing before the cutoff, and never the current snapshot", async () => {
      const c = clock();
      const { store, meta, keys } = await seed({ now: c.now });
      const deleted = await store.deleteWhere(erase("f1"));
      void deleted;
      const all = await keys("ns/events/");
      await store.expireSnapshots(
        new Date(c.state.ms - 10 * HOUR).toISOString() as Timestamp,
      );
      expect(meta().snapshots).toHaveLength(2);
      expect(await keys("ns/events/")).toEqual(all);
      c.state.ms += 100 * HOUR;
      await store.expireSnapshots(
        new Date(c.state.ms).toISOString() as Timestamp,
      );
      expect(meta().snapshots).toHaveLength(1);
      expect(await liveIds(store)).toEqual(["e1", "e3", "e5"]);
    });

    it("deletes a superseded deletion vector's Puffin file once its snapshots expire", async () => {
      const c = clock();
      const { store, blobs, meta, keys } = await seed(
        { now: c.now },
        4,
        () => "s@example.org",
      );
      await store.deleteWhere({
        erasureId: "p1" as ErasureId,
        projectId: project,
        selector: { kind: "eventIds", eventIds: ["e0"] as EventId[] },
        before: cutoff,
      });
      const puffins = async () =>
        (await keys("ns/events/data/")).filter((k) => k.endsWith(".puffin"));
      const [firstVector] = await puffins();
      c.state.ms += HOUR;
      await store.deleteWhere({
        erasureId: "p2" as ErasureId,
        projectId: project,
        selector: { kind: "eventIds", eventIds: ["e1"] as EventId[] },
        before: cutoff,
      });
      expect(await puffins()).toHaveLength(2);
      c.state.ms += HOUR;
      await store.expireSnapshots(
        new Date(c.state.ms).toISOString() as Timestamp,
      );
      const left = await puffins();
      expect(left).toHaveLength(1);
      expect(left).not.toContain(firstVector);
      // the surviving vector is the live one: reads still mask both rows
      expect(await liveIds(store)).toEqual(["e2", "e3"]);
      void blobs;
      void meta;
    });

    it("deletes other unreferenced objects of its own only after the grace", async () => {
      const c = clock();
      const { store, blobs, keys } = await seed({ now: c.now });
      const dir = "ns/events/data/received_at_day=2024-03-01/";
      const old = `${dir}${objectNonce(c.state.ms - 2 * HOUR)}.parquet`;
      const young = `${dir}${objectNonce(c.state.ms - HOUR / 2)}.parquet`;
      const foreign = `${dir}someone-else.parquet`;
      for (const k of [old, young, foreign])
        await blobs.put(k, new Uint8Array([1, 2, 3]));
      await store.expireSnapshots(
        new Date(c.state.ms).toISOString() as Timestamp,
      );
      const left = await keys(dir);
      expect(left).not.toContain(old);
      expect(left).toContain(young);
      expect(left).toContain(foreign);
    });
  });

  it("answers hasBatch from the rewritten files' archive_batch bounds once expiry took the summaries", async () => {
    const c = clock();
    const { store, meta } = await seed({ now: c.now });
    const deleted = await store.deleteWhere(erase("hb"));
    await store.hardErase({
      erasureId: "hb" as ErasureId,
      files: deleted.files,
    });
    c.state.ms += HOUR;
    await store.expireSnapshots(
      new Date(c.state.ms).toISOString() as Timestamp,
    );
    expect(meta().snapshots).toHaveLength(1);
    // no snapshot carries the batch id any more: the files' bounds and rows answer
    expect(
      meta().snapshots?.some((x) => x.summary?.["errtraq.batch-id"] === "seed"),
    ).toBe(false);
    const window = days("2024-03-01", "2024-03-01");
    expect(await store.hasBatch("seed", window)).toBe(true);
    expect(await store.hasBatch("other", window)).toBe(false);
    expect((await store.batchEventIds(project, "seed", window)).sort()).toEqual(
      ["e1", "e3", "e5"],
    );
  });

  describe("scanForSubject", () => {
    it("finds a value in decoded Parquet rows and in the manifests' bounds, not only raw bytes", async () => {
      const { store, blobs } = await seed();
      const hits = await store.scanForSubject("s@example.org");
      expect(hits.some((h) => h.includes(".parquet: parquet rows"))).toBe(true);
      // a value that exists nowhere
      expect(await store.scanForSubject("nobody@example.org")).toEqual([]);
      // an object it cannot decode is reported, not skipped
      await blobs.put("ns/events/data/odd.bin", new Uint8Array([9]));
      expect(await store.scanForSubject("nobody@example.org")).toEqual([
        "unscanned: ns/events/data/odd.bin",
      ]);
    });
  });
});

describe("native archive store (in memory)", () => {
  // The whole contract, erasure included, against the fake catalog and a memory blob store; the
  // physical-removal case decodes everything under the table location (`scanForSubject`).
  archiveStoreContract(async () => (await setup()).store, {
    rowDelete: "deletion-vector",
    scan: async (store, needle) =>
      (store as NativeArchiveStore).scanForSubject(needle),
  });
});
