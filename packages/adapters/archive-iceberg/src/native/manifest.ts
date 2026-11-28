/**
 * Iceberg manifest and manifest list files (Avro), v2 and v3 write, any
 * version read. Field ids and shapes follow the Iceberg table spec,
 * "Manifests", "Manifest Lists" and Appendix A "Avro"
 * (https://iceberg.apache.org/spec/). Workers-safe.
 *
 * The caller supplies the table's schema and partition spec JSON (the
 * committer reads them from loaded table metadata and never hardcodes ids);
 * this module only lays out the fixed Iceberg record schemas around the
 * caller's partition fields.
 */
import {
  type AvroRecord,
  type AvroSchema,
  type AvroValue,
  ParsedAvroSchema,
  readAvroContainer,
  writeAvroContainer,
} from "./avro.js";

export type FormatVersion = 2 | 3;

/** One partition field of the spec the manifest was written with. */
export interface PartitionFieldType {
  /** Partition field id from the spec (1000 and up), used as the Avro `field-id`. */
  fieldId: number;
  /** Partition field name (e.g. `received_at_day`). */
  name: string;
  /** Avro type of the (nullable) value: `int` for `day`, `long`, `string`, ... */
  avroType: AvroSchema;
}

export const MANIFEST_STATUS = { existing: 0, added: 1, deleted: 2 } as const;
export const FILE_CONTENT = {
  data: 0,
  positionDeletes: 1,
  equalityDeletes: 2,
} as const;

/** Metrics maps keyed by Iceberg column id. */
export type LongMap = Map<number, bigint>;
export type BytesMap = Map<number, Uint8Array>;

export interface DataFile {
  /** 0 data, 1 position deletes (incl. deletion vectors), 2 equality deletes. */
  content: number;
  filePath: string;
  /** `parquet`, `puffin`, ... */
  fileFormat: string;
  /** Partition tuple by partition field name; absent names are written null. */
  partition: Record<string, AvroValue | undefined>;
  recordCount: bigint;
  fileSizeInBytes: bigint;
  columnSizes?: LongMap | null;
  valueCounts?: LongMap | null;
  nullValueCounts?: LongMap | null;
  nanValueCounts?: LongMap | null;
  lowerBounds?: BytesMap | null;
  upperBounds?: BytesMap | null;
  keyMetadata?: Uint8Array | null;
  splitOffsets?: bigint[] | null;
  equalityIds?: number[] | null;
  sortOrderId?: number | null;
  /** v3 only. Null for new files: assigned on commit by inheritance. */
  firstRowId?: bigint | null;
  /** Required for deletion vectors. */
  referencedDataFile?: string | null;
  /** v3 only; deletion vector blob offset in the Puffin file. */
  contentOffset?: bigint | null;
  /** v3 only; deletion vector blob length in the Puffin file. */
  contentSizeInBytes?: bigint | null;
}

export interface ManifestEntry {
  status: number;
  /** Null means inherit from the manifest list entry. */
  snapshotId: bigint | null;
  sequenceNumber: bigint | null;
  fileSequenceNumber: bigint | null;
  dataFile: DataFile;
}

export interface ManifestFileMeta {
  manifestPath: string;
  manifestLength: bigint;
  partitionSpecId: number;
  /** 0 data, 1 deletes. */
  content: number;
  sequenceNumber: bigint;
  minSequenceNumber: bigint;
  addedSnapshotId: bigint;
  addedFilesCount: number;
  existingFilesCount: number;
  deletedFilesCount: number;
  addedRowsCount: bigint;
  existingRowsCount: bigint;
  deletedRowsCount: bigint;
  partitions?: PartitionFieldSummary[] | null;
  keyMetadata?: Uint8Array | null;
  /** v3 only. Null for delete manifests and unassigned data manifests. */
  firstRowId?: bigint | null;
}

export interface PartitionFieldSummary {
  containsNull: boolean;
  containsNan?: boolean | null;
  lowerBound?: Uint8Array | null;
  upperBound?: Uint8Array | null;
}

// ---------------------------------------------------------- schema building

const optional = (type: AvroSchema, fieldId: number, name: string) => ({
  name,
  type: ["null", type],
  default: null,
  "field-id": fieldId,
});
const required = (type: AvroSchema, fieldId: number, name: string) => ({
  name,
  type,
  "field-id": fieldId,
});
const mapOf = (
  keyId: number,
  valueId: number,
  valueType: "long" | "bytes",
): AvroSchema => ({
  type: "array",
  logicalType: "map",
  items: {
    type: "record",
    name: `k${keyId}_v${valueId}`,
    fields: [
      required("int", keyId, "key"),
      required(valueType, valueId, "value"),
    ],
  },
});
const listOf = (elementId: number, type: AvroSchema): AvroSchema => ({
  type: "array",
  items: type,
  "element-id": elementId,
});

/** The Avro record schema of a manifest file's entries. */
export function manifestEntrySchema(
  version: FormatVersion,
  partitionFields: readonly PartitionFieldType[],
): AvroSchema {
  const dataFileFields: unknown[] = [
    required("int", 134, "content"),
    required("string", 100, "file_path"),
    required("string", 101, "file_format"),
    required(
      {
        type: "record",
        name: "r102",
        fields: partitionFields.map((f) =>
          optional(f.avroType, f.fieldId, f.name),
        ),
      },
      102,
      "partition",
    ),
    required("long", 103, "record_count"),
    required("long", 104, "file_size_in_bytes"),
    optional(mapOf(117, 118, "long"), 108, "column_sizes"),
    optional(mapOf(119, 120, "long"), 109, "value_counts"),
    optional(mapOf(121, 122, "long"), 110, "null_value_counts"),
    optional(mapOf(138, 139, "long"), 137, "nan_value_counts"),
    optional(mapOf(126, 127, "bytes"), 125, "lower_bounds"),
    optional(mapOf(129, 130, "bytes"), 128, "upper_bounds"),
    optional("bytes", 131, "key_metadata"),
    optional(listOf(133, "long"), 132, "split_offsets"),
    optional(listOf(136, "int"), 135, "equality_ids"),
    optional("int", 140, "sort_order_id"),
  ];
  if (version >= 3) dataFileFields.push(optional("long", 142, "first_row_id"));
  dataFileFields.push(optional("string", 143, "referenced_data_file"));
  if (version >= 3)
    dataFileFields.push(
      optional("long", 144, "content_offset"),
      optional("long", 145, "content_size_in_bytes"),
    );
  return {
    type: "record",
    name: "manifest_entry",
    fields: [
      required("int", 0, "status"),
      optional("long", 1, "snapshot_id"),
      optional("long", 3, "sequence_number"),
      optional("long", 4, "file_sequence_number"),
      required(
        { type: "record", name: "r2", fields: dataFileFields },
        2,
        "data_file",
      ),
    ],
  };
}

/** The Avro record schema of a manifest list's entries. */
export function manifestListSchema(version: FormatVersion): AvroSchema {
  const fields: unknown[] = [
    required("string", 500, "manifest_path"),
    required("long", 501, "manifest_length"),
    required("int", 502, "partition_spec_id"),
    required("int", 517, "content"),
    required("long", 515, "sequence_number"),
    required("long", 516, "min_sequence_number"),
    required("long", 503, "added_snapshot_id"),
    required("int", 504, "added_files_count"),
    required("int", 505, "existing_files_count"),
    required("int", 506, "deleted_files_count"),
    required("long", 512, "added_rows_count"),
    required("long", 513, "existing_rows_count"),
    required("long", 514, "deleted_rows_count"),
    optional(
      listOf(508, {
        type: "record",
        name: "r508",
        fields: [
          required("boolean", 509, "contains_null"),
          optional("boolean", 518, "contains_nan"),
          optional("bytes", 510, "lower_bound"),
          optional("bytes", 511, "upper_bound"),
        ],
      }),
      507,
      "partitions",
    ),
    optional("bytes", 519, "key_metadata"),
  ];
  if (version >= 3) fields.push(optional("long", 520, "first_row_id"));
  return { type: "record", name: "manifest_file", fields };
}

// ------------------------------------------------------------ typed writers

const pairs = <V extends AvroValue>(
  map: Map<number, V> | null | undefined,
): AvroValue | null =>
  map
    ? [...map]
        .sort((a, b) => a[0] - b[0])
        .map(([key, value]) => ({ key, value }) as AvroRecord)
    : null;

function entryToAvro(version: FormatVersion, entry: ManifestEntry): AvroRecord {
  const f = entry.dataFile;
  if (version < 3) {
    if (
      f.firstRowId != null ||
      f.contentOffset != null ||
      f.contentSizeInBytes != null
    )
      throw new Error("first_row_id and content offset fields need format v3");
  }
  return {
    status: entry.status,
    snapshot_id: entry.snapshotId,
    sequence_number: entry.sequenceNumber,
    file_sequence_number: entry.fileSequenceNumber,
    data_file: {
      content: f.content,
      file_path: f.filePath,
      file_format: f.fileFormat,
      partition: f.partition as AvroRecord,
      record_count: f.recordCount,
      file_size_in_bytes: f.fileSizeInBytes,
      column_sizes: pairs(f.columnSizes),
      value_counts: pairs(f.valueCounts),
      null_value_counts: pairs(f.nullValueCounts),
      nan_value_counts: pairs(f.nanValueCounts),
      lower_bounds: pairs(f.lowerBounds),
      upper_bounds: pairs(f.upperBounds),
      key_metadata: f.keyMetadata ?? null,
      split_offsets: f.splitOffsets ?? null,
      equality_ids: f.equalityIds ?? null,
      sort_order_id: f.sortOrderId ?? null,
      first_row_id: f.firstRowId ?? null,
      referenced_data_file: f.referencedDataFile ?? null,
      content_offset: f.contentOffset ?? null,
      content_size_in_bytes: f.contentSizeInBytes ?? null,
    },
  };
}

export interface WriteManifestOptions {
  formatVersion: FormatVersion;
  /** `data` or `deletes` manifest (`content` key-value metadata). */
  content: "data" | "deletes";
  partitionFields: readonly PartitionFieldType[];
  /** JSON of the table schema (Iceberg schema object) the manifest was written with. */
  schemaJson: string;
  schemaId: number;
  /** JSON array of the partition fields of the spec (spec Appendix C). */
  partitionSpecJson: string;
  partitionSpecId: number;
  entries: readonly ManifestEntry[];
  syncMarker?: Uint8Array;
}

/** Write a manifest file (spec "Manifest File Format" key-value metadata included). */
export function writeManifest(options: WriteManifestOptions): Uint8Array {
  const schema = new ParsedAvroSchema(
    manifestEntrySchema(options.formatVersion, options.partitionFields),
  );
  return writeAvroContainer(
    schema,
    options.entries.map((e) => entryToAvro(options.formatVersion, e)),
    {
      syncMarker: options.syncMarker,
      metadata: {
        schema: options.schemaJson,
        "schema-id": String(options.schemaId),
        "partition-spec": options.partitionSpecJson,
        "partition-spec-id": String(options.partitionSpecId),
        "format-version": String(options.formatVersion),
        content: options.content,
      },
    },
  );
}

export interface WriteManifestListOptions {
  formatVersion: FormatVersion;
  snapshotId: bigint;
  parentSnapshotId?: bigint | null;
  sequenceNumber: bigint;
  /** v3: the snapshot's `first-row-id`. */
  firstRowId?: bigint | null;
  manifests: readonly ManifestFileMeta[];
  syncMarker?: Uint8Array;
}

/** Write a manifest list (spec "Manifest Lists" key-value metadata as the Java writer does). */
export function writeManifestList(
  options: WriteManifestListOptions,
): Uint8Array {
  const version = options.formatVersion;
  const schema = new ParsedAvroSchema(manifestListSchema(version));
  const metadata: Record<string, string> = {
    "snapshot-id": String(options.snapshotId),
    "sequence-number": String(options.sequenceNumber),
    "format-version": String(version),
  };
  if (options.parentSnapshotId != null)
    metadata["parent-snapshot-id"] = String(options.parentSnapshotId);
  if (version >= 3 && options.firstRowId != null)
    metadata["first-row-id"] = String(options.firstRowId);
  const records = options.manifests.map((m): AvroRecord => {
    if (version < 3 && m.firstRowId != null)
      throw new Error("first_row_id needs format v3");
    return {
      manifest_path: m.manifestPath,
      manifest_length: m.manifestLength,
      partition_spec_id: m.partitionSpecId,
      content: m.content,
      sequence_number: m.sequenceNumber,
      min_sequence_number: m.minSequenceNumber,
      added_snapshot_id: m.addedSnapshotId,
      added_files_count: m.addedFilesCount,
      existing_files_count: m.existingFilesCount,
      deleted_files_count: m.deletedFilesCount,
      added_rows_count: m.addedRowsCount,
      existing_rows_count: m.existingRowsCount,
      deleted_rows_count: m.deletedRowsCount,
      partitions:
        m.partitions?.map(
          (p): AvroRecord => ({
            contains_null: p.containsNull,
            contains_nan: p.containsNan ?? null,
            lower_bound: p.lowerBound ?? null,
            upper_bound: p.upperBound ?? null,
          }),
        ) ?? null,
      key_metadata: m.keyMetadata ?? null,
      first_row_id: m.firstRowId ?? null,
    };
  });
  return writeAvroContainer(schema, records, {
    metadata,
    syncMarker: options.syncMarker,
  });
}

// ------------------------------------------------------------ typed readers

const rec = (v: AvroValue | undefined): AvroRecord =>
  v &&
  typeof v === "object" &&
  !Array.isArray(v) &&
  !(v instanceof Map) &&
  !(v instanceof Uint8Array)
    ? (v as AvroRecord)
    : {};
const big = (v: AvroValue | undefined): bigint | null =>
  v === undefined || v === null ? null : BigInt(v as bigint | number);
const num = (v: AvroValue | undefined): number | null =>
  v === undefined || v === null ? null : Number(v);
const str = (v: AvroValue | undefined): string | null =>
  typeof v === "string" ? v : null;
const bin = (v: AvroValue | undefined): Uint8Array | null =>
  v instanceof Uint8Array ? v : null;

function fromPairs<V>(
  v: AvroValue | undefined,
  convert: (x: AvroValue | undefined) => V,
): Map<number, V> | null {
  if (!Array.isArray(v)) return null;
  const map = new Map<number, V>();
  for (const item of v) {
    const r = rec(item);
    map.set(Number(r.key), convert(r.value));
  }
  return map;
}

export function entryFromAvro(value: AvroValue): ManifestEntry {
  const e = rec(value);
  const f = rec(e.data_file);
  return {
    status: Number(e.status),
    snapshotId: big(e.snapshot_id),
    sequenceNumber: big(e.sequence_number),
    fileSequenceNumber: big(e.file_sequence_number),
    dataFile: {
      content: num(f.content) ?? 0,
      filePath: str(f.file_path) ?? "",
      fileFormat: str(f.file_format) ?? "",
      partition: rec(f.partition),
      recordCount: big(f.record_count) ?? 0n,
      fileSizeInBytes: big(f.file_size_in_bytes) ?? 0n,
      columnSizes: fromPairs(f.column_sizes, (x) => big(x) as bigint),
      valueCounts: fromPairs(f.value_counts, (x) => big(x) as bigint),
      nullValueCounts: fromPairs(f.null_value_counts, (x) => big(x) as bigint),
      nanValueCounts: fromPairs(f.nan_value_counts, (x) => big(x) as bigint),
      lowerBounds: fromPairs(f.lower_bounds, (x) => bin(x) as Uint8Array),
      upperBounds: fromPairs(f.upper_bounds, (x) => bin(x) as Uint8Array),
      keyMetadata: bin(f.key_metadata),
      splitOffsets: Array.isArray(f.split_offsets)
        ? f.split_offsets.map((x) => BigInt(x as bigint))
        : null,
      equalityIds: Array.isArray(f.equality_ids)
        ? f.equality_ids.map((x) => Number(x))
        : null,
      sortOrderId: num(f.sort_order_id),
      firstRowId: big(f.first_row_id),
      referencedDataFile: str(f.referenced_data_file),
      contentOffset: big(f.content_offset),
      contentSizeInBytes: big(f.content_size_in_bytes),
    },
  };
}

export function manifestFileFromAvro(value: AvroValue): ManifestFileMeta {
  const m = rec(value);
  return {
    manifestPath: str(m.manifest_path) ?? "",
    manifestLength: big(m.manifest_length) ?? 0n,
    partitionSpecId: num(m.partition_spec_id) ?? 0,
    // v1 lists have no content, sequence numbers (spec: read as 0).
    content: num(m.content) ?? 0,
    sequenceNumber: big(m.sequence_number) ?? 0n,
    minSequenceNumber: big(m.min_sequence_number) ?? 0n,
    addedSnapshotId: big(m.added_snapshot_id) ?? 0n,
    addedFilesCount: num(m.added_files_count) ?? 0,
    existingFilesCount: num(m.existing_files_count) ?? 0,
    deletedFilesCount: num(m.deleted_files_count) ?? 0,
    addedRowsCount: big(m.added_rows_count) ?? 0n,
    existingRowsCount: big(m.existing_rows_count) ?? 0n,
    deletedRowsCount: big(m.deleted_rows_count) ?? 0n,
    partitions: Array.isArray(m.partitions)
      ? m.partitions.map((p) => {
          const s = rec(p);
          return {
            containsNull: s.contains_null === true,
            containsNan:
              typeof s.contains_nan === "boolean" ? s.contains_nan : null,
            lowerBound: bin(s.lower_bound),
            upperBound: bin(s.upper_bound),
          };
        })
      : null,
    keyMetadata: bin(m.key_metadata),
    firstRowId: big(m.first_row_id),
  };
}

export interface ReadManifest {
  /** Header key-value metadata (`schema`, `partition-spec`, `content`, ...). */
  metadata: Map<string, string>;
  entries: ManifestEntry[];
}

/** Read a manifest written by any engine (codecs `null` and `deflate`). */
export async function readManifest(data: Uint8Array): Promise<ReadManifest> {
  const container = await readAvroContainer(data);
  return {
    metadata: container.metadata,
    entries: container.records.map(entryFromAvro),
  };
}

export interface ReadManifestList {
  metadata: Map<string, string>;
  manifests: ManifestFileMeta[];
}

/** Read a manifest list written by any engine (codecs `null` and `deflate`). */
export async function readManifestList(
  data: Uint8Array,
): Promise<ReadManifestList> {
  const container = await readAvroContainer(data);
  return {
    metadata: container.metadata,
    manifests: container.records.map(manifestFileFromAvro),
  };
}
