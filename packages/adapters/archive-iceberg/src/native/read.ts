/**
 * The native read path (M6k4, M6J section 4.2): plan on table metadata, read narrow, merge.
 *
 * 1. The head snapshot's manifest list is pruned by the `received_at_day` partition summary of
 *    each manifest; the surviving data manifests by each entry's partition day and by the Iceberg
 *    bounds of `project_id`, `issue_id`, `event_id` and `received_at` (string bounds are compared
 *    as UTF-8 byte prefixes, so a truncated bound only ever prunes what it provably excludes).
 * 2. Delete manifests (read only when a data file survived) attach deletion vectors (v3) and
 *    position-delete Parquet files (v2) to the surviving data files by the spec's sequence rule.
 *    Equality deletes are never written by errtraq and are rejected, not ignored.
 * 3. Files are visited in the order of the query (by `received_at` bound), each by its Parquet
 *    footer, then only the row groups whose footer statistics can match; only the key columns of
 *    those are read. Deleted positions (row ordinals) are dropped, the filter and keyset applied,
 *    and the best `limit + 1` keys are kept across files. Once `limit + 1` keys are held, a file or
 *    row group lying strictly beyond the worst of them is skipped, so a page costs the files near
 *    its start and not the table.
 * 4. Only then the `event` column of the row groups holding the chosen rows is read. The JSON is
 *    the source of truth, as on the DuckDB path.
 *
 * Every object read is reported to the optional `trace`, which is how the tests assert pruning.
 * Workers-safe.
 */
import type {
  BlobStore,
  Cursor,
  EventId,
  EventPage,
  EventPosition,
  EventQuery,
  ProjectId,
  StoredEvent,
  Timestamp,
} from "@moriyoshi/errtraq-core";
import {
  BlobCorruptError,
  decodeCursor,
  encodeCursor,
  eventCursorScope,
  InvalidCursorError,
  pageLimit,
  UnsupportedQueryError,
} from "@moriyoshi/errtraq-core/store";
import {
  type AsyncBuffer,
  type FileMetaData,
  parquetMetadataAsync,
  parquetReadObjects,
  type RowGroup,
} from "hyparquet/src/index.js";
import type { TableMetadata } from "../catalog/types.js";
import {
  dayOfMicros,
  mainSnapshotId,
  type TableLayout,
  tableLayout,
} from "./append.js";
import {
  type DayWindow,
  dayOfPartition,
  manifestOverlaps,
} from "./batch-probe.js";
import {
  blobAsyncBuffer,
  blobMetadataIO,
  type LocationMapper,
  readAllBytes,
} from "./blob-io.js";
import {
  type DataFile,
  FILE_CONTENT,
  MANIFEST_STATUS,
  type ManifestEntry,
  type ManifestFileMeta,
  readManifest,
  readManifestList,
} from "./manifest.js";
import { compareUtf8, timestampMicros } from "./parquet.js";
import { decodeDeletionVector } from "./puffin.js";
import type { ReadCache } from "./read-cache.js";
import { RoaringPositionBitmap } from "./roaring.js";

/** One object read of the read path; the kinds are the units a pruning test counts. */
export type ReadEvent =
  | { kind: "manifest-list"; path: string }
  | { kind: "manifest"; path: string }
  | { kind: "delete-file"; path: string }
  /** A data file opened: its Parquet footer was read. */
  | { kind: "data-file"; path: string }
  /** The key columns of one row group were read. */
  | { kind: "row-group"; path: string; group: number }
  /** The `event` column of one row group was read (for the rows of the page only). */
  | { kind: "event-read"; path: string; group: number };

export type ReadTrace = (event: ReadEvent) => void;

export interface ReadContext {
  metadata: TableMetadata;
  blobs: BlobStore;
  locations: LocationMapper;
  trace?: ReadTrace | undefined;
  /** Immutable objects shared across lookups (`read-cache.ts`); a hit reads nothing and traces nothing. */
  cache?: ReadCache | undefined;
}

const encoder = new TextEncoder();
const FILE_PATH_FIELD_ID = 2147483546; // spec Appendix: position delete `file_path`
const MIN_DAY = Number.MIN_SAFE_INTEGER;
const MAX_DAY = Number.MAX_SAFE_INTEGER;

/** Decode TIMESTAMP(MICROS) to the exact bigint instead of a millisecond `Date`. */
const PARSERS = { timestampFromMicroseconds: (micros: bigint) => micros };

/** What a file or row group must be able to hold to be read. Bounds are inclusive. */
export interface FileFilter {
  projectId: string;
  issueId?: string | undefined;
  eventId?: string | undefined;
  /** Inclusive bounds of `received_at` in microseconds. */
  low?: bigint | undefined;
  high?: bigint | undefined;
}

// ---------------------------------------------------------------- bounds

function int64(bytes: Uint8Array | undefined): bigint | undefined {
  if (bytes?.byteLength !== 8) return undefined;
  return new DataView(bytes.buffer, bytes.byteOffset, 8).getBigInt64(0, true);
}

function compareBytes(a: Uint8Array, b: Uint8Array): number {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    const x = a[i] as number;
    const y = b[i] as number;
    if (x !== y) return x < y ? -1 : 1;
  }
  return a.length - b.length < 0 ? -1 : a.length === b.length ? 0 : 1;
}

/**
 * A string bound pair excludes `value` only when it provably does. A bound may be a truncated
 * prefix (Iceberg metrics truncate, and so can a Parquet writer), so `value` is cut to the
 * bound's byte length first: a cut value below a lower bound, or above an upper bound, is
 * outside; a value that shares the bound's prefix is never excluded.
 */
export function stringBoundsExclude(
  lower: Uint8Array | undefined,
  upper: Uint8Array | undefined,
  value: string,
): boolean {
  const bytes = encoder.encode(value);
  if (lower && compareBytes(bytes.subarray(0, lower.length), lower) < 0)
    return true;
  if (upper && compareBytes(bytes.subarray(0, upper.length), upper) > 0)
    return true;
  return false;
}

const toBytes = (value: unknown): Uint8Array | undefined =>
  typeof value === "string" ? encoder.encode(value) : undefined;

function toMicros(value: unknown): bigint | undefined {
  if (typeof value === "bigint") return value;
  if (value instanceof Date) return BigInt(value.getTime()) * 1000n;
  return undefined;
}

function fileExcluded(
  file: DataFile,
  layout: TableLayout,
  filter: FileFilter,
  dayName: string,
  window: DayWindow,
): boolean {
  if (file.recordCount === 0n) return true;
  const day = dayOfPartition(file, dayName);
  if (day !== undefined && (day < window.from || day > window.to)) return true;
  const exclude = (column: string, value: string | undefined) => {
    const id = layout.columns.get(column)?.id;
    return (
      value !== undefined &&
      id !== undefined &&
      stringBoundsExclude(
        file.lowerBounds?.get(id),
        file.upperBounds?.get(id),
        value,
      )
    );
  };
  if (
    exclude("project_id", filter.projectId) ||
    exclude("issue_id", filter.issueId) ||
    exclude("event_id", filter.eventId)
  )
    return true;
  const received = receivedBounds(file, layout);
  return (
    (filter.low !== undefined &&
      received.upper !== undefined &&
      received.upper < filter.low) ||
    (filter.high !== undefined &&
      received.lower !== undefined &&
      received.lower > filter.high)
  );
}

function receivedBounds(
  file: DataFile,
  layout: TableLayout,
): { lower?: bigint; upper?: bigint } {
  const id = layout.columns.get("received_at")?.id;
  if (id === undefined) return {};
  const lower = int64(file.lowerBounds?.get(id));
  const upper = int64(file.upperBounds?.get(id));
  return {
    ...(lower === undefined ? {} : { lower }),
    ...(upper === undefined ? {} : { upper }),
  };
}

function windowOf(filter: FileFilter): DayWindow {
  return {
    from: filter.low === undefined ? MIN_DAY : dayOfMicros(filter.low),
    to: filter.high === undefined ? MAX_DAY : dayOfMicros(filter.high),
  };
}

// ------------------------------------------------------------------ plan

type DeleteRef =
  | { kind: "vector"; file: DataFile }
  | { kind: "positions"; file: DataFile };

export interface PlannedFile {
  file: DataFile;
  sequence: bigint;
  deletes: DeleteRef[];
  lower?: bigint;
  upper?: bigint;
}

async function readTraced(
  ctx: ReadContext,
  kind: "manifest-list" | "manifest",
  path: string,
): Promise<Uint8Array> {
  ctx.trace?.({ kind, path });
  return blobMetadataIO(ctx.blobs, ctx.locations).read(path);
}

function headSnapshot(
  metadata: TableMetadata,
): { manifestList: string } | undefined {
  const head = mainSnapshotId(metadata);
  if (head === null) return undefined;
  const snapshot = metadata.snapshots?.find(
    (s) => String(s["snapshot-id"]) === head,
  );
  if (!snapshot?.["manifest-list"])
    throw new Error(`Snapshot ${head} has no manifest list`);
  return { manifestList: snapshot["manifest-list"] };
}

/**
 * What a parsed manifest keeps on the heap, which is several times its Avro bytes: each entry is
 * objects, a `Map` per metrics column, `bigint`s and the bound buffers. The cache counts this, not
 * the object's length, so its byte bound is a bound on memory and not only on what was read.
 * An estimate (V8 object overheads vary), made to err high.
 */
export function parsedEntriesBytes(entries: readonly ManifestEntry[]): number {
  const ENTRY = 640;
  const MAP_SLOT = 96;
  let total = 0;
  for (const { dataFile: f } of entries) {
    total += ENTRY + 2 * f.filePath.length;
    for (const map of [
      f.columnSizes,
      f.valueCounts,
      f.nullValueCounts,
      f.nanValueCounts,
      f.lowerBounds,
      f.upperBounds,
    ])
      total += (map?.size ?? 0) * MAP_SLOT;
    for (const bounds of [f.lowerBounds, f.upperBounds])
      for (const value of bounds?.values() ?? []) total += value.byteLength;
    total += f.keyMetadata?.byteLength ?? 0;
    total += (f.splitOffsets?.length ?? 0) * 16;
  }
  return total;
}

/** The same estimate for a parsed manifest list (one small record per manifest, partition summaries included). */
export function parsedManifestsBytes(
  manifests: readonly ManifestFileMeta[],
): number {
  let total = 0;
  for (const m of manifests) {
    total += 512 + 2 * m.manifestPath.length;
    for (const p of m.partitions ?? [])
      total +=
        128 + (p.lowerBound?.byteLength ?? 0) + (p.upperBound?.byteLength ?? 0);
  }
  return total;
}

/** The data files of the head snapshot that may hold a matching row, with their deletes. */
export async function planFiles(
  ctx: ReadContext,
  filter: FileFilter,
): Promise<PlannedFile[]> {
  const head = headSnapshot(ctx.metadata);
  if (!head) return [];
  const layout = tableLayout(ctx.metadata);
  const dayIndex = layout.specFields.findIndex((f) => f.transform === "day");
  const dayName = layout.specFields[dayIndex]?.name;
  if (dayName === undefined)
    throw new Error("The table is not partitioned by a day field");
  const window = windowOf(filter);
  const list = await cached(
    ctx,
    `manifest-list:${head.manifestList}`,
    async () => {
      const bytes = await readTraced(ctx, "manifest-list", head.manifestList);
      const parsed = await readManifestList(bytes);
      return {
        value: parsed,
        bytes: () => parsedManifestsBytes(parsed.manifests),
      };
    },
  );
  const live = (m: ManifestFileMeta) =>
    m.addedFilesCount + m.existingFilesCount > 0 &&
    manifestOverlaps(m, layout, dayIndex, window);
  const entriesOf = (manifest: ManifestFileMeta) =>
    cached(ctx, `manifest:${manifest.manifestPath}`, async () => {
      const bytes = await readTraced(ctx, "manifest", manifest.manifestPath);
      const { entries } = await readManifest(bytes);
      return { value: entries, bytes: () => parsedEntriesBytes(entries) };
    });
  const sequenceOf = (entry: ManifestEntry, manifest: ManifestFileMeta) =>
    entry.sequenceNumber ?? manifest.sequenceNumber;

  const planned: PlannedFile[] = [];
  for (const manifest of list.manifests) {
    if (manifest.content !== 0 || !live(manifest)) continue;
    for (const entry of await entriesOf(manifest)) {
      if (
        entry.status === MANIFEST_STATUS.deleted ||
        entry.dataFile.content !== FILE_CONTENT.data ||
        fileExcluded(entry.dataFile, layout, filter, dayName, window)
      )
        continue;
      const bounds = receivedBounds(entry.dataFile, layout);
      planned.push({
        file: entry.dataFile,
        sequence: sequenceOf(entry, manifest),
        deletes: [],
        ...bounds,
      });
    }
  }
  if (planned.length === 0) return planned;

  const byPath = new Map(planned.map((p) => [p.file.filePath, p]));
  const positional: Array<{ file: DataFile; sequence: bigint }> = [];
  for (const manifest of list.manifests) {
    if (manifest.content !== 1 || !live(manifest)) continue;
    for (const entry of await entriesOf(manifest)) {
      const file = entry.dataFile;
      if (entry.status === MANIFEST_STATUS.deleted) continue;
      const day = dayOfPartition(file, dayName);
      if (day !== undefined && (day < window.from || day > window.to)) continue;
      if (file.content === FILE_CONTENT.equalityDeletes)
        throw new UnsupportedQueryError(
          `archive-iceberg: the table has an equality delete file (${file.filePath}); the native reader only applies position deletes and deletion vectors`,
        );
      const sequence = sequenceOf(entry, manifest);
      if (file.fileFormat.toLowerCase() === "puffin") {
        const target = file.referencedDataFile
          ? byPath.get(file.referencedDataFile)
          : undefined;
        if (!file.referencedDataFile)
          throw new BlobCorruptError(
            `Deletion vector ${file.filePath} names no data file`,
          );
        if (target && sequence >= target.sequence)
          target.deletes.push({ kind: "vector", file });
      } else if (file.referencedDataFile) {
        const target = byPath.get(file.referencedDataFile);
        if (target && sequence >= target.sequence)
          target.deletes.push({ kind: "positions", file });
      } else positional.push({ file, sequence });
    }
  }
  const pathId = FILE_PATH_FIELD_ID;
  for (const { file, sequence } of positional)
    for (const target of planned) {
      if (sequence < target.sequence) continue;
      const day = dayOfPartition(file, dayName);
      const targetDay = dayOfPartition(target.file, dayName);
      if (day !== undefined && targetDay !== undefined && day !== targetDay)
        continue;
      const lower = file.lowerBounds?.get(pathId);
      const upper = file.upperBounds?.get(pathId);
      if (stringBoundsExclude(lower, upper, target.file.filePath)) continue;
      target.deletes.push({ kind: "positions", file });
    }
  return planned;
}

// ------------------------------------------------------------ file access

export interface OpenFile {
  planned: PlannedFile;
  buffer: AsyncBuffer;
  metadata: FileMetaData;
  /** First row ordinal of each row group. */
  starts: number[];
  deleted?: Promise<RoaringPositionBitmap | undefined>;
}

/** The manifest's `file_size_in_bytes`, which spares a `head`; absent when not recorded. */
function recordedSize(file: DataFile): number | undefined {
  return file.fileSizeInBytes > 0n ? Number(file.fileSizeInBytes) : undefined;
}

export async function openFile(
  ctx: ReadContext,
  planned: PlannedFile,
): Promise<OpenFile> {
  const opened = await cached(
    ctx,
    `file:${planned.file.filePath}`,
    async () => {
      ctx.trace?.({ kind: "data-file", path: planned.file.filePath });
      const buffer = await blobAsyncBuffer(
        ctx.blobs,
        ctx.locations.toKey(planned.file.filePath),
        recordedSize(planned.file),
      );
      const metadata = await parquetMetadataAsync(buffer as AsyncBuffer, {
        parsers: PARSERS,
      });
      const starts: number[] = [];
      let at = 0;
      for (const group of metadata.row_groups) {
        starts.push(at);
        at += Number(group.num_rows);
      }
      return {
        value: { buffer: buffer as AsyncBuffer, metadata, starts },
        bytes: () => buffer.retainedBytes,
      };
    },
  );
  return { planned, ...opened };
}

/** Through the context's cache when it has one, else loaded every time. */
async function cached<T>(
  ctx: ReadContext,
  key: string,
  load: () => Promise<{ value: T; bytes: () => number }>,
): Promise<T> {
  return ctx.cache ? ctx.cache.get(key, load) : (await load()).value;
}

export async function readGroup(
  open: OpenFile,
  index: number,
  columns: string[],
): Promise<Array<Record<string, unknown>>> {
  const group = open.metadata.row_groups[index] as RowGroup;
  const rowStart = open.starts[index] as number;
  const rows = (await parquetReadObjects({
    file: open.buffer,
    metadata: open.metadata,
    columns,
    rowStart,
    rowEnd: rowStart + Number(group.num_rows),
    parsers: PARSERS,
  })) as Array<Record<string, unknown>>;
  if (rows.length !== Number(group.num_rows))
    throw new BlobCorruptError(
      `Row group ${index} of ${open.planned.file.filePath} returned ${rows.length} of ${group.num_rows} rows`,
    );
  return rows;
}

function normalized(ctx: ReadContext, location: string): string {
  try {
    return ctx.locations.toKey(location);
  } catch {
    return location;
  }
}

export async function loadDeleted(
  ctx: ReadContext,
  planned: PlannedFile,
): Promise<RoaringPositionBitmap | undefined> {
  if (planned.deletes.length === 0) return undefined;
  const positions = new RoaringPositionBitmap();
  for (const ref of planned.deletes) {
    const file = ref.file;
    if (ref.kind === "vector") {
      if (
        file.contentOffset === null ||
        file.contentOffset === undefined ||
        file.contentSizeInBytes === null ||
        file.contentSizeInBytes === undefined
      )
        throw new BlobCorruptError(
          `Deletion vector ${file.filePath} has no blob range`,
        );
      const offset = Number(file.contentOffset);
      const length = Number(file.contentSizeInBytes);
      const bytes = await cached(
        ctx,
        `vector:${file.filePath}:${offset}+${length}`,
        async () => {
          ctx.trace?.({ kind: "delete-file", path: file.filePath });
          const body = await ctx.blobs.get(ctx.locations.toKey(file.filePath), {
            range: { offset, length },
          });
          if (!body)
            throw new BlobCorruptError(`Missing object ${file.filePath}`);
          const read = await readAllBytes(body);
          return { value: read, bytes: () => read.byteLength };
        },
      );
      positions.orWith(decodeDeletionVector(bytes));
    } else {
      ctx.trace?.({ kind: "delete-file", path: file.filePath });
      const buffer = (await blobAsyncBuffer(
        ctx.blobs,
        ctx.locations.toKey(file.filePath),
        recordedSize(file),
      )) as AsyncBuffer;
      const rows = (await parquetReadObjects({
        file: buffer,
        columns: ["file_path", "pos"],
      })) as Array<Record<string, unknown>>;
      const own = normalized(ctx, planned.file.filePath);
      for (const row of rows)
        if (normalized(ctx, String(row.file_path)) === own)
          positions.add(BigInt(row.pos as bigint | number));
    }
  }
  return positions;
}

export function groupExcluded(group: RowGroup, filter: FileFilter): boolean {
  if (Number(group.num_rows) === 0) return true;
  const stats = (name: string) =>
    group.columns.find(
      (c) =>
        c.meta_data?.path_in_schema.length === 1 &&
        c.meta_data.path_in_schema[0] === name,
    )?.meta_data?.statistics;
  const exclude = (name: string, value: string | undefined) => {
    if (value === undefined) return false;
    const s = stats(name);
    return (
      s !== undefined &&
      stringBoundsExclude(toBytes(s.min_value), toBytes(s.max_value), value)
    );
  };
  if (
    exclude("project_id", filter.projectId) ||
    exclude("issue_id", filter.issueId) ||
    exclude("event_id", filter.eventId)
  )
    return true;
  const received = stats("received_at");
  const min = toMicros(received?.min_value);
  const max = toMicros(received?.max_value);
  return (
    (filter.low !== undefined && max !== undefined && max < filter.low) ||
    (filter.high !== undefined && min !== undefined && min > filter.high)
  );
}

// ------------------------------------------------------------------ keys

interface Candidate {
  micros: bigint;
  eventId: string;
  open: OpenFile;
  group: number;
  /** Row ordinal within the row group. */
  offset: number;
}

interface KeyScan {
  order: "asc" | "desc";
  /** Keys to keep: the page limit plus one. */
  keep: number;
  /** The keyset: whether a key lies strictly after the boundary in the order. */
  accept: (micros: bigint, eventId: string) => boolean;
}

function compareKeys(
  a: { micros: bigint; eventId: string },
  b: { micros: bigint; eventId: string },
): number {
  return a.micros < b.micros
    ? -1
    : a.micros > b.micros
      ? 1
      : compareUtf8(a.eventId, b.eventId);
}

/** Whether every key of a file or row group lies strictly after `worst` in the order. */
function beyond(
  order: "asc" | "desc",
  bounds: { lower?: bigint | undefined; upper?: bigint | undefined },
  worst: Candidate,
): boolean {
  return order === "asc"
    ? bounds.lower !== undefined && bounds.lower > worst.micros
    : bounds.upper !== undefined && bounds.upper < worst.micros;
}

function groupBounds(group: RowGroup): { lower?: bigint; upper?: bigint } {
  const received = group.columns.find(
    (c) => c.meta_data?.path_in_schema[0] === "received_at",
  )?.meta_data?.statistics;
  const lower = toMicros(received?.min_value);
  const upper = toMicros(received?.max_value);
  return {
    ...(lower === undefined ? {} : { lower }),
    ...(upper === undefined ? {} : { upper }),
  };
}

async function scanKeys(
  ctx: ReadContext,
  files: PlannedFile[],
  filter: FileFilter,
  scan: KeyScan,
): Promise<Candidate[]> {
  const sign = scan.order === "asc" ? 1 : -1;
  const compare = (a: Candidate, b: Candidate) => sign * compareKeys(a, b);
  // The files that can hold the page come first: by lower bound ascending, or upper bound descending.
  const ordered = [...files].sort((a, b) => {
    const x = scan.order === "asc" ? a.lower : a.upper;
    const y = scan.order === "asc" ? b.lower : b.upper;
    if (x === y) return 0;
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    return sign * (x < y ? -1 : 1);
  });
  let best: Candidate[] = [];
  const worst = () =>
    best.length >= scan.keep ? best[scan.keep - 1] : undefined;
  for (const planned of ordered) {
    const limit = worst();
    // Sorted by bound, so every later file lies beyond too.
    if (limit && beyond(scan.order, planned, limit)) break;
    const open = await openFile(ctx, planned);
    for (const [index, group] of open.metadata.row_groups.entries()) {
      const bar = worst();
      if (
        groupExcluded(group, filter) ||
        (bar && beyond(scan.order, groupBounds(group), bar))
      )
        continue;
      ctx.trace?.({
        kind: "row-group",
        path: planned.file.filePath,
        group: index,
      });
      open.deleted ??= loadDeleted(ctx, planned);
      const deleted = await open.deleted;
      const rows = await readGroup(open, index, [
        "project_id",
        "issue_id",
        "event_id",
        "received_at",
      ]);
      const start = open.starts[index] as number;
      let added = false;
      for (const [offset, row] of rows.entries()) {
        if (deleted?.has(start + offset)) continue;
        if (row.project_id !== filter.projectId) continue;
        if (filter.issueId !== undefined && row.issue_id !== filter.issueId)
          continue;
        const micros = toMicros(row.received_at);
        if (micros === undefined || typeof row.event_id !== "string") continue;
        if (filter.low !== undefined && micros < filter.low) continue;
        if (filter.high !== undefined && micros > filter.high) continue;
        if (!scan.accept(micros, row.event_id)) continue;
        best.push({
          micros,
          eventId: row.event_id,
          open,
          group: index,
          offset,
        });
        added = true;
      }
      if (added) {
        best.sort(compare);
        // The same event in two files (a repeated copy) is one row of the page.
        best = best.filter(
          (c, i) =>
            i === 0 ||
            c.micros !== (best[i - 1] as Candidate).micros ||
            c.eventId !== (best[i - 1] as Candidate).eventId,
        );
        if (best.length > scan.keep) best.length = scan.keep;
      }
    }
  }
  return best;
}

/** Read the `event` JSON of the candidates, one column read per row group, in candidate order. */
async function fetchEvents(
  ctx: ReadContext,
  candidates: Candidate[],
): Promise<StoredEvent[]> {
  const groups = new Map<
    OpenFile,
    Map<number, Promise<Array<Record<string, unknown>>>>
  >();
  const items: StoredEvent[] = [];
  for (const candidate of candidates) {
    let byGroup = groups.get(candidate.open);
    if (!byGroup) {
      byGroup = new Map();
      groups.set(candidate.open, byGroup);
    }
    let rows = byGroup.get(candidate.group);
    if (!rows) {
      ctx.trace?.({
        kind: "event-read",
        path: candidate.open.planned.file.filePath,
        group: candidate.group,
      });
      rows = readGroup(candidate.open, candidate.group, ["event"]);
      byGroup.set(candidate.group, rows);
    }
    const row = (await rows)[candidate.offset];
    if (typeof row?.event !== "string")
      throw new BlobCorruptError(
        `Row ${candidate.offset} of ${candidate.open.planned.file.filePath} has no event`,
      );
    items.push(JSON.parse(row.event) as StoredEvent);
  }
  return items;
}

// ----------------------------------------------------------------- query

function parseMicros(value: string, what: string): bigint {
  try {
    return timestampMicros(value);
  } catch {
    throw new InvalidCursorError(`Invalid ${what}`);
  }
}

/** One page of `query`, ordered by `(receivedAt, eventId)` with an exclusive keyset boundary. */
export async function readPage(
  ctx: ReadContext,
  query: EventQuery,
): Promise<EventPage> {
  const scope = eventCursorScope(query);
  const keys = decodeCursor(query.cursor, scope);
  if (
    keys &&
    (keys.length !== 2 ||
      typeof keys[0] !== "string" ||
      typeof keys[1] !== "string")
  )
    throw new InvalidCursorError("Invalid event cursor");
  const boundary: EventPosition | undefined = keys
    ? { receivedAt: keys[0] as Timestamp, eventId: keys[1] as EventId }
    : query.after;
  const limit = pageLimit(query.limit);
  const order = query.order === "asc" ? "asc" : "desc";
  const filter: FileFilter = {
    projectId: query.projectId,
    ...(query.issueId === undefined ? {} : { issueId: query.issueId }),
  };
  if (query.from) filter.low = parseMicros(query.from, "from");
  if (query.to) filter.high = parseMicros(query.to, "to") - 1n;
  let accept: KeyScan["accept"] = () => true;
  if (boundary) {
    const at = parseMicros(boundary.receivedAt, "cursor position");
    const id = boundary.eventId as string;
    if (order === "asc") {
      if (filter.low === undefined || at > filter.low) filter.low = at;
      accept = (micros, eventId) =>
        micros > at || (micros === at && compareUtf8(eventId, id) > 0);
    } else {
      if (filter.high === undefined || at < filter.high) filter.high = at;
      accept = (micros, eventId) =>
        micros < at || (micros === at && compareUtf8(eventId, id) < 0);
    }
  }
  const empty: EventPage = { items: [], hasMore: false, nextCursor: null };
  if (
    filter.low !== undefined &&
    filter.high !== undefined &&
    filter.low > filter.high
  )
    return empty;
  const files = await planFiles(ctx, filter);
  if (files.length === 0) return empty;
  const found = await scanKeys(ctx, files, filter, {
    order,
    keep: limit + 1,
    accept,
  });
  const items = await fetchEvents(ctx, found.slice(0, limit));
  const last = items.at(-1);
  const hasMore = found.length > limit && last !== undefined;
  return {
    items,
    hasMore,
    nextCursor: hasMore
      ? (encodeCursor(scope, [last.receivedAt, last.eventId]) as Cursor)
      : null,
  };
}

// -------------------------------------------------------------- getEvent

async function findEvent(
  ctx: ReadContext,
  files: PlannedFile[],
  filter: FileFilter,
): Promise<StoredEvent | null> {
  for (const planned of files) {
    const open = await openFile(ctx, planned);
    for (const [index, group] of open.metadata.row_groups.entries()) {
      if (groupExcluded(group, filter)) continue;
      ctx.trace?.({
        kind: "row-group",
        path: planned.file.filePath,
        group: index,
      });
      open.deleted ??= loadDeleted(ctx, planned);
      const deleted = await open.deleted;
      const rows = await readGroup(open, index, ["project_id", "event_id"]);
      const start = open.starts[index] as number;
      for (const [offset, row] of rows.entries()) {
        if (
          row.project_id !== filter.projectId ||
          row.event_id !== filter.eventId ||
          deleted?.has(start + offset)
        )
          continue;
        const [event] = await fetchEvents(ctx, [
          {
            micros: 0n,
            eventId: filter.eventId as string,
            open,
            group: index,
            offset,
          },
        ]);
        return event ?? null;
      }
    }
  }
  return null;
}

/**
 * A point lookup. With a hint the first pass is pruned to the hint's UTC day; a wrong hint costs
 * the second, unhinted pass and never a wrong answer.
 */
export async function readEvent(
  ctx: ReadContext,
  projectId: ProjectId,
  eventId: EventId,
  hintTs?: Timestamp,
): Promise<StoredEvent | null> {
  const base: FileFilter = { projectId, eventId };
  if (hintTs) {
    let micros: bigint | undefined;
    try {
      micros = timestampMicros(hintTs);
    } catch {
      micros = undefined;
    }
    if (micros !== undefined) {
      const day = dayOfMicros(micros);
      const dayStart = BigInt(day) * 86_400_000_000n;
      const filter = {
        ...base,
        low: dayStart,
        high: dayStart + 86_399_999_999n,
      };
      const found = await findEvent(ctx, await planFiles(ctx, filter), filter);
      if (found) return found;
    }
  }
  return findEvent(ctx, await planFiles(ctx, base), base);
}
