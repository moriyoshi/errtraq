/**
 * The native `ArchiveStore` (M6k3): the Workers-safe write path of the Iceberg archive. Rows are
 * split by UTC day (one `received_at_day` partition per file), each slice is written as one sorted
 * Parquet file through the `BlobStore` port (R2 binding in production, S3 in the emulator lane),
 * and one snapshot commits all of them through the REST catalog, tagged `errtraq.batch-id`.
 * `hasBatch` and `batchEventIds` read the tagged snapshot's manifest. Workers-safe.
 *
 * The read path (`query`, `getEvent`, M6k4) is in `read.ts`. Deletes (`deleteWhere`,
 * `deleteOlderThan`, `deleteProject`, M6l1) write deletion vectors (`delete.ts`); `hardErase`
 * (M6l2) rewrites the masked files and retires the vectors (`rewrite.ts`); `expireSnapshots`
 * removes old snapshots and the objects only they reached (`expire.ts`).
 */
import type {
  ArchiveRow,
  ArchiveStore,
  BatchLimits,
  BlobStore,
  Day,
  EventId,
  EventPage,
  EventQuery,
  ProjectId,
  StoredEvent,
  Timestamp,
} from "@moriyoshi/errtraq-core";
import { DEFAULT_SNAPSHOT_EXPIRY_DAYS } from "@moriyoshi/errtraq-core";
import {
  archiveRow,
  UnsupportedQueryError,
} from "@moriyoshi/errtraq-core/store";
import { parquetReadObjects } from "hyparquet/src/index.js";
import type { IcebergRestCatalog } from "../catalog/client.js";
import { CatalogNotFoundError } from "../catalog/errors.js";
import type { Namespace, TableMetadata } from "../catalog/types.js";
import {
  type AppendFile,
  dayOfMicros,
  metadataDir,
  type TableLayout,
  tableLayout,
} from "./append.js";
import {
  collectBatchFiles,
  columnBoundsExclude,
  dayNumber,
  dayWindow,
} from "./batch-probe.js";
import {
  blobAsyncBuffer,
  blobMetadataIO,
  type LocationMapper,
  readAllBytes,
} from "./blob-io.js";
import {
  appendBatch,
  type CommitRetryOptions,
  findBatchSnapshot,
} from "./commit.js";
import { ensureArchiveTable } from "./create.js";
import {
  commitDeletes,
  erasureResultOf,
  findErasureSnapshot,
  PROJECT_ID_PROPERTY,
} from "./delete.js";
import { type DeleteSelector, scanMatches } from "./delete-scan.js";
import { expireOldSnapshots } from "./expire.js";
import {
  DEFAULT_MAX_INTENTS,
  type IntentLog,
  type IntentSweepResult,
  openIntentLog,
  readFullSweepAt,
  sweepIntents,
  viewIntents,
  writeFullSweepAt,
} from "./intents.js";
import { nonceTimestamp, objectNonce } from "./names.js";
import {
  type ArchiveParquetOptions,
  compareArchiveRows,
  timestampMicros,
  writeArchiveParquet,
} from "./parquet.js";
import { type ReadTrace, readEvent, readPage } from "./read.js";
import { ReadCache } from "./read-cache.js";
import { hardEraseFiles } from "./rewrite.js";
import {
  DEFAULT_SWEEP_GRACE_MS,
  type SweepResult,
  sweepOrphans,
} from "./sweep.js";
import { scanTableForSubject } from "./verify.js";

/**
 * The batch bound for a Workers isolate (128 MB, shared by concurrent invocations). The batch is
 * alive as event objects (about 3 to 4 times their JSON size), archive rows, column arrays, one
 * row group of page buffers and the compressed file at once. Measured (M6k3): a 16 MiB batch needs
 * an old-space heap above 48 MB just to hold its events and about 64 MB to write them, and a
 * 32 MiB batch does not fit in 96 MB; an 8 MiB batch fits in 32 MB, which leaves room for
 * concurrent invocations. Estimated bytes follow `estimateEventBytes` (JSON plus 256 per row).
 */
export const WORKERS_BATCH_LIMITS: Readonly<BatchLimits> = {
  maxRows: 10_000,
  maxBytes: 8 * 1024 * 1024,
};

export class BatchTooLargeError extends Error {
  override name = "BatchTooLargeError";
}

export interface NativeArchiveStoreOptions {
  catalog: IcebergRestCatalog;
  namespace: Namespace;
  /** Defaults to `events`. */
  table?: string;
  /** Scoped to the warehouse bucket; the table's data and metadata live under its location. */
  blobs: BlobStore;
  locations: LocationMapper;
  /**
   * Used by `ensureTable`; default and only supported value 3. The native store writes Iceberg v3
   * only (deletion vectors, `replace` rewrites); a v2 request is refused at construction.
   */
  formatVersion?: 3;
  /** Warehouse-relative location for a table `ensureTable` creates (the catalog chooses by default). */
  tableLocation?: string;
  /** False: create the table without the metrics properties (see `archiveTableRequest`). */
  metricsProperties?: boolean;
  /** `append` rejects larger batches (see `WORKERS_BATCH_LIMITS`); callers select prefixes with it. */
  batchLimits?: BatchLimits;
  /** Rows per Parquet file; a day with more rows is split into several files. Default `maxRows`. */
  fileRows?: number;
  parquet?: ArchiveParquetOptions;
  retry?: CommitRetryOptions;
  /**
   * `expireSnapshots` removes an unreferenced object nothing dropped only when its name says it is
   * at least this old (an upload whose commit has not landed yet looks the same). Must exceed the
   * archive lease timeout plus margin. Default 60 minutes.
   */
  orphanGraceMs?: number;
  /**
   * The snapshot retention of the table's expiry in days (default `DEFAULT_SNAPSHOT_EXPIRY_DAYS`).
   * The intent sweep never decides an operation older than this minus a day (`intents.ts`).
   */
  snapshotRetentionDays?: number;
  /** The listing sweep runs at most this often (default 24 hours; `sweepOrphans` below). */
  fullSweepIntervalMs?: number;
  /** Told of what an operator should see (over-age and unreadable intents); default `console.warn`. */
  onAlert?: (message: string, fields: Record<string, unknown>) => void;
  now?: () => number;
  /** Told of every object the read path reads (manifests, footers, row groups); for tests. */
  trace?: ReadTrace;
  /**
   * Share the immutable objects `query` and `getEvent` read (manifest lists, manifests, data
   * files, deletion vectors) across lookups, bounded by bytes and age (`read-cache.ts`); the table
   * head is still loaded for every lookup. Absent: every lookup reads them again.
   */
  readCache?: { maxBytes: number; ttlMs: number };
  /**
   * `hardErase` rejects a request naming more data files than this. Keep it equal to the core
   * `ErasureWorker` chunk size (default 50), which splits a larger erasure into calls this size.
   */
  maxFilesPerCall?: number;
}

/** Equal to the core `ErasureWorker` default chunk size; change both together. */
export const DEFAULT_MAX_FILES_PER_CALL = 50;

const encoder = new TextEncoder();
const ROW_OVERHEAD_BYTES = 256;

function rowBytes(row: ArchiveRow): number {
  return encoder.encode(row.event).length + ROW_OVERHEAD_BYTES;
}

const DAY_MS = 86_400_000;

/** The sweep's result: the listing sweep's counters (zero when it did not run) plus the intents'. */
export interface StoreSweepResult extends SweepResult {
  /** What the intent sweep did; `deleted` above includes its keys. */
  intents: IntentSweepResult;
  /** Whether the listing sweep ran in this call. */
  fullSweep: boolean;
}

export class NativeArchiveStore implements ArchiveStore {
  readonly capabilities: ArchiveStore["capabilities"];
  readonly batchLimits: BatchLimits;
  private readonly table: string;
  private readonly now: () => number;
  private readonly cache: ReadCache | undefined;

  constructor(private readonly options: NativeArchiveStoreOptions) {
    if (options.formatVersion !== undefined && options.formatVersion !== 3)
      throw new Error(
        `archive-iceberg native store: Iceberg format version ${String(options.formatVersion)} is not supported; the native store writes v3 tables only (deletion vectors)`,
      );
    this.table = options.table ?? "events";
    this.batchLimits = options.batchLimits ?? { ...WORKERS_BATCH_LIMITS };
    this.now = options.now ?? Date.now;
    this.cache =
      options.readCache &&
      new ReadCache({ ...options.readCache, now: this.now });
    this.capabilities = {
      rowDelete: "deletion-vector",
    };
  }

  private get io() {
    return blobMetadataIO(this.options.blobs, this.options.locations);
  }

  /** Create the namespace and table when absent (explicit field ids); returns whether it did. */
  async ensureTable(): Promise<{ created: boolean }> {
    const exists = await this.options.catalog
      .loadTable(this.options.namespace, this.table, { snapshots: "refs" })
      .then(
        () => true,
        (error: unknown) => {
          if (error instanceof CatalogNotFoundError) return false;
          throw error;
        },
      );
    if (exists) return { created: false };
    await ensureArchiveTable(this.options.catalog, this.options.namespace, {
      table: this.table,
      ...(this.options.formatVersion
        ? { formatVersion: this.options.formatVersion }
        : {}),
      ...(this.options.tableLocation
        ? { location: this.options.tableLocation }
        : {}),
      ...(this.options.metricsProperties === false
        ? { metricsProperties: false }
        : {}),
    });
    return { created: true };
  }

  private async load(): Promise<TableMetadata> {
    return (
      await this.options.catalog.loadTable(this.options.namespace, this.table, {
        snapshots: "all",
      })
    ).metadata;
  }

  async append(batch: {
    batchId: string;
    dayRange: [Day, Day];
    rows: StoredEvent[];
  }): Promise<{ snapshotId: string; rowCount: number }> {
    const { batchId, rows } = batch;
    if (!batchId) throw new Error("Missing batch id");
    if (rows.length === 0) throw new Error("Empty batch");
    const window = dayWindow(batch.dayRange);
    if (rows.length > this.batchLimits.maxRows)
      throw new BatchTooLargeError(
        `Batch of ${rows.length} rows exceeds ${this.batchLimits.maxRows}`,
      );
    const archive = rows.map((event) => archiveRow(batchId, event));
    for (const row of archive) {
      const day = dayNumber(row.received_at.slice(0, 10));
      if (day < window.from || day > window.to)
        throw new Error(
          `Event ${row.event_id} was received on ${row.received_at.slice(0, 10)}, outside the batch day range`,
        );
    }
    const bytes = archive.reduce((sum, row) => sum + rowBytes(row), 0);
    if (rows.length > 1 && bytes > this.batchLimits.maxBytes)
      throw new BatchTooLargeError(
        `Batch of about ${bytes} bytes exceeds ${this.batchLimits.maxBytes}`,
      );
    const metadata = await this.load();
    // A repeated or concurrent append of the same batch writes nothing.
    const existing = findBatchSnapshot(metadata, batchId);
    if (existing)
      return {
        snapshotId: existing.snapshotId,
        rowCount: Number(existing.rowCount ?? BigInt(rows.length)),
      };
    const layout = tableLayout(metadata);
    const intent = this.openIntent();
    const { files, manifestPath } = await this.writeFiles(
      metadata,
      layout,
      archive,
      intent,
    );
    const result = await appendBatch({
      catalog: this.options.catalog,
      namespace: this.options.namespace,
      table: this.table,
      io: this.io,
      batchId,
      files,
      intent,
      manifestPath,
      ...(this.options.retry ? { retry: this.options.retry } : {}),
      ...(this.options.now ? { now: this.options.now } : {}),
    });
    return { snapshotId: result.snapshotId, rowCount: Number(result.rowCount) };
  }

  private openIntent(): IntentLog {
    return openIntentLog({
      blobs: this.options.blobs,
      locations: this.options.locations,
      now: this.now,
    });
  }

  /**
   * One sorted Parquet file per (UTC day, `fileRows` slice), each under a nonce name. Every name
   * (and the manifest's) is declared in one intent before the first upload.
   */
  private async writeFiles(
    metadata: TableMetadata,
    layout: TableLayout,
    rows: readonly ArchiveRow[],
    intent: IntentLog,
  ): Promise<{ files: AppendFile[]; manifestPath: string }> {
    const dayField = layout.specFields.find((f) => f.transform === "day");
    if (!dayField)
      throw new Error("The table is not partitioned by a day field");
    const source = [...layout.columns.entries()].find(
      ([, column]) => column.id === dayField.sourceId,
    )?.[0];
    if (source !== "received_at")
      throw new Error("The day partition is not on received_at");
    if (!metadata.location) throw new Error("Table metadata has no location");
    const base = metadata.location.replace(/\/+$/, "");
    const byDay = new Map<string, ArchiveRow[]>();
    for (const row of rows) {
      const day = row.received_at.slice(0, 10);
      const group = byDay.get(day);
      if (group) group.push(row);
      else byDay.set(day, [row]);
    }
    const fileRows = this.options.fileRows ?? this.batchLimits.maxRows;
    const files: AppendFile[] = [];
    const plan: Array<{
      dayValue: number;
      slice: ArchiveRow[];
      path: string;
    }> = [];
    for (const [day, group] of [...byDay.entries()].sort(([a], [b]) =>
      a < b ? -1 : 1,
    )) {
      const dayValue = dayOfMicros(timestampMicros(`${day}T00:00:00.000Z`));
      group.sort(compareArchiveRows);
      for (let offset = 0; offset < group.length; offset += fileRows)
        plan.push({
          dayValue,
          slice: group.slice(offset, offset + fileRows),
          path: `${base}/data/${dayField.name}=${day}/${objectNonce(this.now())}.parquet`,
        });
    }
    const manifestPath = `${metadataDir(metadata)}/${objectNonce(this.now())}-m0.avro`;
    await intent.declare(base, {
      data: plan.map((p) => p.path),
      manifests: [manifestPath],
    });
    for (const { dayValue, slice, path } of plan) {
      const written = writeArchiveParquet(slice, layout, this.options.parquet);
      await this.options.blobs.put(
        this.options.locations.toKey(path),
        written.bytes,
        {
          contentType: "application/octet-stream",
          size: written.bytes.byteLength,
        },
      );
      files.push({
        path,
        sizeBytes: BigInt(written.bytes.byteLength),
        recordCount: written.recordCount,
        partition: { [dayField.name]: dayValue },
        columns: written.columns,
        splitOffsets: written.splitOffsets,
        sortedByDefaultOrder: written.sortedByDefaultOrder,
      });
    }
    return { files, manifestPath };
  }

  async hasBatch(batchId: string, dayRange: [Day, Day]): Promise<boolean> {
    const window = dayWindow(dayRange);
    const metadata = await this.load();
    const found = await collectBatchFiles({
      metadata,
      io: this.io,
      batchId,
      window,
    });
    if (found.via === "summary") return found.files.length > 0;
    for (const file of found.files) {
      const rows = await this.readColumns(file.filePath, ["archive_batch"]);
      if (rows.some((row) => row.archive_batch === batchId)) return true;
    }
    return false;
  }

  async batchEventIds(
    projectId: ProjectId,
    batchId: string,
    dayRange: [Day, Day],
  ): Promise<EventId[]> {
    const window = dayWindow(dayRange);
    const metadata = await this.load();
    const found = await collectBatchFiles({
      metadata,
      io: this.io,
      batchId,
      window,
    });
    const projectColumn = tableLayout(metadata).columns.get("project_id")?.id;
    const ids: EventId[] = [];
    const seen = new Set<string>();
    for (const file of found.files) {
      if (columnBoundsExclude(file, projectColumn, projectId)) continue;
      const rows = await this.readColumns(
        file.filePath,
        found.via === "scan"
          ? ["project_id", "event_id", "archive_batch"]
          : ["project_id", "event_id"],
      );
      for (const row of rows) {
        if (row.project_id !== projectId) continue;
        if (found.via === "scan" && row.archive_batch !== batchId) continue;
        const id = String(row.event_id);
        if (seen.has(id)) continue;
        seen.add(id);
        ids.push(id as EventId);
      }
    }
    return ids;
  }

  private async readColumns(
    location: string,
    columns: string[],
  ): Promise<Array<Record<string, unknown>>> {
    const file = await blobAsyncBuffer(
      this.options.blobs,
      this.options.locations.toKey(location),
    );
    return (await parquetReadObjects({ file, columns })) as Array<
      Record<string, unknown>
    >;
  }

  /**
   * Delete the objects of attempts that never committed. The caller holds the project's archive
   * lease and passes a grace longer than the lease timeout.
   *
   * Every call first resolves the operations that left intent records (`intents.ts`), at most
   * `maxIntents` of them, oldest first, reading nothing but the intent prefix and the loaded table
   * metadata. The listing sweep (`sweep.ts`, cost grows with the table) runs on top of that at
   * most once per `fullSweepIntervalMs` (24 hours), or when `fullSweep: "force"`; `"skip"` never.
   * It skips the objects of live intents and, when it completes, clears the intents of old
   * operations it has resolved.
   */
  async sweepOrphans(
    options: {
      graceMs?: number;
      maxDeletes?: number;
      maxIntents?: number;
      fullSweep?: "auto" | "force" | "skip";
    } = {},
  ): Promise<StoreSweepResult> {
    const { blobs, locations } = this.options;
    const metadata = await this.load();
    if (!metadata.location) throw new Error("Table metadata has no location");
    const graceMs = options.graceMs ?? DEFAULT_SWEEP_GRACE_MS;
    const now = this.now();
    const intents = await sweepIntents({
      blobs,
      locations,
      metadata,
      graceMs,
      retentionMs:
        (this.options.snapshotRetentionDays ?? DEFAULT_SNAPSHOT_EXPIRY_DAYS) *
        86_400_000,
      maxIntents: options.maxIntents ?? DEFAULT_MAX_INTENTS,
      now: this.now,
    });
    this.alert(intents);
    const mode = options.fullSweep ?? "auto";
    const last =
      mode === "auto"
        ? await readFullSweepAt(blobs, locations, metadata.location)
        : undefined;
    const due =
      mode === "force" ||
      (mode === "auto" &&
        (last === undefined ||
          now - last >= (this.options.fullSweepIntervalMs ?? DAY_MS)));
    if (!due)
      return {
        scanned: 0,
        candidates: 0,
        deleted: intents.deleted,
        intents,
        fullSweep: false,
      };
    const view = await viewIntents({
      blobs,
      locations,
      tableLocation: metadata.location,
      graceMs,
      now,
    });
    const watch = new Set(view.old.flatMap((op) => op.keys));
    const full = await sweepOrphans({
      blobs,
      locations,
      metadata,
      now: this.now,
      graceMs,
      skipKeys: view.live,
      watch,
      ...(options.maxDeletes === undefined
        ? {}
        : { maxDeletes: options.maxDeletes }),
    });
    if (!full.truncated) {
      // What is left of an old operation's objects is reachable (it is past the grace and the
      // sweep kept it), or younger than the grace: only the latter keeps its intents.
      const remaining = [...(full.seen ?? [])].filter(
        (key) => (nonceTimestamp(key) ?? 0) > now - graceMs,
      );
      const blocked = new Set(remaining);
      for (const op of view.old) {
        if (op.keys.some((key) => blocked.has(key))) continue;
        for (const key of op.intentKeys) await blobs.delete(key);
      }
    }
    await writeFullSweepAt(blobs, locations, metadata.location, now);
    return {
      scanned: full.scanned,
      candidates: full.candidates,
      deleted: [...intents.deleted, ...full.deleted],
      intents,
      fullSweep: true,
    };
  }

  private alert(result: IntentSweepResult): void {
    const report =
      this.options.onAlert ??
      ((message, fields) => console.warn(message, JSON.stringify(fields)));
    if (result.expired.length)
      report(
        "archive-iceberg: intents older than the snapshot retention window were left alone",
        { operations: result.expired },
      );
    if (result.undecided.length)
      report(
        "archive-iceberg: intents left undecided because a snapshot expiry may have removed their commit witness",
        { operations: result.undecided },
      );
    if (result.corrupt.length)
      report(
        "archive-iceberg: unreadable or foreign intent records left alone",
        {
          keys: result.corrupt.slice(0, 20),
        },
      );
    if (result.failed.length)
      report("archive-iceberg: intent sweep failed for operations", {
        operations: result.failed,
      });
  }

  /** The table as the read path needs it: the refs' snapshots only, current as of the call. */
  private async loadHead(): Promise<TableMetadata> {
    return (
      await this.options.catalog.loadTable(this.options.namespace, this.table, {
        snapshots: "refs",
      })
    ).metadata;
  }

  async query(query: EventQuery): Promise<EventPage> {
    return readPage(await this.readContext(), query);
  }

  async getEvent(
    projectId: ProjectId,
    eventId: EventId,
    hintTs?: Timestamp,
  ): Promise<StoredEvent | null> {
    return readEvent(await this.readContext(), projectId, eventId, hintTs);
  }

  private async readContext() {
    return {
      metadata: await this.loadHead(),
      cache: this.cache,
      blobs: this.options.blobs,
      locations: this.options.locations,
      trace: this.options.trace,
    };
  }
  /**
   * Logical erasure through deletion vectors (M6l1). Idempotent per erasure id, and the id's first
   * result survives snapshot expiry: three layers, cheapest first. (1) The result record, a small
   * JSON object at `<table location>/errtraq/erasures/<id>.json` (outside `data/` and `metadata/`,
   * so neither the orphan sweep nor snapshot expiry touches it, and nothing in it names a subject:
   * opaque id, snapshot id, count, data file paths). (2) The snapshot tagged `errtraq.erasure-id`,
   * which answers a retry after a crash between the commit and the record, or a commit whose
   * outcome was unknown. (3) The selector itself: after both are gone it matches nothing new.
   */
  async deleteWhere(
    request: Parameters<ArchiveStore["deleteWhere"]>[0],
  ): Promise<{
    snapshotId: string | null;
    rowsDeleted: number;
    files: string[];
  }> {
    const metadata = await this.load();
    const recordKey = this.erasureRecordKey(metadata, request.erasureId);
    const recorded = await this.readErasureRecord(recordKey);
    if (recorded) return recorded;
    this.assertDeletable(metadata);
    const probed = findErasureSnapshot(metadata, request.erasureId);
    if (probed) {
      const result = await erasureResultOf(
        probed,
        this.options.blobs,
        this.options.locations,
      );
      await this.writeErasureRecord(recordKey, result);
      return result;
    }
    const result = await this.deleteMatching(
      metadata,
      request.projectId,
      request.selector,
      timestampMicros(request.before),
      { erasureId: request.erasureId },
    );
    const outcome = {
      snapshotId: result.snapshotId,
      rowsDeleted: result.rowsDeleted,
      files: result.files,
    };
    await this.writeErasureRecord(recordKey, outcome);
    return outcome;
  }

  async deleteOlderThan(
    projectId: ProjectId,
    cutoff: Timestamp,
  ): Promise<{ rowsDeleted: number }> {
    const metadata = await this.load();
    this.assertDeletable(metadata);
    // Exclusive: a row received exactly at the cutoff survives.
    const { rowsDeleted } = await this.deleteMatching(
      metadata,
      projectId,
      { kind: "project" },
      timestampMicros(cutoff) - 1n,
      {},
    );
    return { rowsDeleted };
  }

  async deleteProject(projectId: ProjectId): Promise<{ rowsDeleted: number }> {
    const metadata = await this.load();
    this.assertDeletable(metadata);
    const { rowsDeleted } = await this.deleteMatching(
      metadata,
      projectId,
      { kind: "project" },
      undefined,
      {},
    );
    return { rowsDeleted };
  }

  /**
   * The native committer writes deletion vectors, which exist on v3 tables only. A v2 table would
   * need position-delete Parquet files, which it does not write: reject, never degrade silently.
   */
  private assertDeletable(metadata: TableMetadata): void {
    if (metadata["format-version"] !== 3)
      throw new UnsupportedQueryError(
        `archive-iceberg native store: row deletes need an Iceberg v3 table (deletion vectors); this table is v${metadata["format-version"]} and the native committer does not write v2 position deletes`,
      );
  }

  private async deleteMatching(
    metadata: TableMetadata,
    projectId: ProjectId,
    selector: DeleteSelector,
    high: bigint | undefined,
    tag: { erasureId?: string },
  ): Promise<{
    snapshotId: string | null;
    rowsDeleted: number;
    files: string[];
  }> {
    const matches = await scanMatches(
      {
        metadata,
        blobs: this.options.blobs,
        locations: this.options.locations,
        trace: this.options.trace,
      },
      { projectId, selector, high },
    );
    if (matches.size === 0)
      return { snapshotId: null, rowsDeleted: 0, files: [] };
    const result = await commitDeletes({
      catalog: this.options.catalog,
      namespace: this.options.namespace,
      table: this.table,
      blobs: this.options.blobs,
      locations: this.options.locations,
      targets: [...matches.values()],
      summary: { [PROJECT_ID_PROPERTY]: projectId },
      intent: this.openIntent(),
      ...(tag.erasureId === undefined ? {} : { erasureId: tag.erasureId }),
      ...(this.options.retry ? { retry: this.options.retry } : {}),
      ...(this.options.now ? { now: this.options.now } : {}),
    });
    return {
      snapshotId: result.snapshotId,
      rowsDeleted: result.rowsDeleted,
      files: result.files,
    };
  }

  private erasureRecordKey(metadata: TableMetadata, erasureId: string): string {
    if (!metadata.location) throw new Error("Table metadata has no location");
    const base = metadata.location.replace(/\/+$/, "");
    return this.options.locations.toKey(
      `${base}/errtraq/erasures/${encodeURIComponent(erasureId)}.json`,
    );
  }

  private async readErasureRecord(
    key: string,
  ): Promise<
    | { snapshotId: string | null; rowsDeleted: number; files: string[] }
    | undefined
  > {
    const body = await this.options.blobs.get(key);
    if (!body) return undefined;
    const parsed = JSON.parse(
      new TextDecoder().decode(await readAllBytes(body)),
    ) as {
      snapshotId: string | null;
      rowsDeleted: number;
      files: string[];
    };
    return {
      snapshotId: parsed.snapshotId,
      rowsDeleted: parsed.rowsDeleted,
      files: parsed.files,
    };
  }

  private async writeErasureRecord(
    key: string,
    result: { snapshotId: string | null; rowsDeleted: number; files: string[] },
  ): Promise<void> {
    const bytes = encoder.encode(JSON.stringify(result));
    await this.options.blobs.put(key, bytes, {
      contentType: "application/json",
      size: bytes.byteLength,
    });
  }

  /**
   * Physical erasure: rewrite the named data files without their masked rows and retire the
   * deletion vectors that masked them (`rewrite.ts`). Idempotent per erasure id, and a request
   * whose files have already left the table succeeds. Needs an Iceberg v3 table: the native
   * committer does not apply v2 position-delete files, so on a v2 table it rejects, never
   * silently succeeding while the bytes stay.
   */
  async hardErase(request: Parameters<ArchiveStore["hardErase"]>[0]): Promise<{
    snapshotId: string;
  }> {
    const maxFiles = this.options.maxFilesPerCall ?? DEFAULT_MAX_FILES_PER_CALL;
    if (request.files.length > maxFiles)
      throw new Error(
        `archive-iceberg native store: hardErase names ${request.files.length} data files, more than the per-call limit of ${maxFiles}; split the request`,
      );
    const result = await hardEraseFiles({
      catalog: this.options.catalog,
      namespace: this.options.namespace,
      table: this.table,
      blobs: this.options.blobs,
      locations: this.options.locations,
      files: request.files,
      erasureId: request.erasureId,
      intent: this.openIntent(),
      parquet: this.options.parquet,
      ...(this.options.retry ? { retry: this.options.retry } : {}),
      ...(this.options.now ? { now: this.options.now } : {}),
    });
    return { snapshotId: result.snapshotId };
  }

  /**
   * Remove the snapshots older than `olderThan` (never one a ref points at, so the current one
   * stays), then delete the objects no retained snapshot reaches (`expire.ts`): what the removed
   * snapshots reached at once, other unreferenced objects of this writer after the orphan grace.
   */
  async expireSnapshots(olderThan: Timestamp): Promise<void> {
    await expireOldSnapshots({
      catalog: this.options.catalog,
      namespace: this.options.namespace,
      table: this.table,
      blobs: this.options.blobs,
      locations: this.options.locations,
      olderThanMs: Date.parse(olderThan),
      ...(this.options.orphanGraceMs === undefined
        ? {}
        : { graceMs: this.options.orphanGraceMs }),
      ...(this.options.retry ? { retry: this.options.retry } : {}),
      now: this.now,
    });
  }

  /**
   * Verification helper (M6J section 5.5): where `needle` still appears in anything under the
   * table location, decoded (Parquet rows and statistics, Avro manifests, Puffin, JSON) and as
   * raw bytes. Objects it cannot decode are listed as `unscanned: <key>`, never skipped.
   */
  async scanForSubject(needle: string): Promise<string[]> {
    const metadata = await this.load();
    if (!metadata.location) throw new Error("Table metadata has no location");
    const report = await scanTableForSubject({
      blobs: this.options.blobs,
      locations: this.options.locations,
      location: metadata.location,
      needles: [needle],
    });
    return [
      ...report.hits.map((hit) => `${hit.key}: ${hit.where}`),
      ...report.unscanned.map((key) => `unscanned: ${key}`),
    ];
  }
}
