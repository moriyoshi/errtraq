import { deletingPartition } from "./bundles.js";
import { DynamoStoreError } from "./errors.js";
import { partition, sortKey } from "./keys.js";
import { manifestIndex } from "./meta.js";
import {
  contentionDelay,
  type Driver,
  get,
  type Item,
  primary,
  s,
} from "./repository-base.js";

/*
 * Backfill of the sparse GSI7 entries the project purge reads (`purge.ts`), for items written
 * before they existed (c9bd2c0). Neither family can be listed per project by the store (a
 * manifest key ends in a day, a bundle key in a bundle ID, and a legacy item has no index entry),
 * so the operator supplies an inventory and each entry is one GetItem plus at most one conditional
 * UpdateItem. Never a Scan or a Query. The caller decides what the inventory contains (the CLI
 * lists the days from the blob store and takes the bundle IDs from a file).
 */

export interface PurgeIndexBackfillOptions {
  /** Write the attributes. The default is a dry run that only counts. */
  execute?: boolean;
}
export interface PurgeIndexBackfillCounts {
  /** Items that lack the entry (a dry run counts them here and writes nothing). */
  missingIndex: number;
  /** Entries written (0 on a dry run). */
  updated: number;
  /** Items that already carry the entry. */
  unchanged: number;
  /** Inventory entries whose item does not exist. */
  missing: number;
  /** Bundles not in the `deleting` state, which are never touched. */
  notDeleting: number;
}
const emptyCounts = (): PurgeIndexBackfillCounts => ({
  missingIndex: 0,
  updated: 0,
  unchanged: 0,
  missing: 0,
  notDeleting: 0,
});

const conditionFailed = (error: unknown) =>
  error instanceof DynamoStoreError &&
  error.providerCode === "ConditionalCheckFailedException";

/**
 * Set GSI7 on one item that exists and has none, while `guard` (extra condition) still holds.
 * Returns what happened; a lost race rereads, so an item that another writer indexed or deleted
 * meanwhile is counted as such.
 */
async function indexOne(
  d: Driver,
  key: string,
  target: { partition: string; sort: string },
  guard: { condition: string; names: Record<string, string> } | undefined,
  skip: (item: Item) => "notDeleting" | undefined,
  counts: PurgeIndexBackfillCounts,
  execute: boolean,
): Promise<void> {
  for (let attempt = 0; attempt < 12; attempt++) {
    const item = await get(d, key);
    if (!item) {
      counts.missing++;
      return;
    }
    const skipped = skip(item);
    if (skipped) {
      counts[skipped]++;
      return;
    }
    if (item.GSI7PK?.S) {
      counts.unchanged++;
      return;
    }
    if (!execute) {
      counts.missingIndex++;
      return;
    }
    try {
      await d.request("UpdateItem", {
        TableName: d.table,
        Key: primary(key),
        // A new revision makes a concurrent writer that read the old item retry on top of this.
        UpdateExpression: "SET #g7pk = :g7pk, #g7sk = :g7sk, #rev = :revision",
        ConditionExpression: `attribute_exists(#pk) AND attribute_not_exists(#g7pk)${guard ? ` AND ${guard.condition}` : ""}`,
        ExpressionAttributeNames: {
          "#pk": "PK",
          "#g7pk": "GSI7PK",
          "#g7sk": "GSI7SK",
          "#rev": "revision",
          ...guard?.names,
        },
        ExpressionAttributeValues: {
          ":g7pk": s(target.partition),
          ":g7sk": s(target.sort),
          ":revision": s(crypto.randomUUID()),
        },
      });
      counts.missingIndex++;
      counts.updated++;
      return;
    } catch (error) {
      if (!conditionFailed(error)) throw error;
      if (attempt === 11)
        throw new DynamoStoreError(
          "DynamoDB purge index backfill contention limit reached",
          "ConditionalCheckFailedException",
          true,
        );
      await contentionDelay(attempt);
    }
  }
}

/**
 * Add the `subject-manifests|<project>` GSI7 entry to subject manifests of the given
 * `(projectId, day)` pairs that predate it. Idempotent; an absent manifest is counted, not created.
 */
export async function backfillSubjectManifestIndexes(
  d: Driver,
  inventory: readonly { projectId: string; day: string }[],
  options: PurgeIndexBackfillOptions = {},
): Promise<PurgeIndexBackfillCounts> {
  const counts = emptyCounts();
  const seen = new Set<string>();
  for (const { projectId, day } of inventory) {
    if (!projectId || !/^\d{4}-\d{2}-\d{2}$/.test(day))
      throw new TypeError("Invalid subject manifest backfill identifier");
    const key = partition("SUBJECTMANIFEST", projectId, day);
    if (seen.has(key)) continue;
    seen.add(key);
    await indexOne(
      d,
      key,
      manifestIndex(projectId, day),
      undefined,
      () => undefined,
      counts,
      options.execute === true,
    );
  }
  return counts;
}

/**
 * Add the `bundles-deleting|<project>` GSI7 entry to bundles of the given `(projectId, bundleId)`
 * pairs that a crash left in the `deleting` state before it existed. A bundle that is not
 * `deleting` is never touched (it is indexed by its release, see `backfillBundleIndexes`), and the
 * update itself requires `deleting` to still be set.
 */
export async function backfillDeletingBundleIndexes(
  d: Driver,
  inventory: readonly { projectId: string; bundleId: string }[],
  options: PurgeIndexBackfillOptions = {},
): Promise<PurgeIndexBackfillCounts> {
  const counts = emptyCounts();
  const seen = new Set<string>();
  for (const { projectId, bundleId } of inventory) {
    if (!projectId || !bundleId)
      throw new TypeError("Invalid bundle backfill identifier");
    const key = partition("BUNDLE", projectId, bundleId);
    if (seen.has(key)) continue;
    seen.add(key);
    await indexOne(
      d,
      key,
      { partition: deletingPartition(projectId), sort: sortKey(bundleId) },
      {
        condition: "attribute_exists(#deleting)",
        names: { "#deleting": "deleting" },
      },
      (item) => (item.deleting ? undefined : "notDeleting"),
      counts,
      options.execute === true,
    );
  }
  return counts;
}
