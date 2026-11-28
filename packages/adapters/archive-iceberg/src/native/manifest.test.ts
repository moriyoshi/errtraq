import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { readAvroContainer } from "./avro.js";
import {
  type ManifestEntry,
  type ManifestFileMeta,
  manifestEntrySchema,
  manifestListSchema,
  readManifest,
  readManifestList,
  writeManifest,
  writeManifestList,
} from "./manifest.js";

const sync = new Uint8Array(16).map((_, i) => i + 1);
const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");
const partitionFields = [
  { fieldId: 1000, name: "received_at_day", avroType: "int" },
] as const;

const dataEntry = (version: 2 | 3): ManifestEntry => ({
  status: 1,
  snapshotId: 8_000_000_000_000_000_001n,
  sequenceNumber: null,
  fileSequenceNumber: null,
  dataFile: {
    content: 0,
    filePath: "s3://wh/db/t/data/a.parquet",
    fileFormat: "parquet",
    partition: { received_at_day: 20_420 },
    recordCount: 1234n,
    fileSizeInBytes: 99_999n,
    columnSizes: new Map([
      [1, 10n],
      [2, 20n],
    ]),
    valueCounts: new Map([[1, 1234n]]),
    nullValueCounts: new Map([[1, 0n]]),
    nanValueCounts: null,
    lowerBounds: new Map([[1, new Uint8Array([1, 2])]]),
    upperBounds: new Map([[1, new Uint8Array([3, 4])]]),
    keyMetadata: null,
    splitOffsets: [4n, 5000n],
    equalityIds: null,
    sortOrderId: 0,
    firstRowId: null,
    referencedDataFile: null,
    ...(version === 3 ? { contentOffset: null, contentSizeInBytes: null } : {}),
  },
});

const options = (version: 2 | 3, entries: ManifestEntry[]) => ({
  formatVersion: version,
  content: "data" as const,
  partitionFields,
  schemaJson: '{"type":"struct","schema-id":0,"fields":[]}',
  schemaId: 0,
  partitionSpecJson:
    '[{"name":"received_at_day","transform":"day","source-id":2,"field-id":1000}]',
  partitionSpecId: 0,
  entries,
  syncMarker: sync,
});

describe("manifest files", () => {
  for (const version of [2, 3] as const) {
    it(`round trips a v${version} manifest with metrics and key-value metadata`, async () => {
      const bytes = writeManifest(options(version, [dataEntry(version)]));
      const read = await readManifest(bytes);
      expect(read.entries).toEqual([
        {
          ...dataEntry(version),
          dataFile: {
            ...dataEntry(version).dataFile,
            contentOffset: null,
            contentSizeInBytes: null,
            firstRowId: null,
          },
        },
      ]);
      expect(read.metadata.get("format-version")).toBe(String(version));
      expect(read.metadata.get("content")).toBe("data");
      expect(read.metadata.get("partition-spec-id")).toBe("0");
      expect(read.metadata.get("schema-id")).toBe("0");
      expect(read.metadata.has("partition-spec")).toBe(true);
    });
  }

  it("writes the v3 only fields (row lineage and deletion vector location)", async () => {
    const entry = dataEntry(3);
    entry.dataFile = {
      ...entry.dataFile,
      content: 1,
      fileFormat: "puffin",
      partition: {},
      referencedDataFile: "s3://wh/db/t/data/a.parquet",
      contentOffset: 4n,
      contentSizeInBytes: 40n,
      firstRowId: 77n,
    };
    const read = await readManifest(
      writeManifest({ ...options(3, [entry]), content: "deletes" }),
    );
    expect(read.entries[0]?.dataFile).toMatchObject({
      content: 1,
      referencedDataFile: "s3://wh/db/t/data/a.parquet",
      contentOffset: 4n,
      contentSizeInBytes: 40n,
      firstRowId: 77n,
    });
    expect(read.metadata.get("content")).toBe("deletes");
    expect(() => writeManifest(options(2, [entry]))).toThrow(/v3/);
  });

  it("carries Iceberg field ids in the Avro schema (spec Appendix A)", async () => {
    const container = await readAvroContainer(
      writeManifest(options(3, [dataEntry(3)])),
    );
    const schema = JSON.parse(container.metadata.get("avro.schema") as string);
    const ids = (node: unknown): number[] =>
      Array.isArray(node)
        ? node.flatMap(ids)
        : node && typeof node === "object"
          ? Object.entries(node).flatMap(([k, v]) =>
              k === "field-id" || k === "element-id" ? [v as number] : ids(v),
            )
          : [];
    const all = ids(schema);
    for (const id of [
      0, 1, 2, 3, 4, 100, 101, 102, 103, 104, 108, 117, 118, 125, 126, 127, 134,
      142, 143, 144, 145, 1000,
    ])
      expect(all).toContain(id);
    const dataFile = schema.fields[4].type;
    expect(dataFile.fields[3].type.fields[0]).toMatchObject({
      name: "received_at_day",
      "field-id": 1000,
      type: ["null", "int"],
    });
    expect(JSON.stringify(manifestEntrySchema(2, []))).not.toContain(
      '"field-id":142',
    );
  });

  it("is byte-for-byte reproducible (golden digest, fixed sync marker)", () => {
    expect(sha(writeManifest(options(2, [dataEntry(2)])))).toBe(
      "1a248412a834b267a23b5d90a75166adbd572a4f6cc1fee8c2fdcf9ff95ba719",
    );
    expect(sha(writeManifest(options(3, [dataEntry(3)])))).toBe(
      "6df9e84e0729afd8b724decac4de97ab83279d1e61c2e28b69fb535887647c19",
    );
  });
});

const listEntry = (version: 2 | 3): ManifestFileMeta => ({
  manifestPath: "s3://wh/db/t/metadata/m-1.avro",
  manifestLength: 4321n,
  partitionSpecId: 0,
  content: 0,
  sequenceNumber: 5n,
  minSequenceNumber: 3n,
  addedSnapshotId: 8_000_000_000_000_000_001n,
  addedFilesCount: 1,
  existingFilesCount: 2,
  deletedFilesCount: 0,
  addedRowsCount: 10n,
  existingRowsCount: 20n,
  deletedRowsCount: 0n,
  partitions: [
    {
      containsNull: false,
      containsNan: false,
      lowerBound: new Uint8Array([1, 0, 0, 0]),
      upperBound: new Uint8Array([9, 0, 0, 0]),
    },
  ],
  keyMetadata: null,
  firstRowId: version === 3 ? 1000n : null,
});

describe("manifest list files", () => {
  for (const version of [2, 3] as const) {
    it(`round trips a v${version} manifest list`, async () => {
      const bytes = writeManifestList({
        formatVersion: version,
        snapshotId: 8_000_000_000_000_000_001n,
        parentSnapshotId: 42n,
        sequenceNumber: 5n,
        firstRowId: version === 3 ? 1000n : null,
        manifests: [listEntry(version)],
        syncMarker: sync,
      });
      const read = await readManifestList(bytes);
      expect(read.manifests).toEqual([listEntry(version)]);
      expect(read.metadata.get("snapshot-id")).toBe("8000000000000000001");
      expect(read.metadata.get("parent-snapshot-id")).toBe("42");
      expect(read.metadata.get("sequence-number")).toBe("5");
      expect(read.metadata.get("format-version")).toBe(String(version));
      expect(read.metadata.get("first-row-id")).toBe(
        version === 3 ? "1000" : undefined,
      );
    });
  }
  it("rejects first_row_id before v3 and has the spec field ids", () => {
    expect(() =>
      writeManifestList({
        formatVersion: 2,
        snapshotId: 1n,
        sequenceNumber: 1n,
        manifests: [listEntry(3)],
      }),
    ).toThrow(/v3/);
    const names = (v: 2 | 3) =>
      (
        manifestListSchema(v) as unknown as {
          fields: Array<{ name: string; "field-id": number }>;
        }
      ).fields.map((f) => `${f["field-id"]}:${f.name}`);
    expect(names(3)).toEqual([
      "500:manifest_path",
      "501:manifest_length",
      "502:partition_spec_id",
      "517:content",
      "515:sequence_number",
      "516:min_sequence_number",
      "503:added_snapshot_id",
      "504:added_files_count",
      "505:existing_files_count",
      "506:deleted_files_count",
      "512:added_rows_count",
      "513:existing_rows_count",
      "514:deleted_rows_count",
      "507:partitions",
      "519:key_metadata",
      "520:first_row_id",
    ]);
    expect(names(2)).not.toContain("520:first_row_id");
  });
  it("is byte-for-byte reproducible (golden digest, fixed sync marker)", () => {
    const write = (version: 2 | 3) =>
      writeManifestList({
        formatVersion: version,
        snapshotId: 8_000_000_000_000_000_001n,
        parentSnapshotId: 42n,
        sequenceNumber: 5n,
        firstRowId: version === 3 ? 1000n : null,
        manifests: [listEntry(version)],
        syncMarker: sync,
      });
    expect(sha(write(2))).toBe(
      "82848c9eebb821cbd86051b88f0e4c9f970a498a4d731e41bbde5b477eb1097a",
    );
    expect(sha(write(3))).toBe(
      "77390914993033c34524903a082053eec8484ebb4ca7a2368cea4e310e0a203b",
    );
  });
});
