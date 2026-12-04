/**
 * Finding the rows a delete masks (M6l1): the project's live rows that match a selector, as row
 * ordinals per data file. Rows a deletion vector already hides are not reported, so a repeated
 * scan finds nothing new. Reads only the columns the predicate needs from the row groups whose
 * footer statistics can match; the subject columns carry no statistics (by design), so a reduced
 * selector reads those columns of every row group of the project's files up to the bound. Workers-safe.
 */
import type {
  ArchiveErasureSelector,
  ProjectId,
  SubjectField,
} from "@moriyoshi/errtraq-core";
import {
  rawSubjectMatches,
  UnsupportedQueryError,
} from "@moriyoshi/errtraq-core/store";
import { tableLayout } from "./append.js";
import type { DataFile } from "./manifest.js";
import {
  type FileFilter,
  groupExcluded,
  loadDeleted,
  openFile,
  planFiles,
  type ReadContext,
  readGroup,
  stringBoundsExclude,
} from "./read.js";
import { RoaringPositionBitmap } from "./roaring.js";

/** The archive columns the subject fields live in: a digest when `reduced`, plaintext when `raw`. */
const SUBJECT_COLUMN = {
  userId: "user_id",
  email: "user_email",
  username: "user_name",
  ipAddress: "user_ip",
} as const;

/** What a scan matches within the project: every row, a reduced subject key, or event ids. */
export type DeleteSelector = { kind: "project" } | ArchiveErasureSelector;

export interface DeleteScanOptions {
  projectId: ProjectId;
  selector: DeleteSelector;
  /** Inclusive upper bound of `received_at` in microseconds. */
  high?: bigint | undefined;
}

export interface FileMatch {
  file: DataFile;
  /** Row ordinals to delete: matching rows no deletion vector hides yet. */
  positions: RoaringPositionBitmap;
}

function receivedMicros(value: unknown): bigint | undefined {
  if (typeof value === "bigint") return value;
  if (value instanceof Date) return BigInt(value.getTime()) * 1000n;
  return undefined;
}

/** The matching rows of every data file of the head snapshot, keyed by data file path. */
export async function scanMatches(
  ctx: ReadContext,
  options: DeleteScanOptions,
): Promise<Map<string, FileMatch>> {
  const matches = new Map<string, FileMatch>();
  const { selector, projectId, high } = options;
  if (
    selector.kind === "reduced" &&
    selector.keys.length === 0 &&
    !selector.raw?.length
  )
    return matches;
  if (selector.kind === "eventIds" && selector.eventIds.length === 0)
    return matches;
  const filter: FileFilter = { projectId };
  if (high !== undefined) filter.high = high;
  const layout = tableLayout(ctx.metadata);
  const eventIdColumn = layout.columns.get("event_id")?.id;
  const ids =
    selector.kind === "eventIds"
      ? new Set<string>(selector.eventIds)
      : undefined;
  const columns = new Map<string, Set<string>>();
  const raw: { column: string; field: SubjectField; value: string }[] = [];
  if (selector.kind === "reduced") {
    for (const key of selector.keys) {
      const column = SUBJECT_COLUMN[key.field];
      let digests = columns.get(column);
      if (!digests) {
        digests = new Set();
        columns.set(column, digests);
      }
      digests.add(key.digest);
    }
    for (const { field, value } of selector.raw ?? [])
      raw.push({ column: SUBJECT_COLUMN[field], field, value });
  }
  const needed = ["project_id"];
  if (high !== undefined) needed.push("received_at");
  if (ids) needed.push("event_id");
  needed.push(
    ...new Set([...columns.keys(), ...raw.map((entry) => entry.column)]),
  );

  for (const planned of await planFiles(ctx, filter)) {
    if (
      ids &&
      eventIdColumn !== undefined &&
      [...ids].every((id) =>
        stringBoundsExclude(
          planned.file.lowerBounds?.get(eventIdColumn),
          planned.file.upperBounds?.get(eventIdColumn),
          id,
        ),
      )
    )
      continue;
    const open = await openFile(ctx, planned);
    const positions = new RoaringPositionBitmap();
    let deleted: RoaringPositionBitmap | undefined;
    let loaded = false;
    for (const [index, group] of open.metadata.row_groups.entries()) {
      if (groupExcluded(group, filter)) continue;
      ctx.trace?.({
        kind: "row-group",
        path: planned.file.filePath,
        group: index,
      });
      const rows = await readGroup(open, index, needed);
      const start = open.starts[index] as number;
      for (const [offset, row] of rows.entries()) {
        if (row.project_id !== projectId) continue;
        if (high !== undefined) {
          const micros = receivedMicros(row.received_at);
          if (micros === undefined || micros > high) continue;
        }
        if (ids && !ids.has(String(row.event_id))) continue;
        if (columns.size > 0 || raw.length > 0) {
          let hit = false;
          for (const [column, digests] of columns) {
            const value = row[column];
            if (typeof value === "string" && digests.has(value)) {
              hit = true;
              break;
            }
          }
          if (!hit)
            hit = raw.some((entry) =>
              rawSubjectMatches(entry.field, row[entry.column], entry.value),
            );
          if (!hit) continue;
        }
        if (!loaded) {
          deleted = await loadDeleted(ctx, planned);
          loaded = true;
        }
        if (deleted?.has(start + offset)) continue;
        positions.add(start + offset);
      }
    }
    if (positions.cardinality === 0) continue;
    if (planned.deletes.some((d) => d.kind === "positions"))
      throw new UnsupportedQueryError(
        `archive-iceberg: ${planned.file.filePath} has position delete files; the native committer writes deletion vectors only and will not merge them`,
      );
    matches.set(planned.file.filePath, { file: planned.file, positions });
  }
  return matches;
}
