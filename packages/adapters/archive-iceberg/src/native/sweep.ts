/**
 * The orphan sweep (M6J section 6.3). Every failed or lost attempt of an append leaves objects no
 * snapshot references: the data files of a batch whose commit never happened, and the manifest
 * list of each 409 retry. Neither Lakekeeper nor R2 Data Catalog removes them, so archive
 * housekeeping does, under the project archive lease (the caller holds it; this function neither
 * takes nor checks it). Workers-safe.
 *
 * Safety rules, each covered by a test:
 * - only objects under the table's `data/` and `metadata/` prefixes are listed;
 * - only names that follow the nonce scheme (`names.ts`) are candidates, so table metadata JSON,
 *   DuckDB-written files and anything the catalog wrote are never touched;
 * - known limitation: a file named by another engine (DuckDB) is never a candidate, so it is never
 *   deleted even when stray; this matters only if both engines write one table, which no deployment
 *   does (no modification time in `BlobStore` listings to age it by);
 * - a candidate is deleted only when it is older than the grace (the age is read from its name,
 *   because `BlobStore` listings carry no modification time) and no snapshot of the loaded
 *   metadata reaches it through its manifest list, manifests and data files.
 */
import type { BlobStore, Cursor } from "@moriyoshi/errtraq-core";
import type { TableMetadata } from "../catalog/types.js";
import type { LocationMapper } from "./blob-io.js";
import { readAllBytes } from "./blob-io.js";
import { readManifest, readManifestList } from "./manifest.js";
import { nonceTimestamp } from "./names.js";

export const DEFAULT_SWEEP_GRACE_MS = 60 * 60 * 1000;
const DEFAULT_MAX_DELETES = 1000;
const LIST_PAGE = 1000;

export interface SweepOptions {
  blobs: BlobStore;
  locations: LocationMapper;
  metadata: TableMetadata;
  /** Minimum age of an orphan; must exceed the archive lease timeout plus margin. */
  graceMs?: number;
  /** Upper bound of objects deleted per call (the rest waits for the next tick). */
  maxDeletes?: number;
  now?: () => number;
}

export interface SweepResult {
  /** Objects under `data/` and `metadata/` that were listed. */
  scanned: number;
  /** Candidates that follow the nonce scheme and are past the grace. */
  candidates: number;
  deleted: string[];
}

/** Keys reachable from the snapshots of the loaded metadata: lists, manifests, data files. */
async function reachableKeys(
  options: SweepOptions,
  withDataFiles: boolean,
): Promise<Set<string>> {
  const { blobs, locations, metadata } = options;
  const reachable = new Set<string>();
  const keyOf = (location: string): string | undefined => {
    try {
      return locations.toKey(location);
    } catch {
      return undefined;
    }
  };
  const seenManifests = new Set<string>();
  for (const snapshot of metadata.snapshots ?? []) {
    const listPath = snapshot["manifest-list"];
    if (!listPath) continue;
    const listKey = keyOf(listPath);
    if (listKey === undefined) continue;
    reachable.add(listKey);
    const body = await blobs.get(listKey);
    if (!body) continue; // an expired snapshot whose list is already gone
    const list = await readManifestList(await readAllBytes(body));
    for (const manifest of list.manifests) {
      const key = keyOf(manifest.manifestPath);
      if (key === undefined) continue;
      reachable.add(key);
      if (!withDataFiles || seenManifests.has(key)) continue;
      seenManifests.add(key);
      const manifestBody = await blobs.get(key);
      if (!manifestBody) continue;
      for (const entry of (await readManifest(await readAllBytes(manifestBody)))
        .entries) {
        const file = keyOf(entry.dataFile.filePath);
        if (file !== undefined) reachable.add(file);
      }
    }
  }
  return reachable;
}

export async function sweepOrphans(
  options: SweepOptions,
): Promise<SweepResult> {
  const { blobs, locations, metadata } = options;
  if (!metadata.location) throw new Error("Table metadata has no location");
  const now = (options.now ?? Date.now)();
  const grace = options.graceMs ?? DEFAULT_SWEEP_GRACE_MS;
  const maxDeletes = options.maxDeletes ?? DEFAULT_MAX_DELETES;
  const base = metadata.location.replace(/\/+$/, "");
  let scanned = 0;
  const candidates: string[] = [];
  for (const area of ["data/", "metadata/"]) {
    const prefix = locations.toKey(`${base}/${area}x`).slice(0, -1);
    let cursor: Cursor | undefined;
    do {
      const page = await blobs.list(prefix, cursor, LIST_PAGE);
      for (const key of page.items) {
        scanned++;
        const created = nonceTimestamp(key);
        if (created !== undefined && now - created >= grace)
          candidates.push(key);
      }
      cursor = page.nextCursor ?? undefined;
    } while (cursor !== undefined);
  }
  if (candidates.length === 0) return { scanned, candidates: 0, deleted: [] };
  // Data files and deletion vectors are named by manifest entries; manifests and lists by lists.
  const needsData = candidates.some(
    (key) => key.endsWith(".parquet") || key.endsWith(".puffin"),
  );
  const reachable = await reachableKeys(options, needsData);
  const deleted: string[] = [];
  for (const key of candidates) {
    if (deleted.length >= maxDeletes) break;
    if (reachable.has(key)) continue;
    // Only data and manifest files of the table are deletable; everything else was filtered above.
    await blobs.delete(key);
    deleted.push(key);
  }
  return { scanned, candidates: candidates.length, deleted };
}
