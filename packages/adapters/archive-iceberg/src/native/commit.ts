/**
 * The REST commit of an append with the 409 retry loop and the batch-id re-probe (M6J section
 * 6.2). Workers-safe.
 *
 * Flow per attempt: load the table (all snapshots), look for a snapshot already tagged with this
 * batch id (a concurrent or earlier, possibly unacknowledged, commit of the same batch: return it,
 * never duplicate), build the manifest list against the fresh parent, and commit with
 * `assert-table-uuid` plus `assert-ref-snapshot-id(main, parent)`. A 409 reloads and retries after
 * a jittered delay (another batch's commit is rebased onto); a 5xx or timeout (commit state
 * unknown) also reloads and re-probes first, and the ref assertion keeps a late-applied earlier
 * attempt from being applied twice.
 */

import type { IcebergRestCatalog } from "../catalog/client.js";
import {
  CatalogCommitConflictError,
  CatalogCommitStateUnknownError,
  type CatalogError,
} from "../catalog/errors.js";
import type { Namespace, TableMetadata } from "../catalog/types.js";
import {
  type AppendFile,
  BATCH_ID_PROPERTY,
  buildAppendCommit,
  type MetadataIO,
  type PreparedAppend,
  prepareAppend,
  ROW_COUNT_PROPERTY,
  tableLayout,
} from "./append.js";
import type { IntentLog } from "./intents.js";

export interface CommitRetryOptions {
  maxAttempts?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  sleep?: (ms: number) => Promise<void>;
  /** In [0, 1); injectable for tests. */
  random?: () => number;
}

export interface AppendResult {
  snapshotId: string;
  rowCount: bigint;
  /** True when a snapshot with this batch id already existed and nothing was committed. */
  alreadyCommitted: boolean;
  attempts: number;
}

export interface AppendBatchOptions {
  catalog: IcebergRestCatalog;
  namespace: Namespace;
  table: string;
  io: MetadataIO;
  batchId: string;
  files: readonly AppendFile[];
  /** Extra summary properties; never identifiers, emails or selectors. */
  summary?: Record<string, string>;
  retry?: CommitRetryOptions;
  now?: () => number;
  /** Intents of this write (`intents.ts`); the data files must already be declared. */
  intent?: IntentLog;
  /** The manifest name the caller declared with the data files (used by the first prepare). */
  manifestPath?: string;
}

export class CommitExhaustedError extends Error {
  override name = "CommitExhaustedError";
  constructor(
    readonly attempts: number,
    override readonly cause: CatalogError,
  ) {
    super(`Iceberg append not committed after ${attempts} attempts`);
  }
}

/** The snapshot tagged with a batch id, if any (the `hasBatch` metadata read). */
export function findBatchSnapshot(
  metadata: TableMetadata,
  batchId: string,
): { snapshotId: string; rowCount: bigint | undefined } | undefined {
  for (const snapshot of metadata.snapshots ?? []) {
    if (snapshot.summary?.[BATCH_ID_PROPERTY] !== batchId) continue;
    const count = snapshot.summary[ROW_COUNT_PROPERTY];
    return {
      snapshotId: String(snapshot["snapshot-id"]),
      rowCount: count === undefined ? undefined : BigInt(count),
    };
  }
  return undefined;
}

/** Append already written data files as one snapshot, idempotently on `batchId`. */
export async function appendBatch(
  options: AppendBatchOptions,
): Promise<AppendResult> {
  const retry = options.retry ?? {};
  const maxAttempts = retry.maxAttempts ?? 6;
  const base = retry.baseDelayMs ?? 50;
  const cap = retry.maxDelayMs ?? 2_000;
  const sleep =
    retry.sleep ??
    ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const random = retry.random ?? Math.random;
  let prepared: PreparedAppend | undefined;
  let lastError: CatalogError | undefined;
  let needsReload = true;
  let metadata: TableMetadata | undefined;
  let declaredManifest = options.manifestPath;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (attempt > 1) {
      const ceiling = Math.min(cap, base * 2 ** (attempt - 2));
      await sleep(Math.floor(random() * ceiling));
    }
    if (needsReload || !metadata) {
      metadata = (
        await options.catalog.loadTable(options.namespace, options.table, {
          snapshots: "all",
        })
      ).metadata;
    }
    const existing = findBatchSnapshot(metadata, options.batchId);
    if (existing)
      return {
        snapshotId: existing.snapshotId,
        rowCount:
          existing.rowCount ??
          options.files.reduce((n, f) => n + f.recordCount, 0n),
        alreadyCommitted: true,
        attempts: attempt,
      };
    // The manifest is reusable across attempts unless the schema or spec changed under us.
    const layout = tableLayout(metadata);
    if (
      !prepared ||
      prepared.layout.schemaJson !== layout.schemaJson ||
      prepared.layout.partitionSpecJson !== layout.partitionSpecJson
    )
      prepared = await prepareAppend({
        metadata,
        io: options.io,
        files: options.files,
        batchId: options.batchId,
        ...(options.summary ? { summary: options.summary } : {}),
        ...(prepared ? { snapshotId: prepared.snapshotId } : {}),
        ...(options.now ? { now: options.now } : {}),
        ...(options.intent ? { intent: options.intent } : {}),
        ...(declaredManifest === undefined
          ? {}
          : { manifestPath: declaredManifest }),
      });
    declaredManifest = undefined;
    const commit = await buildAppendCommit(
      prepared,
      metadata,
      options.io,
      options.now,
      options.intent,
    );
    try {
      await options.catalog.commit(
        options.namespace,
        options.table,
        commit.request,
      );
      await options.intent?.finish(commit.manifestListPath);
      return {
        snapshotId: String(prepared.snapshotId),
        rowCount: prepared.addedRows,
        alreadyCommitted: false,
        attempts: attempt,
      };
    } catch (error) {
      if (
        error instanceof CatalogCommitConflictError ||
        error instanceof CatalogCommitStateUnknownError
      ) {
        lastError = error;
        needsReload = true;
        continue;
      }
      throw error;
    }
  }
  throw new CommitExhaustedError(maxAttempts, lastError as CatalogError);
}
