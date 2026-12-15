/**
 * The Iceberg metadata builder for one append commit: schema and partition spec read from the
 * loaded table metadata (by column name, never hardcoded ids), a data manifest with bounds, the
 * manifest list with v3 `first_row_id`, the snapshot with a custom summary, and the REST
 * `requirements` and `updates`. Workers-safe: no Node imports.
 *
 * References (Apache Iceberg table spec, https://iceberg.apache.org/spec/ ,
 * https://github.com/apache/iceberg/blob/main/format/spec.md):
 * - "Sequence Numbers": a snapshot's sequence number is `last-sequence-number + 1`, entries and
 *   manifests inherit it, and "to change a sequence number for a retry, only the manifest list
 *   must be rewritten".
 * - "Row Lineage": the snapshot's `first-row-id` is the table's `next-row-id`; the first added
 *   manifest gets that `first_row_id`, each following added manifest gets the running sum of
 *   `added_rows_count + existing_rows_count`; `added-rows` is the sum over the added manifests and
 *   the table's `next-row-id` becomes `first-row-id + added-rows` (assigned by the catalog).
 * - Appendix D "Single-value serialization" for bounds (UTF-8, little-endian int and long).
 * REST: `CommitTableRequest`, `AddSnapshotUpdate`, `SetSnapshotRefUpdate`, `AssertRefSnapshotId`
 * in https://github.com/apache/iceberg/blob/main/open-api/rest-catalog-open-api.yaml
 */
import type {
  CommitTableRequest,
  LongId,
  NewSnapshot,
  Properties,
  TableMetadata,
} from "../catalog/types.js";
import type { AvroSchema, AvroValue } from "./avro.js";
import type { IntentLog } from "./intents.js";
import {
  type FormatVersion,
  MANIFEST_STATUS,
  type ManifestEntry,
  type ManifestFileMeta,
  type PartitionFieldType,
  readManifestList,
  writeManifest,
  writeManifestList,
} from "./manifest.js";
import { objectNonce } from "./names.js";
import { UNINDEXED_COLUMNS } from "./table.js";

/** Object IO for metadata files, addressed by the absolute location the table metadata uses. */
export interface MetadataIO {
  read(location: string): Promise<Uint8Array>;
  write(location: string, bytes: Uint8Array): Promise<void>;
}

export const BATCH_ID_PROPERTY = "errtraq.batch-id";
export const ROW_COUNT_PROPERTY = "errtraq.row-count";

// ----------------------------------------------------------------- layout

interface Column {
  id: number;
  type: unknown;
}
export interface TableLayout {
  formatVersion: FormatVersion;
  schemaId: number;
  schemaJson: string;
  columns: Map<string, Column>;
  specId: number;
  partitionSpecJson: string;
  specFields: Array<{
    name: string;
    fieldId: number;
    sourceId: number;
    transform: string;
  }>;
  partitionFields: PartitionFieldType[];
  sortOrderId: number | null;
  /** Field ids that never get metrics (bounds, counts), by design rule and table property. */
  unindexedIds: Set<number>;
}

const obj = (v: unknown): Record<string, unknown> =>
  v && typeof v === "object" ? (v as Record<string, unknown>) : {};

function partitionAvroType(transform: string, sourceType: unknown): AvroSchema {
  if (transform === "day") return "int";
  if (transform === "identity") {
    if (sourceType === "string") return "string";
    if (sourceType === "int" || sourceType === "date") return "int";
    if (
      sourceType === "long" ||
      sourceType === "timestamp" ||
      sourceType === "timestamptz"
    )
      return "long";
  }
  throw new Error(
    `Unsupported partition transform ${transform} on ${JSON.stringify(sourceType)}`,
  );
}

/** Read schema, partition spec and sort order from loaded table metadata (default ids). */
export function tableLayout(metadata: TableMetadata): TableLayout {
  const formatVersion = metadata["format-version"];
  if (formatVersion !== 2 && formatVersion !== 3)
    throw new Error(`Unsupported Iceberg format version ${formatVersion}`);
  const schemaId = metadata["current-schema-id"] ?? 0;
  const schema = (metadata.schemas ?? []).find(
    (s) => s["schema-id"] === schemaId,
  );
  if (!schema) throw new Error(`Table has no schema ${schemaId}`);
  const columns = new Map<string, Column>();
  for (const f of (schema.fields as unknown[]) ?? []) {
    const field = obj(f);
    columns.set(String(field.name), {
      id: Number(field.id),
      type: field.type,
    });
  }
  const specId = metadata["default-spec-id"] ?? 0;
  const spec = (metadata["partition-specs"] ?? []).find(
    (s) => s["spec-id"] === specId,
  );
  if (!spec) throw new Error(`Table has no partition spec ${specId}`);
  const specFields = ((spec.fields as unknown[]) ?? []).map((f) => {
    const field = obj(f);
    return {
      name: String(field.name),
      fieldId: Number(field["field-id"]),
      sourceId: Number(field["source-id"]),
      transform: String(field.transform),
    };
  });
  const byId = new Map([...columns.values()].map((c) => [c.id, c]));
  const partitionFields = specFields.map((f) => ({
    fieldId: f.fieldId,
    name: f.name,
    avroType: partitionAvroType(f.transform, byId.get(f.sourceId)?.type),
  }));
  const sortOrderId = metadata["default-sort-order-id"] ?? null;
  const unindexedIds = new Set<number>();
  const unindexed = new Set<string>(UNINDEXED_COLUMNS);
  for (const [key, value] of Object.entries(metadata.properties ?? {})) {
    const prefix = "write.metadata.metrics.column.";
    if (key.startsWith(prefix) && value === "none")
      unindexed.add(key.slice(prefix.length));
  }
  for (const name of unindexed) {
    const column = columns.get(name);
    if (column) unindexedIds.add(column.id);
  }
  return {
    formatVersion,
    schemaId,
    schemaJson: JSON.stringify(schema),
    columns,
    specId,
    partitionSpecJson: JSON.stringify(
      specFields.map((f) => ({
        name: f.name,
        transform: f.transform,
        "source-id": f.sourceId,
        "field-id": f.fieldId,
      })),
    ),
    specFields,
    partitionFields,
    sortOrderId: sortOrderId === 0 ? null : sortOrderId,
    unindexedIds,
  };
}

// ------------------------------------------------------------- bounds

const encoder = new TextEncoder();

/** Single-value serialization (spec Appendix D) of a primitive column bound. */
export function encodeBound(
  type: unknown,
  value: string | number | bigint,
): Uint8Array {
  if (type === "string") return encoder.encode(String(value));
  const out = new Uint8Array(8);
  const view = new DataView(out.buffer);
  if (type === "int" || type === "date") {
    view.setInt32(0, Number(value), true);
    return out.subarray(0, 4);
  }
  if (type === "long" || type === "timestamp" || type === "timestamptz") {
    view.setBigInt64(0, BigInt(value), true);
    return out;
  }
  throw new Error(`No bound encoding for column type ${JSON.stringify(type)}`);
}

/** Microseconds since the epoch to the Iceberg `day` transform value (days since 1970-01-01, UTC). */
export function dayOfMicros(micros: bigint): number {
  const day = 86_400_000_000n;
  let days = micros / day;
  if (micros % day < 0n) days -= 1n;
  return Number(days);
}

// -------------------------------------------------------------- inputs

export interface ColumnStats {
  valueCount?: bigint;
  nullCount?: bigint;
  sizeBytes?: bigint;
  lower?: string | number | bigint;
  upper?: string | number | bigint;
}

/** One already written Parquet data file. */
export interface AppendFile {
  /** Absolute location, as the catalog and engines will resolve it. */
  path: string;
  sizeBytes: bigint;
  recordCount: bigint;
  /** Partition values by partition field name (e.g. `received_at_day`: days since epoch). */
  partition: Record<string, number | bigint | string>;
  /** Column stats by column name; ignored for the unindexed (PII, `event`) columns. */
  columns?: Record<string, ColumnStats>;
  splitOffsets?: bigint[];
  /** Set only when the file really is sorted by the table's default sort order. */
  sortedByDefaultOrder?: boolean;
}

export interface PreparedAppend {
  snapshotId: bigint;
  batchId: string;
  layout: TableLayout;
  manifestPath: string;
  /** Locations of the data files the manifest adds (named by the intent of each list). */
  dataPaths: string[];
  manifestLength: bigint;
  addedFiles: number;
  addedRows: bigint;
  addedBytes: bigint;
  partitions: ManifestFileMeta["partitions"];
  summary: Properties;
}

export function newSnapshotId(): bigint {
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  bytes[0] = (bytes[0] as number) & 0x7f;
  let id = 0n;
  for (const b of bytes) id = (id << 8n) | BigInt(b);
  return id === 0n ? 1n : id;
}

export function metadataDir(metadata: TableMetadata): string {
  if (!metadata.location) throw new Error("Table metadata has no location");
  return `${metadata.location.replace(/\/+$/, "")}/metadata`;
}

export function partitionSummaries(
  layout: TableLayout,
  files: ReadonlyArray<Pick<AppendFile, "partition">>,
): NonNullable<ManifestFileMeta["partitions"]> {
  return layout.specFields.map((field, index) => {
    const avro = layout.partitionFields[index]?.avroType;
    const type = avro === "string" ? "string" : avro === "int" ? "int" : "long";
    const values = files.map((f) => f.partition[field.name]);
    const present = values.filter(
      (v) => v !== undefined && v !== null,
    ) as Array<number | bigint | string>;
    const sorted = [...present].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const first = sorted[0];
    const last = sorted[sorted.length - 1];
    return {
      containsNull: present.length < values.length,
      containsNan: false,
      lowerBound: first === undefined ? null : encodeBound(type, first),
      upperBound: last === undefined ? null : encodeBound(type, last),
    };
  });
}

export function entryFor(
  layout: TableLayout,
  snapshotId: bigint,
  file: AppendFile,
): ManifestEntry {
  const sizes = new Map<number, bigint>();
  const values = new Map<number, bigint>();
  const nulls = new Map<number, bigint>();
  const lower = new Map<number, Uint8Array>();
  const upper = new Map<number, Uint8Array>();
  for (const [name, stats] of Object.entries(file.columns ?? {})) {
    const column = layout.columns.get(name);
    if (!column) throw new Error(`Unknown column ${name} in file stats`);
    if (layout.unindexedIds.has(column.id)) continue;
    if (stats.sizeBytes !== undefined) sizes.set(column.id, stats.sizeBytes);
    if (stats.valueCount !== undefined) values.set(column.id, stats.valueCount);
    if (stats.nullCount !== undefined) nulls.set(column.id, stats.nullCount);
    if (typeof column.type === "string") {
      if (stats.lower !== undefined)
        lower.set(column.id, encodeBound(column.type, stats.lower));
      if (stats.upper !== undefined)
        upper.set(column.id, encodeBound(column.type, stats.upper));
    }
  }
  const partition: Record<string, AvroValue | undefined> = {};
  for (const field of layout.partitionFields) {
    const value = file.partition[field.name];
    if (value === undefined)
      throw new Error(`File ${file.path} lacks partition value ${field.name}`);
    partition[field.name] =
      field.avroType === "long" ? BigInt(value) : (value as AvroValue);
  }
  return {
    status: MANIFEST_STATUS.added,
    snapshotId,
    sequenceNumber: null,
    fileSequenceNumber: null,
    dataFile: {
      content: 0,
      filePath: file.path,
      fileFormat: "parquet",
      partition,
      recordCount: file.recordCount,
      fileSizeInBytes: file.sizeBytes,
      columnSizes: sizes.size ? sizes : null,
      valueCounts: values.size ? values : null,
      nullValueCounts: nulls.size ? nulls : null,
      lowerBounds: lower.size ? lower : null,
      upperBounds: upper.size ? upper : null,
      splitOffsets: file.splitOffsets ?? null,
      sortOrderId: file.sortedByDefaultOrder ? layout.sortOrderId : null,
    },
  };
}

export interface PrepareAppendOptions {
  metadata: TableMetadata;
  io: MetadataIO;
  files: readonly AppendFile[];
  batchId: string;
  /** Extra summary properties. Never put identifiers, emails or selectors here. */
  summary?: Properties;
  /** Keep the snapshot id across retries (the manifest names it). */
  snapshotId?: bigint;
  /** Clock for the object name's creation time (the orphan sweep reads it). */
  now?: () => number;
  /** Declares the manifest's name before it is uploaded (`intents.ts`). */
  intent?: IntentLog;
  /** A manifest name the caller already declared (`intent` then declares nothing for it). */
  manifestPath?: string;
}

/**
 * Write the data manifest (once per batch; retries reuse it) and compute the counters. The
 * manifest does not depend on the parent snapshot, so a 409 only rewrites the manifest list.
 */
export async function prepareAppend(
  options: PrepareAppendOptions,
): Promise<PreparedAppend> {
  const { metadata, files } = options;
  if (files.length === 0) throw new Error("An append needs at least one file");
  const layout = tableLayout(metadata);
  const snapshotId = options.snapshotId ?? newSnapshotId();
  const bytes = writeManifest({
    formatVersion: layout.formatVersion,
    content: "data",
    partitionFields: layout.partitionFields,
    schemaJson: layout.schemaJson,
    schemaId: layout.schemaId,
    partitionSpecJson: layout.partitionSpecJson,
    partitionSpecId: layout.specId,
    entries: files.map((f) => entryFor(layout, snapshotId, f)),
  });
  const manifestPath =
    options.manifestPath ??
    `${metadataDir(metadata)}/${objectNonce((options.now ?? Date.now)())}-m0.avro`;
  if (options.manifestPath === undefined && options.intent)
    await options.intent.declare(metadata.location as string, {
      manifests: [manifestPath],
    });
  await options.io.write(manifestPath, bytes);
  const addedRows = files.reduce((n, f) => n + f.recordCount, 0n);
  const addedBytes = files.reduce((n, f) => n + f.sizeBytes, 0n);
  return {
    snapshotId,
    batchId: options.batchId,
    layout,
    manifestPath,
    dataPaths: files.map((f) => f.path),
    manifestLength: BigInt(bytes.byteLength),
    addedFiles: files.length,
    addedRows,
    addedBytes,
    partitions: partitionSummaries(layout, files),
    summary: {
      operation: "append",
      "added-data-files": String(files.length),
      "added-records": String(addedRows),
      "added-files-size": String(addedBytes),
      [BATCH_ID_PROPERTY]: options.batchId,
      [ROW_COUNT_PROPERTY]: String(addedRows),
      ...options.summary,
    },
  };
}

/**
 * Running `first_row_id` assignment (spec "Row Lineage"): the first manifest added by the
 * snapshot gets the snapshot's `first-row-id`, each next one the sum of the rows before it.
 * Returns the assigned ids (null for manifests that are not added data manifests) and the
 * snapshot's `added-rows`.
 */
export function assignFirstRowIds(
  snapshotFirstRowId: bigint,
  manifests: ReadonlyArray<{
    isAddedDataManifest: boolean;
    addedRows: bigint;
    existingRows: bigint;
  }>,
): { firstRowIds: Array<bigint | null>; addedRows: bigint } {
  let next = snapshotFirstRowId;
  const firstRowIds = manifests.map((m) => {
    if (!m.isAddedDataManifest) return null;
    const id = next;
    next += m.addedRows + m.existingRows;
    return id;
  });
  return { firstRowIds, addedRows: next - snapshotFirstRowId };
}

export interface AppendCommit {
  request: CommitTableRequest;
  snapshot: NewSnapshot;
  manifestListPath: string;
  sequenceNumber: number;
  /** The parent snapshot id the commit asserts (null for the first snapshot). */
  parentSnapshotId: string | null;
}

/** The snapshot id `main` points at in loaded metadata, as a decimal string. */
export function mainSnapshotId(metadata: TableMetadata): string | null {
  const ref = metadata.refs?.main?.["snapshot-id"];
  const id = ref ?? metadata["current-snapshot-id"];
  if (id === undefined || id === null || String(id) === "-1") return null;
  return String(id);
}

/**
 * Build the manifest list for the current parent (carrying the parent's manifests forward
 * untouched) and the REST commit for it. Every call writes a new, uniquely named manifest list.
 */
export async function buildAppendCommit(
  prepared: PreparedAppend,
  metadata: TableMetadata,
  io: MetadataIO,
  now: () => number = Date.now,
  intent?: IntentLog,
): Promise<AppendCommit> {
  const layout = prepared.layout;
  const version = layout.formatVersion;
  const parentId = mainSnapshotId(metadata);
  const sequence = (metadata["last-sequence-number"] ?? 0) + 1;
  const carried: ManifestFileMeta[] = [];
  if (parentId !== null) {
    const parent = metadata.snapshots?.find(
      (s) => String(s["snapshot-id"]) === parentId,
    );
    if (!parent?.["manifest-list"])
      throw new Error(`Parent snapshot ${parentId} is not in the loaded table`);
    carried.push(
      ...(await readManifestList(await io.read(parent["manifest-list"])))
        .manifests,
    );
  }
  const firstRowId =
    version >= 3 ? BigInt(String(metadata["next-row-id"] ?? 0)) : null;
  const added: ManifestFileMeta = {
    manifestPath: prepared.manifestPath,
    manifestLength: prepared.manifestLength,
    partitionSpecId: layout.specId,
    content: 0,
    sequenceNumber: BigInt(sequence),
    minSequenceNumber: BigInt(sequence),
    addedSnapshotId: prepared.snapshotId,
    addedFilesCount: prepared.addedFiles,
    existingFilesCount: 0,
    deletedFilesCount: 0,
    addedRowsCount: prepared.addedRows,
    existingRowsCount: 0n,
    deletedRowsCount: 0n,
    partitions: prepared.partitions,
  };
  const manifests = [added, ...carried];
  let addedRowsTotal = 0n;
  if (firstRowId !== null) {
    const assigned = assignFirstRowIds(
      firstRowId,
      manifests.map((m) => ({
        isAddedDataManifest:
          m.content === 0 && m.addedSnapshotId === prepared.snapshotId,
        addedRows: m.addedRowsCount,
        existingRows: m.existingRowsCount,
      })),
    );
    addedRowsTotal = assigned.addedRows;
    manifests.forEach((m, i) => {
      const id = assigned.firstRowIds[i];
      if (id !== null && id !== undefined) m.firstRowId = id;
    });
  }
  const manifestListPath = `${metadataDir(metadata)}/snap-${prepared.snapshotId}-${objectNonce(now())}.avro`;
  await intent?.declare(metadata.location as string, {
    list: {
      path: manifestListPath,
      manifests: [prepared.manifestPath],
      data: prepared.dataPaths,
    },
  });
  await io.write(
    manifestListPath,
    writeManifestList({
      formatVersion: version,
      snapshotId: prepared.snapshotId,
      parentSnapshotId: parentId === null ? null : BigInt(parentId),
      sequenceNumber: BigInt(sequence),
      firstRowId,
      manifests,
    }),
  );
  const snapshot: NewSnapshot = {
    "snapshot-id": prepared.snapshotId,
    "parent-snapshot-id": parentId,
    "sequence-number": sequence,
    "timestamp-ms": now(),
    "manifest-list": manifestListPath,
    summary: prepared.summary as NewSnapshot["summary"],
    "schema-id": layout.schemaId,
    ...(firstRowId === null
      ? {}
      : { "first-row-id": firstRowId, "added-rows": addedRowsTotal }),
  };
  const parentRequirement: LongId | null = parentId;
  return {
    snapshot,
    manifestListPath,
    sequenceNumber: sequence,
    parentSnapshotId: parentId,
    request: {
      requirements: [
        { type: "assert-table-uuid", uuid: metadata["table-uuid"] },
        {
          type: "assert-ref-snapshot-id",
          ref: "main",
          "snapshot-id": parentRequirement,
        },
      ],
      updates: [
        { action: "add-snapshot", snapshot },
        {
          action: "set-snapshot-ref",
          "ref-name": "main",
          type: "branch",
          "snapshot-id": prepared.snapshotId,
        },
      ],
    },
  };
}
