import { describe, expect, it } from "vitest";
import { IcebergRestCatalog } from "../catalog/client.js";
import { parseJsonPreservingLongs } from "../catalog/json.js";
import type { TableMetadata } from "../catalog/types.js";
import {
  type AppendFile,
  assignFirstRowIds,
  BATCH_ID_PROPERTY,
  dayOfMicros,
  encodeBound,
  type MetadataIO,
  mainSnapshotId,
  tableLayout,
} from "./append.js";
import {
  appendBatch,
  CommitExhaustedError,
  findBatchSnapshot,
} from "./commit.js";
import { ensureArchiveTable } from "./create.js";
import { readManifest, readManifestList } from "./manifest.js";
import { ARCHIVE_COLUMNS, archiveTableRequest } from "./table.js";

// ------------------------------------------------------------ fake REST server

type Json = Record<string, unknown>;
interface Fake {
  catalog: IcebergRestCatalog;
  io: MetadataIO & { files: Map<string, Uint8Array> };
  tables: Map<string, TableMetadata>;
  commits: Json[];
  /** Runs before a commit POST is processed (to interleave other writers). */
  beforeCommit?: (n: number) => Promise<void>;
  /** After applying (or not) the commit, answer with this status instead. */
  respond?: (n: number) => { status: number; apply: boolean } | undefined;
}

const reply = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

function fakeCatalog(): Fake {
  const tables = new Map<string, TableMetadata>();
  const namespaces = new Set<string>();
  const commits: Json[] = [];
  let commitCount = 0;
  const fake = { tables, commits } as Fake;
  const handler = async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    const path = url.pathname;
    if (path === "/v1/config")
      return reply(200, { defaults: {}, overrides: {} });
    if (path === "/v1/namespaces" && method === "POST") {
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
    let match = /^\/v1\/namespaces\/([^/]+)\/tables$/.exec(path);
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
    match = /^\/v1\/namespaces\/([^/]+)\/tables\/([^/]+)$/.exec(path);
    if (!match)
      return reply(404, {
        error: { message: "no route", type: "NotFound", code: 404 },
      });
    const key = `${match[1]}.${match[2]}`;
    const metadata = tables.get(key);
    if (!metadata)
      return reply(404, {
        error: { message: "no table", type: "NoSuchTableException", code: 404 },
      });
    if (method === "GET") return reply(200, { metadata });
    const n = ++commitCount;
    await fake.beforeCommit?.(n);
    const body = parseJsonPreservingLongs(String(init?.body)) as Json;
    commits.push(body);
    const forced = fake.respond?.(n);
    const conflict = () =>
      reply(409, {
        error: {
          message: "requirement failed",
          type: "CommitFailedException",
          code: 409,
        },
      });
    for (const r of body.requirements as Json[]) {
      if (r.type === "assert-table-uuid" && r.uuid !== metadata["table-uuid"])
        return conflict();
      if (r.type === "assert-ref-snapshot-id") {
        const current = (metadata.refs?.[r.ref as string]?.["snapshot-id"] ??
          null) as unknown;
        const want = r["snapshot-id"] as unknown;
        if (
          (current === null ? null : String(current)) !==
          (want === null ? null : String(want))
        )
          return conflict();
      }
    }
    if (forced && !forced.apply)
      return reply(forced.status, {
        error: {
          message: "boom",
          type: "ServiceUnavailable",
          code: forced.status,
        },
      });
    for (const u of body.updates as Json[]) {
      if (u.action === "add-snapshot") {
        const s = u.snapshot as Json;
        if (
          Number(s["sequence-number"]) <=
          (metadata["last-sequence-number"] ?? 0)
        )
          return reply(400, {
            error: {
              message: "sequence number",
              type: "ValidationException",
              code: 400,
            },
          });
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
    if (forced)
      return reply(forced.status, {
        error: {
          message: "applied but lost",
          type: "ServiceUnavailable",
          code: forced.status,
        },
      });
    return reply(200, { "metadata-location": "s3://wh/m.json", metadata });
  };
  fake.catalog = new IcebergRestCatalog({
    uri: "http://fake.test",
    fetch: handler as typeof fetch,
  });
  const files = new Map<string, Uint8Array>();
  fake.io = {
    files,
    read: async (l) => {
      const f = files.get(l);
      if (!f) throw new Error(`missing ${l}`);
      return f;
    },
    write: async (l, b) => {
      if (files.has(l)) throw new Error(`overwrite ${l}`);
      files.set(l, b);
    },
  };
  return fake;
}

const NS = ["ns"];
const noSleep = { sleep: async () => {}, random: () => 0 };
const DAY = 20_000;
const dataFile = (name: string, rows: bigint): AppendFile => ({
  path: `s3://wh/ns/events/data/${name}.parquet`,
  sizeBytes: rows * 10n,
  recordCount: rows,
  partition: { received_at_day: DAY },
  sortedByDefaultOrder: true,
  columns: {
    project_id: { valueCount: rows, nullCount: 0n, lower: "1", upper: "1" },
    received_at: {
      valueCount: rows,
      nullCount: 0n,
      lower: 1_000n,
      upper: 2_000n,
    },
    user_email: { valueCount: rows, nullCount: 0n, lower: "a@x", upper: "z@x" },
    event: { valueCount: rows, lower: "{", upper: "}" },
    tags: { valueCount: rows },
  },
});

async function setup(version: 2 | 3 = 3) {
  const fake = fakeCatalog();
  await ensureArchiveTable(fake.catalog, NS, { formatVersion: version });
  return fake;
}
const meta = (fake: Fake) => fake.tables.get("ns.events") as TableMetadata;
const append = (fake: Fake, batchId: string, rows: bigint, name = batchId) =>
  appendBatch({
    catalog: fake.catalog,
    namespace: NS,
    table: "events",
    io: fake.io,
    batchId,
    files: [dataFile(name, rows)],
    retry: noSleep,
  });

// ------------------------------------------------------------------- tests

describe("numbering vectors", () => {
  it("assigns first_row_id as a running sum (spec Row Lineage example: 1000 + 375 = 1375)", () => {
    const { firstRowIds, addedRows } = assignFirstRowIds(1000n, [
      { isAddedDataManifest: true, addedRows: 100n, existingRows: 0n },
      { isAddedDataManifest: false, addedRows: 0n, existingRows: 50n },
      { isAddedDataManifest: true, addedRows: 250n, existingRows: 25n },
    ]);
    expect(firstRowIds).toEqual([1000n, null, 1100n]);
    expect(addedRows).toBe(375n);
    expect(1000n + addedRows).toBe(1375n);
  });

  it("serialises bounds and day values per the spec", () => {
    expect([...encodeBound("string", "ab")]).toEqual([97, 98]);
    expect([...encodeBound("int", 20_000)]).toEqual([0x20, 0x4e, 0, 0]);
    expect([...encodeBound("timestamptz", 1n)]).toEqual([
      1, 0, 0, 0, 0, 0, 0, 0,
    ]);
    expect(dayOfMicros(0n)).toBe(0);
    expect(dayOfMicros(86_399_999_999n)).toBe(0);
    expect(dayOfMicros(86_400_000_000n)).toBe(1);
    expect(dayOfMicros(-1n)).toBe(-1);
  });
});

describe("table creation", () => {
  it("creates the table with explicit unique field ids, day partition, sort order and no-metrics properties", async () => {
    const request = archiveTableRequest({ formatVersion: 3 });
    const ids = ARCHIVE_COLUMNS.map((c) => c.id);
    expect(new Set(ids).size).toBe(ids.length);
    const fake = await setup();
    const layout = tableLayout(meta(fake));
    expect(layout.columns.get("received_at")?.id).toBe(5);
    expect(layout.specFields).toEqual([
      { name: "received_at_day", fieldId: 1000, sourceId: 5, transform: "day" },
    ]);
    expect(layout.partitionFields[0]?.avroType).toBe("int");
    expect(layout.sortOrderId).toBe(1);
    expect([...layout.unindexedIds].sort()).toEqual([10, 11, 12, 13, 14]);
    expect(
      request.properties?.["write.metadata.metrics.column.user_email"],
    ).toBe("none");
    expect(request.properties?.["write.delete.mode"]).toBe("merge-on-read");
    // R2 Data Catalog refuses the metrics properties; the R2 archive leaves them out.
    const r2 = archiveTableRequest({
      formatVersion: 3,
      metricsProperties: false,
    });
    expect(
      Object.keys(r2.properties ?? {}).filter((k) =>
        k.startsWith("write.metadata.metrics."),
      ),
    ).toEqual([]);
    expect(r2.properties?.["write.delete.mode"]).toBe("merge-on-read");
  });

  it("loads the table when it already exists", async () => {
    const fake = await setup();
    const again = await ensureArchiveTable(fake.catalog, NS);
    expect(again.metadata["table-uuid"]).toBe(meta(fake)["table-uuid"]);
  });
});

describe("appendBatch commit flow", () => {
  it("commits requirements, add-snapshot and set-snapshot-ref with v3 row lineage", async () => {
    const fake = await setup();
    const first = await append(fake, "b1", 10n);
    expect(first).toMatchObject({
      alreadyCommitted: false,
      rowCount: 10n,
      attempts: 1,
    });
    const body = fake.commits[0] as Json;
    expect(body.requirements).toEqual([
      {
        type: "assert-table-uuid",
        uuid: "11111111-2222-3333-4444-555555555555",
      },
      { type: "assert-ref-snapshot-id", ref: "main", "snapshot-id": null },
    ]);
    const [add, ref] = body.updates as Json[];
    const snapshot = (add as Json).snapshot as Json;
    expect(snapshot).toMatchObject({
      "sequence-number": 1,
      "first-row-id": 0,
      "added-rows": 10,
      "schema-id": 0,
    });
    expect(snapshot["parent-snapshot-id"]).toBeNull;
    expect(snapshot.summary).toMatchObject({
      operation: "append",
      [BATCH_ID_PROPERTY]: "b1",
      "errtraq.row-count": "10",
      "added-records": "10",
    });
    expect(ref).toMatchObject({
      action: "set-snapshot-ref",
      "ref-name": "main",
      type: "branch",
    });
    expect(meta(fake)["next-row-id"]).toBe(10);

    const second = await append(fake, "b2", 5n);
    expect(second.alreadyCommitted).toBe(false);
    const m = meta(fake);
    expect(m["last-sequence-number"]).toBe(2);
    expect(m["next-row-id"]).toBe(15);
    const snap2 = m.snapshots?.[1] as Json;
    expect(snap2).toMatchObject({
      "sequence-number": 2,
      "first-row-id": 10,
      "added-rows": 5,
    });
    expect(snap2["parent-snapshot-id"]).toBe(
      mainSnapshotId({
        ...m,
        refs: {},
        "current-snapshot-id": m.snapshots?.[0]?.["snapshot-id"],
      }),
    );
    const list = await readManifestList(
      await fake.io.read(snap2["manifest-list"] as string),
    );
    expect(
      list.manifests.map((x) => [
        x.sequenceNumber,
        x.firstRowId,
        x.addedRowsCount,
      ]),
    ).toEqual([
      [2n, 10n, 5n],
      [1n, 0n, 10n],
    ]);
    expect(list.metadata.get("first-row-id")).toBe("10");
  });

  it("v2 tables carry no row lineage", async () => {
    const fake = await setup(2);
    await append(fake, "b1", 3n);
    const snapshot = meta(fake).snapshots?.[0] as Json;
    expect(snapshot["first-row-id"]).toBeUndefined();
    expect(snapshot["added-rows"]).toBeUndefined();
    expect(meta(fake)["next-row-id"]).toBeUndefined();
  });

  it("writes bounds by the table's own ids and none for PII columns and event", async () => {
    const fake = await setup();
    await append(fake, "b1", 4n);
    const snapshot = meta(fake).snapshots?.[0] as Json;
    const list = await readManifestList(
      await fake.io.read(snapshot["manifest-list"] as string),
    );
    const manifest = await readManifest(
      await fake.io.read(list.manifests[0]?.manifestPath as string),
    );
    const file = manifest.entries[0]?.dataFile;
    const keys = (m: Map<number, unknown> | null | undefined) =>
      [...(m?.keys() ?? [])].sort((a, b) => a - b);
    expect(keys(file?.lowerBounds)).toEqual([1, 5]);
    expect(keys(file?.upperBounds)).toEqual([1, 5]);
    // counts exist for indexed columns only (project_id, received_at, tags), never user_email (11) or event (14)
    expect(keys(file?.valueCounts)).toEqual([1, 5, 9]);
    expect(keys(file?.nullValueCounts)).toEqual([1, 5]);
    expect(file?.partition).toEqual({ received_at_day: DAY });
    expect(file?.sortOrderId).toBe(1);
    expect(manifest.entries[0]?.status).toBe(1);
    expect(list.manifests[0]?.partitions?.[0]?.lowerBound).toEqual(
      encodeBound("int", DAY),
    );
  });

  it("maps columns by name when the table was created with other field ids", async () => {
    const fake = await setup();
    const m = meta(fake);
    const shifted = JSON.parse(JSON.stringify(m)) as TableMetadata;
    for (const f of (shifted.schemas?.[0]?.fields as Json[]) ?? [])
      f.id = (f.id as number) + 100;
    for (const f of (shifted["partition-specs"]?.[0]?.fields as Json[]) ?? [])
      f["source-id"] = (f["source-id"] as number) + 100;
    const layout = tableLayout(shifted);
    expect(layout.columns.get("project_id")?.id).toBe(101);
    expect(layout.specFields[0]?.sourceId).toBe(105);
    expect([...layout.unindexedIds].sort()).toEqual([110, 111, 112, 113, 114]);
  });
});

describe("409 retry with the batch-id re-probe", () => {
  it("rebases onto another batch's commit", async () => {
    const fake = await setup();
    let interfered = false;
    fake.beforeCommit = async () => {
      if (interfered) return;
      interfered = true;
      await append(fake, "other", 7n);
    };
    const result = await append(fake, "mine", 3n);
    expect(result).toMatchObject({ alreadyCommitted: false, attempts: 2 });
    const m = meta(fake);
    expect(m.snapshots?.map((s) => s.summary?.[BATCH_ID_PROPERTY])).toEqual([
      "other",
      "mine",
    ]);
    expect(m["last-sequence-number"]).toBe(2);
    expect(m["next-row-id"]).toBe(10);
    const mine = m.snapshots?.[1] as Json;
    expect(mine).toMatchObject({
      "sequence-number": 2,
      "first-row-id": 7,
      "added-rows": 3,
    });
    const list = await readManifestList(
      await fake.io.read(mine["manifest-list"] as string),
    );
    expect(list.manifests).toHaveLength(2);
    // the data manifest was written once; only the manifest list was rewritten
    const names = [...fake.io.files.keys()];
    expect(names.filter((n) => n.endsWith("-m0.avro"))).toHaveLength(2);
    expect(names.filter((n) => n.includes("/snap-"))).toHaveLength(3);
  });

  it("detects a concurrent commit of the same batch and does not duplicate it", async () => {
    const fake = await setup();
    let interfered = false;
    fake.beforeCommit = async () => {
      if (interfered) return;
      interfered = true;
      await append(fake, "same", 3n, "theirs");
    };
    const result = await append(fake, "same", 3n, "ours");
    expect(result).toMatchObject({ alreadyCommitted: true, rowCount: 3n });
    expect(meta(fake).snapshots).toHaveLength(1);
    expect(findBatchSnapshot(meta(fake), "same")?.snapshotId).toBe(
      result.snapshotId,
    );
  });

  it("an already committed batch is returned without any commit", async () => {
    const fake = await setup();
    await append(fake, "b1", 4n);
    const before = fake.commits.length;
    expect(await append(fake, "b1", 4n)).toMatchObject({
      alreadyCommitted: true,
      rowCount: 4n,
    });
    expect(fake.commits).toHaveLength(before);
  });

  it("re-probes after a lost response (503 after the commit applied)", async () => {
    const fake = await setup();
    fake.respond = (n) => (n === 1 ? { status: 503, apply: true } : undefined);
    const result = await append(fake, "b1", 4n);
    expect(result.alreadyCommitted).toBe(true);
    expect(meta(fake).snapshots).toHaveLength(1);
  });

  it("retries after a 503 that did not apply", async () => {
    const fake = await setup();
    fake.respond = (n) => (n === 1 ? { status: 503, apply: false } : undefined);
    const result = await append(fake, "b1", 4n);
    expect(result).toMatchObject({ alreadyCommitted: false, attempts: 2 });
    expect(meta(fake).snapshots).toHaveLength(1);
  });

  it("gives up after maxAttempts conflicts", async () => {
    const fake = await setup();
    fake.respond = () => ({ status: 409, apply: false });
    await expect(
      appendBatch({
        catalog: fake.catalog,
        namespace: NS,
        table: "events",
        io: fake.io,
        batchId: "b",
        files: [dataFile("x", 1n)],
        retry: { ...noSleep, maxAttempts: 3 },
      }),
    ).rejects.toBeInstanceOf(CommitExhaustedError);
    expect(fake.commits).toHaveLength(3);
  });
});
