import type {
  Day,
  EventId,
  IssueId,
  ProjectId,
  StoredEvent,
  Timestamp,
} from "@moriyoshi/errtraq-core";
import { archiveRow } from "@moriyoshi/errtraq-core";
import { MemoryBlobStore } from "@moriyoshi/errtraq-testing";
import { parquetMetadata, parquetReadObjects } from "hyparquet/src/index.js";
import { describe, expect, it } from "vitest";
import { IcebergRestCatalog } from "../catalog/client.js";
import { parseJsonPreservingLongs } from "../catalog/json.js";
import type { TableMetadata } from "../catalog/types.js";
import { tableLayout } from "./append.js";
import { s3LocationMapper } from "./blob-io.js";
import { readManifest, readManifestList } from "./manifest.js";
import { nonceTimestamp, objectNonce } from "./names.js";
import {
  compareUtf8,
  truncateLower,
  truncateUpper,
  writeArchiveParquet,
} from "./parquet.js";
import {
  BatchTooLargeError,
  NativeArchiveNotImplementedError,
  NativeArchiveStore,
} from "./store.js";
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

async function setup(options: { now?: () => number } = {}) {
  const fake = fakeCatalog();
  const blobs = new MemoryBlobStore();
  const store = new NativeArchiveStore({
    catalog: fake.catalog,
    namespace: ["ns"],
    blobs,
    locations: s3LocationMapper({ bucket: "wh" }),
    ...(options.now ? { now: options.now } : {}),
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

  it("leaves the read and erasure operations to later slices, saying so", async () => {
    const { store } = await setup();
    expect(store.capabilities.rowDelete).toBe("deletion-vector");
    await expect(store.query({ projectId: project })).rejects.toMatchObject({
      slice: "M6k4",
      message: expect.stringContaining("TODO(M6k4)"),
    });
    await expect(
      store.getEvent(project, "x" as EventId),
    ).rejects.toBeInstanceOf(NativeArchiveNotImplementedError);
    await expect(store.deleteProject()).rejects.toMatchObject({ slice: "M6l" });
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
