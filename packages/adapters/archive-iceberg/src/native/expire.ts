/**
 * Snapshot expiry and the removal of what it leaves behind (M6l2, M6J section 5.3).
 *
 * 1. `remove-snapshots` for every snapshot committed at or before the cutoff, except those a ref (the `main`
 *    branch, any other branch or tag) points at: the current snapshot is never removed, which is
 *    the floor of one. Snapshot ancestry is not required by Iceberg, so a removed parent is fine.
 * 2. Physical removal, from the objects listed under the table's `data/` and `metadata/`:
 *    - an object the retained snapshots do not reach, but the removed ones did, goes at once
 *      ("dropped": data files, deletion vectors, manifests, manifest lists), and so does a file a
 *      retained manifest records as DELETED (a replace or delete commit's leftovers) unless some
 *      retained snapshot still reaches it live;
 *    - any other unreferenced object goes only when its name carries a creation time (`names.ts`)
 *      at least the grace in the past (an attempt that has not committed yet looks the same, and
 *      `BlobStore` listings carry no modification time); a file written by another engine that no
 *      snapshot references is therefore never removed;
 *    - `*.metadata.json` and every object outside `data/` and `metadata/` or without a
 *      `.parquet`, `.puffin`, `.orc` or `.avro` extension is never touched. The catalog owns the
 *      metadata JSON files and they hold no subject data.
 *
 * A reached object is live when a retained snapshot's manifest list, manifests or non-DELETED
 * entries name it, so a superseded deletion vector (its entry DELETED by a later merge) is dropped
 * once the snapshots that used it expire, and a Puffin file still holding one live vector stays.
 * If the call dies between the commit and the removal, the next call still finds the DELETED
 * entries' files and the strays; only the manifests and lists of snapshots already gone from the
 * metadata can then wait for the sweep (`sweep.ts`) instead. Before it removes a snapshot it
 * records the cutoff (`recordExpiry`, `intents.ts`) so the intent sweep never mistakes a committed
 * operation whose snapshot was just expired for one that never committed. Workers-safe.
 */
import type { BlobStore, Cursor } from "@moriyoshi/errtraq-core";
import type { IcebergRestCatalog } from "../catalog/client.js";
import {
  CatalogCommitConflictError,
  CatalogCommitStateUnknownError,
  type CatalogError,
} from "../catalog/errors.js";
import type {
  IcebergSnapshot,
  LongId,
  Namespace,
  TableMetadata,
} from "../catalog/types.js";
import { type LocationMapper, readAllBytes } from "./blob-io.js";
import { CommitExhaustedError, type CommitRetryOptions } from "./commit.js";
import { recordExpiry } from "./intents.js";
import { MANIFEST_STATUS, readManifest, readManifestList } from "./manifest.js";
import { nonceTimestamp } from "./names.js";
import { DEFAULT_SWEEP_GRACE_MS } from "./sweep.js";

const LIST_PAGE = 1000;
const DELETABLE = /\.(?:parquet|puffin|orc|avro)$/;

export interface ExpireOptions {
  catalog: IcebergRestCatalog;
  namespace: Namespace;
  table: string;
  blobs: BlobStore;
  locations: LocationMapper;
  /** Epoch milliseconds: snapshots committed at or before it are removed (refs excepted). */
  olderThanMs: number;
  /** Minimum age of an unreferenced object nothing dropped; default `DEFAULT_SWEEP_GRACE_MS`. */
  graceMs?: number;
  retry?: CommitRetryOptions;
  now?: () => number;
}

export interface ExpireResult {
  /** Snapshot ids removed from the table by this call. */
  removed: string[];
  /** Keys of the objects deleted, sorted. */
  deleted: string[];
}

interface Reach {
  /** Keys a snapshot reaches: manifest lists, manifests, live data and delete files. */
  live: Set<string>;
  /** Keys manifest entries record as DELETED. */
  dead: Set<string>;
}

function keyOf(
  locations: LocationMapper,
  location: string,
): string | undefined {
  try {
    return locations.toKey(location);
  } catch {
    return undefined;
  }
}

async function reach(
  blobs: BlobStore,
  locations: LocationMapper,
  snapshots: readonly IcebergSnapshot[],
): Promise<Reach> {
  const live = new Set<string>();
  const dead = new Set<string>();
  const seen = new Set<string>();
  const add = (set: Set<string>, location: string) => {
    const key = keyOf(locations, location);
    if (key !== undefined) set.add(key);
  };
  for (const snapshot of snapshots) {
    const listPath = snapshot["manifest-list"];
    if (!listPath) continue;
    add(live, listPath);
    const listKey = keyOf(locations, listPath);
    if (listKey === undefined) continue;
    const body = await blobs.get(listKey);
    if (!body) continue; // a snapshot whose list is already gone
    const list = await readManifestList(await readAllBytes(body));
    for (const manifest of list.manifests) {
      add(live, manifest.manifestPath);
      const key = keyOf(locations, manifest.manifestPath);
      if (key === undefined || seen.has(key)) continue;
      seen.add(key);
      const manifestBody = await blobs.get(key);
      if (!manifestBody) continue;
      for (const entry of (await readManifest(await readAllBytes(manifestBody)))
        .entries)
        add(
          entry.status === MANIFEST_STATUS.deleted ? dead : live,
          entry.dataFile.filePath,
        );
    }
  }
  return { live, dead };
}

/** The snapshots `remove-snapshots` may take: older than the cutoff and not under any ref. */
export function snapshotsToExpire(
  metadata: TableMetadata,
  olderThanMs: number,
): IcebergSnapshot[] {
  const snapshots = metadata.snapshots ?? [];
  const keep = new Set<string>();
  for (const ref of Object.values(metadata.refs ?? {}))
    keep.add(String(ref["snapshot-id"]));
  const current = metadata["current-snapshot-id"];
  if (current !== undefined && current !== null && String(current) !== "-1")
    keep.add(String(current));
  if (keep.size === 0 && snapshots.length > 0) {
    // no refs at all: the newest snapshot is the floor
    const newest = snapshots.reduce((a, b) =>
      b["timestamp-ms"] >= a["timestamp-ms"] ? b : a,
    );
    keep.add(String(newest["snapshot-id"]));
  }
  return snapshots.filter(
    (s) =>
      s["timestamp-ms"] <= olderThanMs && !keep.has(String(s["snapshot-id"])),
  );
}

export async function expireOldSnapshots(
  options: ExpireOptions,
): Promise<ExpireResult> {
  const retry = options.retry ?? {};
  const maxAttempts = retry.maxAttempts ?? 6;
  const base = retry.baseDelayMs ?? 50;
  const cap = retry.maxDelayMs ?? 2_000;
  const sleep =
    retry.sleep ??
    ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const random = retry.random ?? Math.random;
  const now = (options.now ?? Date.now)();
  const grace = options.graceMs ?? DEFAULT_SWEEP_GRACE_MS;
  const { blobs, locations } = options;
  const load = async (): Promise<TableMetadata> =>
    (
      await options.catalog.loadTable(options.namespace, options.table, {
        snapshots: "all",
      })
    ).metadata;

  let metadata = await load();
  // What the snapshots about to go reach: the objects to drop at once.
  const before = await reach(blobs, locations, metadata.snapshots ?? []);
  const removed: string[] = [];
  let lastError: CatalogError | undefined;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (attempt > 1) {
      const ceiling = Math.min(cap, base * 2 ** (attempt - 2));
      await sleep(Math.floor(random() * ceiling));
      metadata = await load();
    }
    const expiring = snapshotsToExpire(metadata, options.olderThanMs);
    if (expiring.length === 0) break;
    // The intent sweep reads a missing commit witness as "never committed" unless told that an
    // expiry reached back past the operation's start (`intents.ts`): record the cutoff first.
    if (metadata.location)
      await recordExpiry(
        blobs,
        locations,
        metadata.location,
        options.olderThanMs,
      );
    try {
      await options.catalog.commit(options.namespace, options.table, {
        requirements: [
          { type: "assert-table-uuid", uuid: metadata["table-uuid"] },
        ],
        updates: [
          {
            action: "remove-snapshots",
            "snapshot-ids": expiring.map((s) => s["snapshot-id"] as LongId),
          },
        ],
      });
      removed.push(...expiring.map((s) => String(s["snapshot-id"])));
      break;
    } catch (error) {
      if (
        error instanceof CatalogCommitConflictError ||
        error instanceof CatalogCommitStateUnknownError
      ) {
        lastError = error;
        if (attempt === maxAttempts)
          throw new CommitExhaustedError(maxAttempts, lastError);
        continue;
      }
      throw error;
    }
  }

  const after = await load();
  if (removed.length === 0) {
    // an unknown-outcome commit may have landed: whatever left the table counts as removed
    const gone = new Set(
      (after.snapshots ?? []).map((s) => String(s["snapshot-id"])),
    );
    for (const snapshot of metadata.snapshots ?? [])
      if (!gone.has(String(snapshot["snapshot-id"])))
        removed.push(String(snapshot["snapshot-id"]));
  }
  const retained = await reach(blobs, locations, after.snapshots ?? []);
  const dropped = new Set([...before.live, ...before.dead, ...retained.dead]);
  if (!after.location) throw new Error("Table metadata has no location");
  const root = after.location.replace(/\/+$/, "");
  const deleted: string[] = [];
  for (const area of ["data/", "metadata/"]) {
    const prefix = locations.toKey(`${root}/${area}x`).slice(0, -1);
    let cursor: Cursor | undefined;
    do {
      const page = await blobs.list(prefix, cursor, LIST_PAGE);
      for (const key of page.items) {
        if (retained.live.has(key) || !DELETABLE.test(key)) continue;
        const created = nonceTimestamp(key);
        const stray = created !== undefined && now - created >= grace;
        if (!dropped.has(key) && !stray) continue;
        await blobs.delete(key);
        deleted.push(key);
      }
      cursor = page.nextCursor ?? undefined;
    } while (cursor !== undefined);
  }
  return { removed, deleted: deleted.sort() };
}
