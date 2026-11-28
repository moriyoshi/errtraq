/**
 * Finding the data files of one archive batch from table metadata (M6J section 4.2 item 6).
 *
 * Fast path: the snapshot tagged `errtraq.batch-id` is the record of the commit; its manifest list
 * names the manifest that snapshot added, whose `ADDED` entries are exactly the batch's files, and
 * their `received_at_day` partition values answer the day-range scoping with no data read.
 * Slow path (the snapshot is gone: expired, or the batch was written by DuckDB, which cannot set
 * summary properties): walk the live manifests pruned by the day range and by the
 * `archive_batch` bounds, and let the caller confirm in the column. Workers-safe.
 */
import type { Day } from "@moriyoshi/errtraq-core";
import type { TableMetadata } from "../catalog/types.js";
import {
  BATCH_ID_PROPERTY,
  type MetadataIO,
  mainSnapshotId,
  type TableLayout,
  tableLayout,
} from "./append.js";
import {
  type DataFile,
  MANIFEST_STATUS,
  type ManifestFileMeta,
  readManifest,
  readManifestList,
} from "./manifest.js";

/** An inclusive window of days since 1970-01-01 (UTC). */
export interface DayWindow {
  from: number;
  to: number;
}

const DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

export function dayNumber(day: Day | string): number {
  if (!DAY_PATTERN.test(day)) throw new Error(`Invalid day ${day}`);
  const ms = Date.parse(`${day}T00:00:00.000Z`);
  if (Number.isNaN(ms)) throw new Error(`Invalid day ${day}`);
  return Math.floor(ms / 86_400_000);
}

export function dayWindow(range: readonly [Day, Day]): DayWindow {
  const from = dayNumber(range[0]);
  const to = dayNumber(range[1]);
  if (from > to) throw new Error(`Invalid day range ${range[0]}..${range[1]}`);
  return { from, to };
}

export interface BatchFiles {
  files: DataFile[];
  /** `summary`: the tagged snapshot was found; `scan`: files that may hold the batch. */
  via: "summary" | "scan";
}

const decoder = new TextDecoder();

export function dayOfPartition(
  file: DataFile,
  fieldName: string,
): number | undefined {
  const value = file.partition[fieldName];
  return typeof value === "number" ? value : undefined;
}

/** The manifest list's day summary of one manifest, when it was written under the current spec. */
export function manifestOverlaps(
  manifest: ManifestFileMeta,
  layout: TableLayout,
  dayIndex: number,
  window: DayWindow,
): boolean {
  if (manifest.partitionSpecId !== layout.specId) return true;
  const summary = manifest.partitions?.[dayIndex];
  if (!summary?.lowerBound || !summary.upperBound) return true;
  if (
    summary.lowerBound.byteLength !== 4 ||
    summary.upperBound.byteLength !== 4
  )
    return true;
  const read = (bytes: Uint8Array) =>
    new DataView(bytes.buffer, bytes.byteOffset, 4).getInt32(0, true);
  return (
    read(summary.lowerBound) <= window.to &&
    read(summary.upperBound) >= window.from
  );
}

/** A (possibly truncated) string bound pair excludes `value` only when it provably does. */
function boundsExclude(
  lower: Uint8Array | undefined,
  upper: Uint8Array | undefined,
  value: string,
): boolean {
  if (lower) {
    const text = decoder.decode(lower);
    if (value.slice(0, text.length) < text) return true;
  }
  if (upper) {
    const text = decoder.decode(upper);
    if (value.slice(0, text.length) > text) return true;
  }
  return false;
}

export function columnBoundsExclude(
  file: DataFile,
  columnId: number | undefined,
  value: string,
): boolean {
  if (columnId === undefined) return false;
  return boundsExclude(
    file.lowerBounds?.get(columnId),
    file.upperBounds?.get(columnId),
    value,
  );
}

export async function collectBatchFiles(options: {
  metadata: TableMetadata;
  io: MetadataIO;
  batchId: string;
  window: DayWindow;
}): Promise<BatchFiles> {
  const { metadata, io, batchId, window } = options;
  const layout = tableLayout(metadata);
  const dayIndex = layout.specFields.findIndex((f) => f.transform === "day");
  const dayField = layout.specFields[dayIndex];
  if (!dayField) throw new Error("The table is not partitioned by a day field");
  const archiveBatchId = layout.columns.get("archive_batch")?.id;
  const inWindow = (file: DataFile) => {
    const day = dayOfPartition(file, dayField.name);
    return day === undefined || (day >= window.from && day <= window.to);
  };
  const tagged = metadata.snapshots?.find(
    (s) => s.summary?.[BATCH_ID_PROPERTY] === batchId,
  );
  if (tagged) {
    const snapshotId = BigInt(String(tagged["snapshot-id"]));
    const listPath = tagged["manifest-list"];
    if (!listPath)
      throw new Error(`Snapshot ${snapshotId} has no manifest list`);
    const list = await readManifestList(await io.read(listPath));
    const files: DataFile[] = [];
    for (const manifest of list.manifests) {
      if (
        manifest.content !== 0 ||
        manifest.addedSnapshotId !== snapshotId ||
        manifest.addedFilesCount === 0 ||
        !manifestOverlaps(manifest, layout, dayIndex, window)
      )
        continue;
      for (const entry of (
        await readManifest(await io.read(manifest.manifestPath))
      ).entries) {
        if (
          entry.status === MANIFEST_STATUS.added &&
          (entry.snapshotId ?? snapshotId) === snapshotId &&
          entry.dataFile.content === 0 &&
          inWindow(entry.dataFile)
        )
          files.push(entry.dataFile);
      }
    }
    return { files, via: "summary" };
  }
  const head = mainSnapshotId(metadata);
  const snapshot = metadata.snapshots?.find(
    (s) => String(s["snapshot-id"]) === head,
  );
  if (!snapshot?.["manifest-list"]) return { files: [], via: "scan" };
  const list = await readManifestList(await io.read(snapshot["manifest-list"]));
  const files: DataFile[] = [];
  for (const manifest of list.manifests) {
    if (
      manifest.content !== 0 ||
      manifest.addedFilesCount + manifest.existingFilesCount === 0 ||
      !manifestOverlaps(manifest, layout, dayIndex, window)
    )
      continue;
    for (const entry of (
      await readManifest(await io.read(manifest.manifestPath))
    ).entries) {
      if (
        entry.status !== MANIFEST_STATUS.deleted &&
        entry.dataFile.content === 0 &&
        inWindow(entry.dataFile) &&
        !columnBoundsExclude(entry.dataFile, archiveBatchId, batchId)
      )
        files.push(entry.dataFile);
    }
  }
  return { files, via: "scan" };
}
