/**
 * The deletion-vector commit (M6l1, M6J section 5.1). Given the new row positions per data file it
 * merges each with the file's live deletion vector, writes one Puffin file with one
 * `deletion-vector-v1` blob per touched file, and commits one `delete` snapshot:
 *
 * - a new delete manifest (`content = 1`) with one ADDED entry per merged DV (`referenced_data_file`,
 *   `content_offset` and `content_size_in_bytes` from the Puffin footer, `record_count` the
 *   cardinality of the merged vector, the data file's partition tuple);
 * - every delete manifest holding a superseded DV is rewritten with that entry DELETED and the
 *   others EXISTING (explicit sequence numbers, as the spec requires for non-added entries); a
 *   manifest left without live entries drops out of the list. So at most one DV per data file is
 *   live in the snapshot, and the new DV contains every earlier delete of its file (spec
 *   "Deletion Vectors");
 * - every other manifest is carried over untouched, and the v3 snapshot gets `first-row-id` and
 *   `added-rows = 0` (a delete adds no rows).
 *
 * Retry loop as in `commit.ts`: a 409 or an unknown outcome reloads the table, re-probes for an
 * erasure id's snapshot, and merges again against the fresh head (the DVs may have changed under
 * us); `assert-ref-snapshot-id` keeps a late-applied earlier attempt from applying twice.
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
  mainSnapshotId,
  newSnapshotId,
  partitionSummaries,
  tableLayout,
} from "./append.js";
import {
  blobMetadataIO,
  type LocationMapper,
  readAllBytes,
} from "./blob-io.js";
import { CommitExhaustedError, type CommitRetryOptions } from "./commit.js";
import type { IntentLog } from "./intents.js";
import type { DataFile } from "./manifest.js";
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
  DELETION_VECTOR_V1,
  decodeDeletionVector,
  encodeDeletionVector,
  writePuffin,
} from "./puffin.js";
import { RoaringPositionBitmap } from "./roaring.js";

export const ERASURE_ID_PROPERTY = "errtraq.erasure-id";
export const PROJECT_ID_PROPERTY = "errtraq.project-id";
export const DELETED_ROWS_PROPERTY = "errtraq.deleted-rows";

/** New positions of one data file (the file as its manifest entry describes it). */
export interface DeleteTarget {
  file: DataFile;
  positions: RoaringPositionBitmap;
}

export interface DeleteResult {
  /** Null when there was nothing to delete (no snapshot was written). */
  snapshotId: string | null;
  rowsDeleted: number;
  /** The data files that gained deleted rows, sorted. */
  files: string[];
  /** True when a snapshot with this erasure id already existed. */
  alreadyCommitted: boolean;
  attempts: number;
}

export interface CommitDeletesOptions {
  catalog: IcebergRestCatalog;
  namespace: Namespace;
  table: string;
  blobs: BlobStore;
  locations: LocationMapper;
  targets: readonly DeleteTarget[];
  /** Extra summary properties. Never emails, subject values or selectors. */
  summary?: Record<string, string>;
  /** When set, a snapshot already tagged with it is the result (idempotent retry). */
  erasureId?: string;
  retry?: CommitRetryOptions;
  now?: () => number;
  /** Declares every object before it is uploaded and clears the intents on commit (`intents.ts`). */
  intent?: IntentLog;
}

/** The snapshot tagged with an erasure id, if any. */
export function findErasureSnapshot(
  metadata: TableMetadata,
  erasureId: string,
): IcebergSnapshot | undefined {
  return (metadata.snapshots ?? []).find(
    (s) => s.summary?.[ERASURE_ID_PROPERTY] === erasureId,
  );
}

/**
 * What a snapshot tagged with an erasure id did, read back from its summary and the delete
 * manifest it added (the data files of its ADDED deletion vectors).
 */
export async function erasureResultOf(
  snapshot: IcebergSnapshot,
  blobs: BlobStore,
  locations: LocationMapper,
): Promise<{ snapshotId: string; rowsDeleted: number; files: string[] }> {
  const id = String(snapshot["snapshot-id"]);
  const rowsDeleted = Number(snapshot.summary?.[DELETED_ROWS_PROPERTY] ?? 0);
  const files = new Set<string>();
  const listPath = snapshot["manifest-list"];
  if (listPath) {
    const io = blobMetadataIO(blobs, locations);
    const list = await readManifestList(await io.read(listPath));
    for (const manifest of list.manifests) {
      if (manifest.content !== 1 || String(manifest.addedSnapshotId) !== id)
        continue;
      for (const entry of (
        await readManifest(await io.read(manifest.manifestPath))
      ).entries)
        if (
          entry.status === MANIFEST_STATUS.added &&
          entry.dataFile.referencedDataFile
        )
          files.add(entry.dataFile.referencedDataFile);
    }
  }
  return { snapshotId: id, rowsDeleted, files: [...files].sort() };
}

interface LiveVector {
  manifest: ManifestFileMeta;
  entry: ManifestEntry;
}

interface Merged {
  target: DeleteTarget;
  merged: RoaringPositionBitmap;
  superseded: LiveVector[];
  added: number;
}

function isVector(entry: ManifestEntry): boolean {
  return (
    entry.dataFile.content === FILE_CONTENT.positionDeletes &&
    entry.dataFile.fileFormat.toLowerCase() === "puffin" &&
    !!entry.dataFile.referencedDataFile
  );
}

function partitionOf(file: DataFile) {
  const partition: Record<string, number | bigint | string> = {};
  for (const [name, value] of Object.entries(file.partition))
    if (value !== null && value !== undefined)
      partition[name] = value as number | bigint | string;
  return { partition };
}

function minimum(values: bigint[]): bigint {
  return values.reduce((a, b) => (b < a ? b : a));
}

export async function commitDeletes(
  options: CommitDeletesOptions,
): Promise<DeleteResult> {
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
  const snapshotId = newSnapshotId();
  let lastError: CatalogError | undefined;
  /** An attempt whose outcome was unknown: what it would have deleted. */
  let unknown: { rowsDeleted: number; files: string[] } | undefined;
  /** The Puffin file of the previous attempt, reusable while its inputs are unchanged. */
  let written:
    | {
        signature: string;
        path: string;
        size: bigint;
        blobs: Array<{ offset: number; length: number }>;
      }
    | undefined;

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
    if (options.erasureId !== undefined) {
      const existing = findErasureSnapshot(metadata, options.erasureId);
      if (existing)
        return {
          ...(await erasureResultOf(
            existing,
            options.blobs,
            options.locations,
          )),
          alreadyCommitted: true,
          attempts: attempt,
        };
    }
    const layout = tableLayout(metadata);
    if (layout.formatVersion !== 3)
      throw new UnsupportedQueryError(
        "archive-iceberg: the native committer writes deletion vectors, which need an Iceberg v3 table",
      );
    const parentId = mainSnapshotId(metadata);
    const parent =
      parentId === null
        ? undefined
        : metadata.snapshots?.find(
            (s) => String(s["snapshot-id"]) === parentId,
          );
    if (!parent?.["manifest-list"])
      throw new Error("The table has no current snapshot to delete from");
    const carried = (
      await readManifestList(await io.read(parent["manifest-list"]))
    ).manifests;

    // The live deletion vectors, by data file.
    const entriesOf = new Map<ManifestFileMeta, ManifestEntry[]>();
    const vectors = new Map<string, LiveVector[]>();
    for (const manifest of carried) {
      if (manifest.content !== 1) continue;
      const entries = (await readManifest(await io.read(manifest.manifestPath)))
        .entries;
      entriesOf.set(manifest, entries);
      for (const entry of entries) {
        if (entry.status === MANIFEST_STATUS.deleted || !isVector(entry))
          continue;
        const key = entry.dataFile.referencedDataFile as string;
        const list = vectors.get(key) ?? [];
        list.push({ manifest, entry });
        vectors.set(key, list);
      }
    }

    // Merge: the new positions, plus every live vector of the file.
    const merges: Merged[] = [];
    for (const target of options.targets) {
      const live = vectors.get(target.file.filePath) ?? [];
      const existing = new RoaringPositionBitmap();
      for (const { entry } of live) {
        const file = entry.dataFile;
        if (file.contentOffset == null || file.contentSizeInBytes == null)
          throw new Error(`Deletion vector ${file.filePath} has no blob range`);
        const body = await options.blobs.get(
          options.locations.toKey(file.filePath),
          {
            range: {
              offset: Number(file.contentOffset),
              length: Number(file.contentSizeInBytes),
            },
          },
        );
        if (!body) throw new Error(`Missing object ${file.filePath}`);
        existing.orWith(decodeDeletionVector(await readAllBytes(body)));
      }
      const merged = new RoaringPositionBitmap();
      merged.orWith(existing);
      merged.orWith(target.positions);
      const added = merged.cardinality - existing.cardinality;
      if (added === 0) continue;
      merges.push({ target, merged, superseded: live, added });
    }
    const rowsDeleted = merges.reduce((n, m) => n + m.added, 0);
    const files = merges.map((m) => m.target.file.filePath).sort();
    if (merges.length === 0) {
      // Nothing left to change: either another writer got there first (a definite 409 before),
      // or an earlier attempt of ours was applied after all.
      return {
        snapshotId: unknown ? parentId : null,
        rowsDeleted: unknown?.rowsDeleted ?? 0,
        files: unknown?.files ?? [],
        alreadyCommitted: false,
        attempts: attempt,
      };
    }

    if (!metadata.location) throw new Error("Table metadata has no location");
    const location = metadata.location.replace(/\/+$/, "");
    const dir = (name: string) => `${location}/${name}`;
    const sequence = (metadata["last-sequence-number"] ?? 0) + 1;
    const sequenceBig = BigInt(sequence);

    const signature = merges
      .map(
        (m) =>
          `${m.target.file.filePath}|${m.merged.cardinality}|${m.superseded
            .map(
              (s) =>
                `${s.entry.dataFile.filePath}@${s.entry.dataFile.contentOffset}`,
            )
            .join(",")}`,
      )
      .join(";");
    if (!written || written.signature !== signature) {
      const puffin = writePuffin(
        merges.map((m) => ({
          type: DELETION_VECTOR_V1,
          data: encodeDeletionVector(m.merged),
          properties: {
            "referenced-data-file": m.target.file.filePath,
            cardinality: String(m.merged.cardinality),
          },
        })),
        { "created-by": "errtraq" },
      );
      const path = `${dir("data")}/${objectNonce(now())}.puffin`;
      await options.intent?.declare(location, { data: [path] });
      await io.write(path, puffin.bytes);
      written = {
        signature,
        path,
        size: BigInt(puffin.bytes.byteLength),
        blobs: puffin.metadata.blobs.map((b) => ({
          offset: b.offset,
          length: b.length,
        })),
      };
    }
    const puff = written;

    const addedEntries: ManifestEntry[] = merges.map((m, i) => ({
      status: MANIFEST_STATUS.added,
      snapshotId,
      sequenceNumber: null,
      fileSequenceNumber: null,
      dataFile: {
        content: FILE_CONTENT.positionDeletes,
        filePath: puff.path,
        fileFormat: "puffin",
        partition: m.target.file.partition,
        recordCount: BigInt(m.merged.cardinality),
        fileSizeInBytes: puff.size,
        referencedDataFile: m.target.file.filePath,
        contentOffset: BigInt((puff.blobs[i] as { offset: number }).offset),
        contentSizeInBytes: BigInt(
          (puff.blobs[i] as { length: number }).length,
        ),
      },
    }));
    /** The manifests this attempt writes (the list names them). */
    const ours: string[] = [];
    const writeDeleteManifest = async (
      entries: readonly ManifestEntry[],
    ): Promise<{ path: string; length: bigint }> => {
      const bytes = writeManifest({
        formatVersion: 3,
        content: "deletes",
        partitionFields: layout.partitionFields,
        schemaJson: layout.schemaJson,
        schemaId: layout.schemaId,
        partitionSpecJson: layout.partitionSpecJson,
        partitionSpecId: layout.specId,
        entries,
      });
      const path = `${dir("metadata")}/${objectNonce(now())}-m0.avro`;
      await options.intent?.declare(location, { manifests: [path] });
      await io.write(path, bytes);
      ours.push(path);
      return { path, length: BigInt(bytes.byteLength) };
    };
    const added = await writeDeleteManifest(addedEntries);
    const addedManifest: ManifestFileMeta = {
      manifestPath: added.path,
      manifestLength: added.length,
      partitionSpecId: layout.specId,
      content: 1,
      sequenceNumber: sequenceBig,
      minSequenceNumber: sequenceBig,
      addedSnapshotId: snapshotId,
      addedFilesCount: addedEntries.length,
      existingFilesCount: 0,
      deletedFilesCount: 0,
      addedRowsCount: addedEntries.reduce(
        (n, e) => n + e.dataFile.recordCount,
        0n,
      ),
      existingRowsCount: 0n,
      deletedRowsCount: 0n,
      partitions: partitionSummaries(
        layout,
        addedEntries.map((e) => partitionOf(e.dataFile)),
      ),
    };

    // Rewrite the delete manifests that hold a superseded vector.
    const supersededEntries = new Set(
      merges.flatMap((m) => m.superseded.map((s) => s.entry)),
    );
    const manifests: ManifestFileMeta[] = [addedManifest];
    for (const manifest of carried) {
      const entries = entriesOf.get(manifest) ?? [];
      if (!entries.some((e) => supersededEntries.has(e))) {
        manifests.push(manifest);
        continue;
      }
      if (manifest.partitionSpecId !== layout.specId)
        throw new UnsupportedQueryError(
          "archive-iceberg: a delete manifest was written under another partition spec",
        );
      const rewritten: ManifestEntry[] = [];
      const live: ManifestEntry[] = [];
      let deletedRows = 0n;
      let deletedFiles = 0;
      for (const entry of entries) {
        if (entry.status === MANIFEST_STATUS.deleted) continue;
        const explicit: ManifestEntry = {
          ...entry,
          snapshotId: entry.snapshotId ?? manifest.addedSnapshotId,
          sequenceNumber: entry.sequenceNumber ?? manifest.sequenceNumber,
          fileSequenceNumber:
            entry.fileSequenceNumber ?? manifest.sequenceNumber,
        };
        if (supersededEntries.has(entry)) {
          rewritten.push({
            ...explicit,
            status: MANIFEST_STATUS.deleted,
            snapshotId,
          });
          deletedRows += entry.dataFile.recordCount;
          deletedFiles++;
        } else {
          const kept = { ...explicit, status: MANIFEST_STATUS.existing };
          rewritten.push(kept);
          live.push(kept);
        }
      }
      if (live.length === 0) continue; // nothing live: the manifest leaves the list
      const out = await writeDeleteManifest(rewritten);
      manifests.push({
        manifestPath: out.path,
        manifestLength: out.length,
        partitionSpecId: layout.specId,
        content: 1,
        sequenceNumber: sequenceBig,
        minSequenceNumber: minimum(live.map((e) => e.sequenceNumber as bigint)),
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
        partitions: partitionSummaries(
          layout,
          live.map((e) => partitionOf(e.dataFile)),
        ),
      });
    }

    const firstRowId = BigInt(String(metadata["next-row-id"] ?? 0));
    const manifestListPath = `${dir("metadata")}/snap-${snapshotId}-${objectNonce(now())}.avro`;
    await options.intent?.declare(location, {
      list: { path: manifestListPath, manifests: ours, data: [puff.path] },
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
    const summary: NewSnapshot["summary"] = {
      operation: "delete",
      "added-delete-files": "1",
      "added-dvs": String(merges.length),
      "added-position-deletes": String(rowsDeleted),
      ...(supersededEntries.size > 0
        ? { "removed-dvs": String(supersededEntries.size) }
        : {}),
      [DELETED_ROWS_PROPERTY]: String(rowsDeleted),
      ...options.summary,
      ...(options.erasureId === undefined
        ? {}
        : { [ERASURE_ID_PROPERTY]: options.erasureId }),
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
      "added-rows": 0,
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
      await options.intent?.finish(manifestListPath);
      return {
        snapshotId: String(snapshotId),
        rowsDeleted,
        files,
        alreadyCommitted: false,
        attempts: attempt,
      };
    } catch (error) {
      if (error instanceof CatalogCommitStateUnknownError)
        unknown = { rowsDeleted, files };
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
