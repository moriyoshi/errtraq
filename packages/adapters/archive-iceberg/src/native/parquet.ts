/**
 * The Parquet data file of one archive batch slice, written with `hyparquet-writer` (pure JS,
 * Snappy built in; imported through its condition-free `src/*.js` subpath so a Workers bundle
 * never reaches the Node entry that imports `fs`). Workers-safe.
 *
 * Layout rules (M6J sections 2.2, 3.2, 5.5):
 * - Parquet `field_id`s are the table's Iceberg field ids, read from the loaded table by column
 *   name (never hardcoded), including the map key and value ids of `tags`.
 * - `timestamp` and `received_at` are INT64 TIMESTAMP(MICROS, isAdjustedToUTC) (Iceberg
 *   `timestamptz`); `tags` is a MAP<STRING, STRING> with required values.
 * - Rows are sorted by the table's default sort order `(project_id, issue_id, received_at)` in
 *   UTF-8 byte order, ties broken by `event_id`, so the file is `sortedByDefaultOrder`.
 * - No statistics at all (Parquet footer or Iceberg bounds) for the PII columns and `event`, nor
 *   for `tags` (user-supplied keys and values): they are never used for pruning and would leave
 *   16-byte prefixes of subject data in footers and manifests after an erasure.
 * - The Iceberg `ColumnStats` come from the rows, not from the Parquet footer: `release` and
 *   `environment` bounds are truncated to 16 bytes (lower bound a prefix, upper bound a prefix
 *   with its last code point incremented); the id columns keep whole values so project and issue
 *   pruning stays exact.
 */

import type { ArchiveRow } from "@moriyoshi/errtraq-core";
import { parquetMetadata, type SchemaElement } from "hyparquet/src/index.js";
import { parquetWriteBuffer } from "hyparquet-writer/src/index.js";
import type { ColumnStats, TableLayout } from "./append.js";
import { UNINDEXED_COLUMNS } from "./table.js";

const encoder = new TextEncoder();

/** UTF-8 byte order (Iceberg's string order) is code point order, not UTF-16 code unit order. */
export function compareUtf8(a: string, b: string): number {
  if (a === b) return 0;
  const length = Math.min(a.length, b.length);
  for (let i = 0; i < length; ) {
    const x = a.codePointAt(i) as number;
    const y = b.codePointAt(i) as number;
    if (x !== y) return x < y ? -1 : 1;
    i += x > 0xffff ? 2 : 1;
  }
  return a.length < b.length ? -1 : a.length > b.length ? 1 : 0;
}

const utf8Length = (codePoint: number) =>
  codePoint < 0x80 ? 1 : codePoint < 0x800 ? 2 : codePoint < 0x10000 ? 3 : 4;

/** The longest prefix of `value` of at most `max` UTF-8 bytes, cut on a code point boundary. */
export function truncateLower(value: string, max: number): string {
  let bytes = 0;
  let end = 0;
  for (const char of value) {
    const size = utf8Length(char.codePointAt(0) as number);
    if (bytes + size > max) break;
    bytes += size;
    end += char.length;
  }
  return value.slice(0, end);
}

/**
 * An upper bound of at most `max` bytes: the value itself when it fits, otherwise the truncated
 * prefix with its last code point incremented (dropping trailing maximal code points), or
 * undefined when no bound fits.
 */
export function truncateUpper(value: string, max: number): string | undefined {
  if (encoder.encode(value).length <= max) return value;
  const points = [...truncateLower(value, max)].map(
    (c) => c.codePointAt(0) as number,
  );
  while (points.length > 0) {
    let next = (points[points.length - 1] as number) + 1;
    if (next >= 0xd800 && next <= 0xdfff) next = 0xe000;
    if (next <= 0x10ffff) {
      points[points.length - 1] = next;
      const candidate = String.fromCodePoint(...points);
      if (encoder.encode(candidate).length <= max) return candidate;
    }
    points.pop();
  }
  return undefined;
}

/** Microseconds since the epoch of a canonical UTC millisecond timestamp. */
export function timestampMicros(timestamp: string): bigint {
  const ms = Date.parse(timestamp);
  if (Number.isNaN(ms))
    throw new Error(`Invalid archive timestamp ${timestamp}`);
  return BigInt(ms) * 1000n;
}

export function compareArchiveRows(a: ArchiveRow, b: ArchiveRow): number {
  return (
    compareUtf8(a.project_id, b.project_id) ||
    compareUtf8(a.issue_id, b.issue_id) ||
    compareUtf8(a.received_at, b.received_at) ||
    compareUtf8(a.event_id, b.event_id)
  );
}

export interface ArchiveParquetOptions {
  /** Most rows per row group, the unit of footer statistics. */
  rowGroupRows?: number;
  /**
   * Target uncompressed bytes per row group (the writer encodes, copies and compresses one group
   * at a time, so this is what bounds its working set). The row count follows from the batch's
   * average row size, between `MIN_ROW_GROUP_ROWS` and `rowGroupRows`.
   */
  rowGroupBytes?: number;
  /** Target uncompressed page size in bytes. */
  pageBytes?: number;
  /** Bytes of bound kept for `release` and `environment`. */
  boundBytes?: number;
}

export const DEFAULT_ROW_GROUP_ROWS = 2048;
export const MIN_ROW_GROUP_ROWS = 32;
export const DEFAULT_ROW_GROUP_BYTES = 1024 * 1024;
export const DEFAULT_BOUND_BYTES = 16;

export interface WrittenParquet {
  bytes: Uint8Array;
  recordCount: bigint;
  columns: Record<string, ColumnStats>;
  splitOffsets: bigint[];
  /** True for `writeArchiveParquet`; `writeArchiveColumns` trusts the order its caller passes. */
  sortedByDefaultOrder: boolean;
}

/** Columns whose bounds are cut to `boundBytes`; the others keep whole values. */
const TRUNCATED = new Set(["release", "environment"]);
export const STRING_COLUMNS = [
  "project_id",
  "event_id",
  "issue_id",
  "level",
  "release",
  "environment",
  "user_id",
  "user_email",
  "user_name",
  "user_ip",
  "event",
  "archive_batch",
] as const;
const NO_FOOTER_STATS = new Set<string>([...UNINDEXED_COLUMNS, "tags"]);

/** Iceberg reserved field ids of the v3 row lineage columns (spec "Row Lineage"). */
export const ROW_ID_FIELD_ID = 2147483540;
export const LAST_UPDATED_SEQUENCE_FIELD_ID = 2147483539;
export const ROW_ID_COLUMN = "_row_id";
export const LAST_UPDATED_SEQUENCE_COLUMN = "_last_updated_sequence_number";

function schemaFor(layout: TableLayout, lineage: boolean): SchemaElement[] {
  const id = (name: string): number => {
    const column = layout.columns.get(name);
    if (!column) throw new Error(`The table has no column ${name}`);
    return column.id;
  };
  const string = (name: string): SchemaElement => ({
    name,
    type: "BYTE_ARRAY",
    converted_type: "UTF8",
    logical_type: { type: "STRING" },
    repetition_type: "OPTIONAL",
    field_id: id(name),
  });
  const timestamptz = (name: string): SchemaElement => ({
    name,
    type: "INT64",
    converted_type: "TIMESTAMP_MICROS",
    logical_type: { type: "TIMESTAMP", isAdjustedToUTC: true, unit: "MICROS" },
    repetition_type: "OPTIONAL",
    field_id: id(name),
  });
  const tags = layout.columns.get("tags")?.type as
    | { "key-id"?: number; "value-id"?: number }
    | undefined;
  if (
    typeof tags?.["key-id"] !== "number" ||
    typeof tags["value-id"] !== "number"
  )
    throw new Error("The table's tags column is not a map with field ids");
  const int64 = (name: string, fieldId: number): SchemaElement => ({
    name,
    type: "INT64",
    repetition_type: "OPTIONAL",
    field_id: fieldId,
  });
  return [
    { name: "schema", num_children: lineage ? 17 : 15 },
    string("project_id"),
    string("event_id"),
    string("issue_id"),
    timestamptz("timestamp"),
    timestamptz("received_at"),
    string("level"),
    string("release"),
    string("environment"),
    {
      name: "tags",
      converted_type: "MAP",
      logical_type: { type: "MAP" },
      repetition_type: "OPTIONAL",
      num_children: 1,
      field_id: id("tags"),
    },
    { name: "key_value", repetition_type: "REPEATED", num_children: 2 },
    {
      name: "key",
      type: "BYTE_ARRAY",
      converted_type: "UTF8",
      logical_type: { type: "STRING" },
      repetition_type: "REQUIRED",
      field_id: tags["key-id"],
    },
    {
      name: "value",
      type: "BYTE_ARRAY",
      converted_type: "UTF8",
      logical_type: { type: "STRING" },
      repetition_type: "REQUIRED",
      field_id: tags["value-id"],
    },
    string("user_id"),
    string("user_email"),
    string("user_name"),
    string("user_ip"),
    string("event"),
    string("archive_batch"),
    ...(lineage
      ? [
          int64(ROW_ID_COLUMN, ROW_ID_FIELD_ID),
          int64(LAST_UPDATED_SEQUENCE_COLUMN, LAST_UPDATED_SEQUENCE_FIELD_ID),
        ]
      : []),
  ];
}

function stringStats(
  name: string,
  values: ReadonlyArray<string | null>,
  boundBytes: number,
): ColumnStats {
  let nulls = 0n;
  let min: string | undefined;
  let max: string | undefined;
  for (const value of values) {
    if (value === null) {
      nulls++;
      continue;
    }
    if (min === undefined || compareUtf8(value, min) < 0) min = value;
    if (max === undefined || compareUtf8(value, max) > 0) max = value;
  }
  const stats: ColumnStats = {
    valueCount: BigInt(values.length),
    nullCount: nulls,
  };
  if (min !== undefined && max !== undefined) {
    if (TRUNCATED.has(name)) {
      stats.lower = truncateLower(min, boundBytes);
      const upper = truncateUpper(max, boundBytes);
      if (upper !== undefined) stats.upper = upper;
    } else {
      stats.lower = min;
      stats.upper = max;
    }
  }
  return stats;
}

function rowGroupRows(
  events: ReadonlyArray<string | null>,
  options: ArchiveParquetOptions,
): number {
  const most = options.rowGroupRows ?? DEFAULT_ROW_GROUP_ROWS;
  const target = options.rowGroupBytes ?? DEFAULT_ROW_GROUP_BYTES;
  let size = 0;
  for (const event of events) size += (event?.length ?? 0) + 256;
  const average = Math.max(1, size / events.length);
  return Math.max(
    Math.min(MIN_ROW_GROUP_ROWS, most),
    Math.min(most, Math.floor(target / average)),
  );
}

/** The columns of one file, each of the file's length. Timestamps are microseconds. */
export interface ArchiveColumns {
  strings: Record<(typeof STRING_COLUMNS)[number], Array<string | null>>;
  timestamp: bigint[];
  received_at: bigint[];
  tags: unknown[];
}

/**
 * Row lineage values to carry into the file (v3 "Row Lineage": rows moved to a new data file keep
 * their `_row_id` and `_last_updated_sequence_number`). A null leaves the value to inheritance.
 */
export interface LineageColumns {
  rowIds: Array<bigint | null>;
  sequenceNumbers: Array<bigint | null>;
}

/**
 * Write the rows (sorted here; the caller keeps one UTC day per file) as one Parquet file and
 * derive the Iceberg stats and split offsets. Memory: the rows, their column arrays, the page
 * buffers and the compressed file are alive together, which is why a Workers batch is bounded.
 */
export function writeArchiveParquet(
  input: readonly ArchiveRow[],
  layout: TableLayout,
  options: ArchiveParquetOptions = {},
): WrittenParquet {
  if (input.length === 0)
    throw new Error("A Parquet file needs at least one row");
  const rows = [...input].sort(compareArchiveRows);
  const strings = (name: (typeof STRING_COLUMNS)[number]) =>
    rows.map((row) => row[name] as string | null);
  return writeArchiveColumns(
    {
      strings: Object.fromEntries(
        STRING_COLUMNS.map((name) => [name, strings(name)]),
      ) as ArchiveColumns["strings"],
      timestamp: rows.map((row) => timestampMicros(row.timestamp)),
      received_at: rows.map((row) => timestampMicros(row.received_at)),
      tags: rows.map((row) => row.tags),
    },
    layout,
    options,
  );
}

/**
 * Write already columnar data (in the order the caller wants kept: the rewrite of a sorted file
 * with rows removed stays sorted) with optional lineage columns. `statistics` and Iceberg bounds
 * follow the same rules as `writeArchiveParquet`; the lineage columns carry none.
 */
export function writeArchiveColumns(
  data: ArchiveColumns,
  layout: TableLayout,
  options: ArchiveParquetOptions = {},
  lineage?: LineageColumns,
): WrittenParquet {
  const count = data.timestamp.length;
  if (count === 0) throw new Error("A Parquet file needs at least one row");
  const boundBytes = options.boundBytes ?? DEFAULT_BOUND_BYTES;
  const column = (
    name: string,
    values: unknown[],
  ): { name: string; data: unknown[]; statistics: boolean } => ({
    name,
    data: values,
    statistics: !NO_FOOTER_STATS.has(name),
  });
  const timestamp = data.timestamp;
  const receivedAt = data.received_at;
  const stringData = data.strings;
  const lineageColumns = lineage
    ? [
        { name: ROW_ID_COLUMN, data: lineage.rowIds, statistics: false },
        {
          name: LAST_UPDATED_SEQUENCE_COLUMN,
          data: lineage.sequenceNumbers,
          statistics: false,
        },
      ]
    : [];
  const buffer = parquetWriteBuffer({
    schema: schemaFor(layout, lineage !== undefined),
    columnData: [
      column("project_id", stringData.project_id),
      column("event_id", stringData.event_id),
      column("issue_id", stringData.issue_id),
      column("timestamp", timestamp),
      column("received_at", receivedAt),
      column("level", stringData.level),
      column("release", stringData.release),
      column("environment", stringData.environment),
      column("tags", data.tags),
      column("user_id", stringData.user_id),
      column("user_email", stringData.user_email),
      column("user_name", stringData.user_name),
      column("user_ip", stringData.user_ip),
      column("event", stringData.event),
      column("archive_batch", stringData.archive_batch),
      ...lineageColumns,
    ] as never,
    codec: "SNAPPY",
    statisticsTruncateLength: 64,
    rowGroupSize: rowGroupRows(stringData.event, options),
    pageSize: options.pageBytes ?? 1_048_576,
    createdBy: "errtraq",
  });
  const bytes = new Uint8Array(buffer);
  const footer = parquetMetadata(buffer);
  const sizes = new Map<string, bigint>();
  const splitOffsets: bigint[] = [];
  for (const group of footer.row_groups) {
    let start: bigint | undefined;
    for (const chunk of group.columns) {
      const meta = chunk.meta_data;
      if (!meta) continue;
      const top = meta.path_in_schema[0] as string;
      sizes.set(
        top,
        (sizes.get(top) ?? 0n) + BigInt(meta.total_compressed_size),
      );
      const first = meta.dictionary_page_offset ?? meta.data_page_offset;
      if (start === undefined || BigInt(first) < start) start = BigInt(first);
    }
    if (start !== undefined) splitOffsets.push(start);
  }
  const columns: Record<string, ColumnStats> = {};
  const total = BigInt(count);
  const withSize = (name: string, stats: ColumnStats): ColumnStats => {
    const size = sizes.get(name);
    return size === undefined ? stats : { ...stats, sizeBytes: size };
  };
  for (const name of STRING_COLUMNS) {
    if (NO_FOOTER_STATS.has(name)) continue;
    columns[name] = withSize(
      name,
      stringStats(name, stringData[name], boundBytes),
    );
  }
  for (const [name, values] of [
    ["timestamp", timestamp],
    ["received_at", receivedAt],
  ] as const) {
    let lower = values[0] as bigint;
    let upper = lower;
    for (const value of values) {
      if (value < lower) lower = value;
      if (value > upper) upper = value;
    }
    columns[name] = withSize(name, {
      valueCount: total,
      nullCount: 0n,
      lower,
      upper,
    });
  }
  return {
    bytes,
    recordCount: total,
    columns,
    splitOffsets,
    sortedByDefaultOrder: true,
  };
}
