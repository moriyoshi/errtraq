/**
 * Physical erasure on the native store (M6l2, M6J section 5.2): `hardErase` rewrites the data
 * files an erasure masked, without the masked rows, and commits one `replace` snapshot.
 *
 * Per touched data file (named by the request, still live, with at least one live deletion
 * vector): read every row, drop the positions the vectors mark, and write one new Parquet file of
 * the kept rows in the same order, partition and directory. Files whose rows are all masked are
 * not replaced. The snapshot:
 *
 * - a new data manifest with the rewritten files as ADDED entries (`first_row_id` left to
 *   inheritance);
 * - each data manifest holding a replaced file rewritten with that entry DELETED and the rest
 *   EXISTING, with explicit sequence numbers and explicit `first_row_id` (the running sum the
 *   original manifest implied), as the spec requires of non-added entries;
 * - each delete manifest holding an applied vector rewritten with that vector DELETED and the
 *   others EXISTING;
 * - every other manifest carried over untouched, except manifests with no live entry left from
 *   earlier commits, which drop out of the list;
 * - summary `operation: replace` (the table's rows do not change: the vectors already hid them)
 *   and `errtraq.hard-erase-id`.
 *
 * Row lineage (v3): a kept row keeps its `_row_id` (the file's column when it has one, else the
 * old entry's `first_row_id` plus the row ordinal) and its `_last_updated_sequence_number` (the
 * column when present and non-null, else the old entry's data sequence number); both are written
 * as explicit columns because the new file's own inherited values would be new ones. The new
 * entries still consume row ids at the catalog (`added-rows`), as every added file does.
 *
 * Retry loop as in `delete.ts`: a 409 or an unknown outcome reloads the table, re-probes for the
 * snapshot tagged with the request's id, and rebuilds against the fresh head; a file whose set of
 * live vectors changed meanwhile is rewritten again, one whose vectors did not is reused.
 * Workers-safe.
 */
import type { BlobStore } from "@moriyoshi/errtraq-core";
import { UnsupportedQueryError } from "@moriyoshi/errtraq-core/store";
import type { IcebergRestCatalog } from "../catalog/client.js";
import {
  CatalogCommitConflictError,
  CatalogCommitStateUnknownError,
  type CatalogError,
} from "../catalog/errors.js";
import type {
  IcebergSnapshot,
  Namespace,
  NewSnapshot,
  TableMetadata,
} from "../catalog/types.js";
import {
  type AppendFile,
  assignFirstRowIds,
  entryFor,
  mainSnapshotId,
  newSnapshotId,
  partitionSummaries,
  type TableLayout,
  tableLayout,
} from "./append.js";
import { blobMetadataIO, type LocationMapper } from "./blob-io.js";
import { CommitExhaustedError, type CommitRetryOptions } from "./commit.js";
import type { IntentLog } from "./intents.js";
import {
  FILE_CONTENT,
  MANIFEST_STATUS,
  type ManifestEntry,
  type ManifestFileMeta,
  readManifest,
  readManifestList,
  writeManifest,
  writeManifestList,
} from "./manifest.js";
import { objectNonce } from "./names.js";
import {
  type ArchiveColumns,
  type ArchiveParquetOptions,
  LAST_UPDATED_SEQUENCE_COLUMN,
  type LineageColumns,
  ROW_ID_COLUMN,
  STRING_COLUMNS,
  writeArchiveColumns,
} from "./parquet.js";
import {
  loadDeleted,
  type OpenFile,
  openFile,
  type PlannedFile,
  type ReadContext,
  readGroup,
} from "./read.js";

export const HARD_ERASE_ID_PROPERTY = "errtraq.hard-erase-id";

export interface HardEraseOptions {
  catalog: IcebergRestCatalog;
  namespace: Namespace;
  table: string;
  blobs: BlobStore;
  locations: LocationMapper;
  /** The data files (locations as the manifests name them) an erasure masked rows in. */
  files: readonly string[];
  /** Opaque id the snapshot is tagged with: a repeated request finds it and commits nothing. */
  erasureId: string;
  parquet?: ArchiveParquetOptions | undefined;
  retry?: CommitRetryOptions;
  now?: () => number;
  /** Declares every object before it is uploaded and clears the intents on commit (`intents.ts`). */
  intent?: IntentLog;
}

export interface HardEraseResult {
  snapshotId: string;
  /** The data files the commit replaced, sorted (empty when nothing was left to do). */
  replaced: string[];
  /** The deletion vector files the commit retired, sorted. */
  retiredVectors: string[];
  /** True when nothing was committed by this call (already done, or nothing to rewrite). */
  alreadyCommitted: boolean;
  attempts: number;
}

/** The snapshot tagged with a hard-erase id, if any. */
export function findHardEraseSnapshot(
  metadata: TableMetadata,
  erasureId: string,
): IcebergSnapshot | undefined {
  return (metadata.snapshots ?? []).find(
    (s) => s.summary?.[HARD_ERASE_ID_PROPERTY] === erasureId,
  );
}

interface LiveVector {
  manifest: ManifestFileMeta;
  entry: ManifestEntry;
}

interface Target {
  manifest: ManifestFileMeta;
  entry: ManifestEntry;
  /** The entry's `first_row_id`, explicit or resolved from the manifest; null when unassigned. */
  firstRowId: bigint | null;
  sequence: bigint;
  vectors: LiveVector[];
}

interface Rewritten {
  /** Absent when every row was masked. */
  added?: { entry: ManifestEntry; file: AppendFile };
}

function isVector(entry: ManifestEntry): boolean {
  return (
    entry.dataFile.content === FILE_CONTENT.positionDeletes &&
    entry.dataFile.fileFormat.toLowerCase() === "puffin" &&
    !!entry.dataFile.referencedDataFile
  );
}

function partitionOf(entry: ManifestEntry) {
  const partition: Record<string, number | bigint | string> = {};
  for (const [name, value] of Object.entries(entry.dataFile.partition))
    if (value !== null && value !== undefined)
      partition[name] = value as number | bigint | string;
  return { partition };
}

function minimum(values: bigint[]): bigint {
  return values.reduce((a, b) => (b < a ? b : a));
}

/**
 * The `first_row_id` each data entry of a manifest has: the explicit value, or for an ADDED entry
 * without one the manifest's `first_row_id` plus the record counts of the null-valued ADDED entries
 * before it (spec "Row Lineage"). Null when the manifest assigns nothing.
 */
export function resolveFirstRowIds(
  manifest: ManifestFileMeta,
  entries: readonly ManifestEntry[],
): Map<ManifestEntry, bigint | null> {
  const out = new Map<ManifestEntry, bigint | null>();
  let next = manifest.firstRowId ?? null;
  for (const entry of entries) {
    if (entry.dataFile.content !== FILE_CONTENT.data) continue;
    if (entry.dataFile.firstRowId != null) {
      out.set(entry, entry.dataFile.firstRowId);
    } else if (entry.status === MANIFEST_STATUS.added && next !== null) {
      out.set(entry, next);
      next += entry.dataFile.recordCount;
    } else out.set(entry, null);
  }
  return out;
}

const KEPT_COLUMNS = [
  ...STRING_COLUMNS,
  "timestamp",
  "received_at",
  "tags",
] as const;

/** The rows of one data file without the masked positions, as columns with their lineage. */
async function readKeptRows(
  open: OpenFile,
  target: Target,
  deleted: { has(position: number): boolean },
): Promise<{ data: ArchiveColumns; lineage: LineageColumns } | undefined> {
  const present = new Set(open.metadata.schema.map((s) => s.name));
  const wanted: string[] = KEPT_COLUMNS.filter((name) => present.has(name));
  const hasRowId = present.has(ROW_ID_COLUMN);
  const hasSequence = present.has(LAST_UPDATED_SEQUENCE_COLUMN);
  if (hasRowId) wanted.push(ROW_ID_COLUMN);
  if (hasSequence) wanted.push(LAST_UPDATED_SEQUENCE_COLUMN);
  const strings = Object.fromEntries(
    STRING_COLUMNS.map((name) => [name, [] as Array<string | null>]),
  ) as ArchiveColumns["strings"];
  const timestamp: bigint[] = [];
  const receivedAt: bigint[] = [];
  const tags: unknown[] = [];
  const rowIds: Array<bigint | null> = [];
  const sequences: Array<bigint | null> = [];
  const micros = (value: unknown, name: string): bigint => {
    if (typeof value === "bigint") return value;
    if (value instanceof Date) return BigInt(value.getTime()) * 1000n;
    throw new Error(
      `${target.entry.dataFile.filePath} has no ${name} on a row; cannot rewrite it`,
    );
  };
  const big = (value: unknown): bigint | null =>
    value === null || value === undefined
      ? null
      : BigInt(value as bigint | number);
  for (const [index] of open.metadata.row_groups.entries()) {
    const rows = await readGroup(open, index, wanted);
    const start = open.starts[index] as number;
    for (const [offset, row] of rows.entries()) {
      const position = start + offset;
      if (deleted.has(position)) continue;
      for (const name of STRING_COLUMNS)
        strings[name].push((row[name] as string | null | undefined) ?? null);
      timestamp.push(micros(row.timestamp, "timestamp"));
      receivedAt.push(micros(row.received_at, "received_at"));
      tags.push(row.tags ?? null);
      const ownId = hasRowId ? big(row[ROW_ID_COLUMN]) : null;
      rowIds.push(
        ownId ??
          (target.firstRowId === null
            ? null
            : target.firstRowId + BigInt(position)),
      );
      const ownSequence = hasSequence
        ? big(row[LAST_UPDATED_SEQUENCE_COLUMN])
        : null;
      sequences.push(ownSequence ?? target.sequence);
    }
  }
  if (timestamp.length === 0) return undefined;
  return {
    data: { strings, timestamp, received_at: receivedAt, tags },
    lineage: { rowIds, sequenceNumbers: sequences },
  };
}

function directoryOf(location: string): string {
  const cut = location.lastIndexOf("/");
  return cut < 0 ? location : location.slice(0, cut);
}

export async function hardEraseFiles(
  options: HardEraseOptions,
): Promise<HardEraseResult> {
  const retry = options.retry ?? {};
  const maxAttempts = retry.maxAttempts ?? 6;
  const base = retry.baseDelayMs ?? 50;
  const cap = retry.maxDelayMs ?? 2_000;
  const sleep =
    retry.sleep ??
    ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const random = retry.random ?? Math.random;
  const now = options.now ?? Date.now;
  const io = blobMetadataIO(options.blobs, options.locations);
  const keyOf = (location: string): string => {
    try {
      return options.locations.toKey(location);
    } catch {
      return location;
    }
  };
  const wanted = new Set(options.files.map(keyOf));
  const snapshotId = newSnapshotId();
  let lastError: CatalogError | undefined;
  /** An attempt whose commit may have landed: its files must not be deleted as unused. */
  let unknown = false;
  /** New files already written, by the inputs they were built from (reusable on a retry). */
  const written = new Map<string, Rewritten | null>();
  /** Declared data files that do not exist: never uploaded, or deleted as unused. */
  const gone: string[] = [];

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (attempt > 1) {
      const ceiling = Math.min(cap, base * 2 ** (attempt - 2));
      await sleep(Math.floor(random() * ceiling));
    }
    const metadata = (
      await options.catalog.loadTable(options.namespace, options.table, {
        snapshots: "all",
      })
    ).metadata;
    const done = findHardEraseSnapshot(metadata, options.erasureId);
    const parentId = mainSnapshotId(metadata);
    if (done)
      return {
        snapshotId: String(done["snapshot-id"]),
        replaced: [],
        retiredVectors: [],
        alreadyCommitted: true,
        attempts: attempt,
      };
    const layout = tableLayout(metadata);
    if (layout.formatVersion !== 3)
      throw new UnsupportedQueryError(
        `archive-iceberg: the native committer rewrites Iceberg v3 tables; this table is v${layout.formatVersion}, so the data files of this erasure are still referenced until catalog maintenance rewrites them`,
      );
    const parent =
      parentId === null
        ? undefined
        : metadata.snapshots?.find(
            (s) => String(s["snapshot-id"]) === parentId,
          );
    if (!parent?.["manifest-list"])
      throw new Error("The table has no current snapshot to rewrite");
    const carried = (
      await readManifestList(await io.read(parent["manifest-list"]))
    ).manifests;

    // The live data files named by the request.
    const entriesOf = new Map<ManifestFileMeta, ManifestEntry[]>();
    const targets: Target[] = [];
    for (const manifest of carried) {
      if (manifest.content !== 0) continue;
      const entries = (await readManifest(await io.read(manifest.manifestPath)))
        .entries;
      entriesOf.set(manifest, entries);
      const ids = resolveFirstRowIds(manifest, entries);
      for (const entry of entries)
        if (
          entry.status !== MANIFEST_STATUS.deleted &&
          entry.dataFile.content === FILE_CONTENT.data &&
          wanted.has(keyOf(entry.dataFile.filePath))
        )
          targets.push({
            manifest,
            entry,
            firstRowId: ids.get(entry) ?? null,
            sequence: entry.sequenceNumber ?? manifest.sequenceNumber,
            vectors: [],
          });
    }
    if (targets.length === 0)
      return {
        snapshotId: parentId as string,
        replaced: [],
        retiredVectors: [],
        alreadyCommitted: true,
        attempts: attempt,
      };

    // Their live deletion vectors (a delete file of any other kind cannot be applied here).
    const byPath = new Map(
      targets.map((t) => [keyOf(t.entry.dataFile.filePath), t]),
    );
    for (const manifest of carried) {
      if (manifest.content !== 1) continue;
      const entries = (await readManifest(await io.read(manifest.manifestPath)))
        .entries;
      entriesOf.set(manifest, entries);
      for (const entry of entries) {
        if (entry.status === MANIFEST_STATUS.deleted) continue;
        if (!isVector(entry))
          throw new UnsupportedQueryError(
            `archive-iceberg: the table has a delete file that is not a deletion vector (${entry.dataFile.filePath}); the native committer does not apply those, so it cannot rewrite around them`,
          );
        const target = byPath.get(
          keyOf(entry.dataFile.referencedDataFile as string),
        );
        const sequence = entry.sequenceNumber ?? manifest.sequenceNumber;
        if (target && sequence >= target.sequence)
          target.vectors.push({ manifest, entry });
      }
    }

    // Rewrite each target that has masked rows.
    const ctx: ReadContext = {
      metadata,
      blobs: options.blobs,
      locations: options.locations,
    };
    const replaced: Target[] = [];
    const results = new Map<Target, Rewritten>();
    const used = new Set<string>();
    const signatureOf = (target: Target) =>
      `${target.entry.dataFile.filePath}|${target.vectors
        .map(
          (v) =>
            `${v.entry.dataFile.filePath}@${v.entry.dataFile.contentOffset}`,
        )
        .sort()
        .join(",")}`;
    // Name every file this attempt may write and declare them in one intent, before any upload.
    const paths = new Map<string, string>();
    for (const target of targets) {
      if (target.vectors.length === 0) continue;
      const signature = signatureOf(target);
      if (!written.has(signature))
        paths.set(
          signature,
          `${directoryOf(target.entry.dataFile.filePath)}/${objectNonce(now())}.parquet`,
        );
    }
    if (options.intent && paths.size > 0)
      await options.intent.declare(metadata.location as string, {
        data: [...paths.values()],
      });
    for (const target of targets) {
      if (target.vectors.length === 0) continue;
      const signature = signatureOf(target);
      used.add(signature);
      let result = written.get(signature);
      if (result === undefined) {
        result = await rewriteFile(
          ctx,
          options,
          layout,
          target,
          paths.get(signature) as string,
        );
        written.set(signature, result);
        // a declared name nothing was uploaded under
        if (!result?.added) gone.push(paths.get(signature) as string);
      }
      if (result === null) continue; // no masked row after all: leave the file alone
      replaced.push(target);
      results.set(target, result);
    }
    // Files of an earlier attempt that this one no longer uses hold rows another request has
    // since masked: remove them now rather than leave them to the sweep, unless the earlier
    // commit may have landed with them.
    if (!unknown)
      for (const [signature, result] of written)
        if (!used.has(signature)) {
          for (const file of result?.added ? [result.added.file.path] : []) {
            await options.blobs.delete(options.locations.toKey(file));
            gone.push(file);
          }
          written.delete(signature);
        }
    if (replaced.length === 0)
      return {
        snapshotId: parentId as string,
        replaced: [],
        retiredVectors: [],
        alreadyCommitted: true,
        attempts: attempt,
      };

    if (!metadata.location) throw new Error("Table metadata has no location");
    const location = metadata.location.replace(/\/+$/, "");
    const sequence = (metadata["last-sequence-number"] ?? 0) + 1;
    const sequenceBig = BigInt(sequence);
    /** The manifests and added data files this attempt's list names. */
    const ours: string[] = [];
    const writeManifestFile = async (
      content: "data" | "deletes",
      entries: readonly ManifestEntry[],
    ): Promise<{ path: string; length: bigint }> => {
      const bytes = writeManifest({
        formatVersion: 3,
        content,
        partitionFields: layout.partitionFields,
        schemaJson: layout.schemaJson,
        schemaId: layout.schemaId,
        partitionSpecJson: layout.partitionSpecJson,
        partitionSpecId: layout.specId,
        entries,
      });
      const path = `${location}/metadata/${objectNonce(now())}-m0.avro`;
      await options.intent?.declare(location, { manifests: [path] });
      await io.write(path, bytes);
      ours.push(path);
      return { path, length: BigInt(bytes.byteLength) };
    };

    // The new manifest of ADDED data files.
    const added = [...results.values()].flatMap((r) =>
      r.added ? [r.added] : [],
    );
    const manifests: ManifestFileMeta[] = [];
    if (added.length > 0) {
      const entries = added.map((a) => ({ ...a.entry, snapshotId }));
      const out = await writeManifestFile("data", entries);
      manifests.push({
        manifestPath: out.path,
        manifestLength: out.length,
        partitionSpecId: layout.specId,
        content: 0,
        sequenceNumber: sequenceBig,
        minSequenceNumber: sequenceBig,
        addedSnapshotId: snapshotId,
        addedFilesCount: entries.length,
        existingFilesCount: 0,
        deletedFilesCount: 0,
        addedRowsCount: entries.reduce(
          (n, e) => n + e.dataFile.recordCount,
          0n,
        ),
        existingRowsCount: 0n,
        deletedRowsCount: 0n,
        partitions: partitionSummaries(
          layout,
          added.map((a) => a.file),
        ),
      });
    }

    const replacedEntries = new Set(replaced.map((t) => t.entry));
    const retiredEntries = new Set(
      replaced.flatMap((t) => t.vectors.map((v) => v.entry)),
    );
    const rewriteManifest = async (
      manifest: ManifestFileMeta,
      retire: ReadonlySet<ManifestEntry>,
    ): Promise<ManifestFileMeta> => {
      if (manifest.partitionSpecId !== layout.specId)
        throw new UnsupportedQueryError(
          "archive-iceberg: a manifest was written under another partition spec",
        );
      const isData = manifest.content === 0;
      const entries = entriesOf.get(manifest) as ManifestEntry[];
      const ids = isData ? resolveFirstRowIds(manifest, entries) : undefined;
      const out: ManifestEntry[] = [];
      const live: ManifestEntry[] = [];
      let deletedRows = 0n;
      let deletedFiles = 0;
      for (const entry of entries) {
        if (entry.status === MANIFEST_STATUS.deleted) continue;
        const resolvedId = ids?.get(entry) ?? null;
        const explicit: ManifestEntry = {
          ...entry,
          snapshotId: entry.snapshotId ?? manifest.addedSnapshotId,
          sequenceNumber: entry.sequenceNumber ?? manifest.sequenceNumber,
          fileSequenceNumber:
            entry.fileSequenceNumber ?? manifest.sequenceNumber,
          dataFile:
            resolvedId === null
              ? entry.dataFile
              : { ...entry.dataFile, firstRowId: resolvedId },
        };
        if (retire.has(entry)) {
          out.push({
            ...explicit,
            status: MANIFEST_STATUS.deleted,
            snapshotId,
          });
          deletedRows += entry.dataFile.recordCount;
          deletedFiles++;
        } else {
          const kept = { ...explicit, status: MANIFEST_STATUS.existing };
          out.push(kept);
          live.push(kept);
        }
      }
      const file = await writeManifestFile(isData ? "data" : "deletes", out);
      return {
        manifestPath: file.path,
        manifestLength: file.length,
        partitionSpecId: layout.specId,
        content: manifest.content,
        sequenceNumber: sequenceBig,
        minSequenceNumber:
          live.length === 0
            ? sequenceBig
            : minimum(live.map((e) => e.sequenceNumber as bigint)),
        addedSnapshotId: snapshotId,
        addedFilesCount: 0,
        existingFilesCount: live.length,
        deletedFilesCount: deletedFiles,
        addedRowsCount: 0n,
        existingRowsCount: live.reduce(
          (n, e) => n + e.dataFile.recordCount,
          0n,
        ),
        deletedRowsCount: deletedRows,
        partitions: partitionSummaries(layout, out.map(partitionOf)),
      };
    };
    for (const manifest of carried) {
      const entries = entriesOf.get(manifest) ?? [];
      const touched = entries.some(
        (e) => replacedEntries.has(e) || retiredEntries.has(e),
      );
      if (touched) {
        manifests.push(
          await rewriteManifest(
            manifest,
            manifest.content === 0 ? replacedEntries : retiredEntries,
          ),
        );
      } else if (
        manifest.addedFilesCount + manifest.existingFilesCount === 0 &&
        entriesOf.has(manifest)
      ) {
        // all of its entries were removed by an earlier commit: it leaves the list now
      } else manifests.push(manifest);
    }

    // Row lineage: the manifests this snapshot writes get their `first_row_id` here.
    const firstRowId = BigInt(String(metadata["next-row-id"] ?? 0));
    const assigned = assignFirstRowIds(
      firstRowId,
      manifests.map((m) => ({
        isAddedDataManifest:
          m.content === 0 && m.addedSnapshotId === snapshotId,
        addedRows: m.addedRowsCount,
        existingRows: m.existingRowsCount,
      })),
    );
    manifests.forEach((m, i) => {
      const id = assigned.firstRowIds[i];
      if (id !== null && id !== undefined) m.firstRowId = id;
    });
    const manifestListPath = `${location}/metadata/snap-${snapshotId}-${objectNonce(now())}.avro`;
    await options.intent?.declare(location, {
      list: {
        path: manifestListPath,
        manifests: ours,
        data: added.map((a) => a.file.path),
      },
    });
    await io.write(
      manifestListPath,
      writeManifestList({
        formatVersion: 3,
        snapshotId,
        parentSnapshotId: BigInt(parentId as string),
        sequenceNumber: sequenceBig,
        firstRowId,
        manifests,
      }),
    );

    const sum = (values: Iterable<bigint>) =>
      [...values].reduce((n, v) => n + v, 0n);
    const summary: NewSnapshot["summary"] = {
      operation: "replace",
      "added-data-files": String(added.length),
      "deleted-data-files": String(replaced.length),
      "added-records": String(
        sum(added.map((a) => a.entry.dataFile.recordCount)),
      ),
      "deleted-records": String(
        sum(replaced.map((t) => t.entry.dataFile.recordCount)),
      ),
      "added-files-size": String(
        sum(added.map((a) => a.entry.dataFile.fileSizeInBytes)),
      ),
      "removed-files-size": String(
        sum(replaced.map((t) => t.entry.dataFile.fileSizeInBytes)),
      ),
      "removed-dvs": String(retiredEntries.size),
      [HARD_ERASE_ID_PROPERTY]: options.erasureId,
    };
    const snapshot: NewSnapshot = {
      "snapshot-id": snapshotId,
      "parent-snapshot-id": parentId,
      "sequence-number": sequence,
      "timestamp-ms": now(),
      "manifest-list": manifestListPath,
      summary,
      "schema-id": layout.schemaId,
      "first-row-id": firstRowId,
      "added-rows": assigned.addedRows,
    };
    try {
      await options.catalog.commit(options.namespace, options.table, {
        requirements: [
          { type: "assert-table-uuid", uuid: metadata["table-uuid"] },
          {
            type: "assert-ref-snapshot-id",
            ref: "main",
            "snapshot-id": parentId,
          },
        ],
        updates: [
          { action: "add-snapshot", snapshot },
          {
            action: "set-snapshot-ref",
            "ref-name": "main",
            type: "branch",
            "snapshot-id": snapshotId,
          },
        ],
      });
      await options.intent?.finish(manifestListPath, gone);
      return {
        snapshotId: String(snapshotId),
        replaced: replaced.map((t) => t.entry.dataFile.filePath).sort(),
        retiredVectors: [
          ...new Set([...retiredEntries].map((e) => e.dataFile.filePath)),
        ].sort(),
        alreadyCommitted: false,
        attempts: attempt,
      };
    } catch (error) {
      if (error instanceof CatalogCommitStateUnknownError) unknown = true;
      if (
        error instanceof CatalogCommitConflictError ||
        error instanceof CatalogCommitStateUnknownError
      ) {
        lastError = error;
        continue;
      }
      throw error;
    }
  }
  throw new CommitExhaustedError(maxAttempts, lastError as CatalogError);
}

/** Read one data file, drop its masked rows, write the replacement (if any row is left). */
async function rewriteFile(
  ctx: ReadContext,
  options: HardEraseOptions,
  layout: TableLayout,
  target: Target,
  path: string,
): Promise<Rewritten | null> {
  const planned: PlannedFile = {
    file: target.entry.dataFile,
    sequence: target.sequence,
    deletes: target.vectors.map((v) => ({
      kind: "vector" as const,
      file: v.entry.dataFile,
    })),
  };
  const deleted = await loadDeleted(ctx, planned);
  if (!deleted || deleted.cardinality === 0) return null;
  const open = await openFile(ctx, planned);
  const kept = await readKeptRows(open, target, deleted);
  if (!kept) return {};
  const old = target.entry.dataFile;
  const parquet = writeArchiveColumns(
    kept.data,
    layout,
    options.parquet,
    kept.lineage,
  );
  await options.blobs.put(options.locations.toKey(path), parquet.bytes, {
    contentType: "application/octet-stream",
    size: parquet.bytes.byteLength,
  });
  const partition: Record<string, number | bigint | string> = {};
  for (const [name, value] of Object.entries(old.partition))
    if (value !== null && value !== undefined)
      partition[name] = value as number | bigint | string;
  const file: AppendFile = {
    path,
    sizeBytes: BigInt(parquet.bytes.byteLength),
    recordCount: parquet.recordCount,
    partition,
    columns: parquet.columns,
    splitOffsets: parquet.splitOffsets,
    sortedByDefaultOrder:
      old.sortOrderId != null && old.sortOrderId === layout.sortOrderId,
  };
  return { added: { entry: entryFor(layout, 0n, file), file } };
}
