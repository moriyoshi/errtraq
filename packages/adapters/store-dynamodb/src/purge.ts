import type {
  Issue,
  ProjectId,
  ProjectPurgeRepo,
  PurgeFamily,
  Release,
} from "@moriyoshi/errtraq-core";
import {
  FACET_KEYS,
  UnsupportedQueryError,
} from "@moriyoshi/errtraq-core/store";
import {
  bundleReleasePartition,
  debugMarkerKey,
  deletingPartition,
  pendingPartition,
} from "./bundles.js";
import { DynamoStoreError } from "./errors.js";
import { issueKey, issuePointerKey, issuePointerSort } from "./issues.js";
import { partition } from "./keys.js";
import { archivePk, manifestIndex, projectHash } from "./meta.js";
import { indexPartition, ownerKey } from "./projects.js";
import { issueStatusPartition } from "./record-event.js";
import {
  type Driver,
  hydrateRows,
  type Item,
  itemData,
  primary,
  queryIndex,
  s,
} from "./repository-base.js";
import {
  bucketKey,
  facetTotalsKey,
  facetValueKey,
  projectBucketKeys,
} from "./stats.js";

/*
 * Project purge (`ActiveStore.purge.deleteFamily`). Every family is reached through a Query of a
 * partition or a sparse GSI keyed by the project, never a Scan. A family walks its index lazily,
 * strongly hydrates each candidate (an eventually consistent index can name a row that is already
 * deleted or never visible yet, so only live rows count and are deleted), takes the first `limit`
 * and peeks for one more to answer `hasMore`.
 *
 *   issues    GSI4 `issue-last`  ISSUE|p|<status> (3 partitions)  -> IS|p|i, then per issue:
 *             Query HB|p|i, Query FV|p|i|<key> (7 keys), FT|p|i, ISSUEID|i pointer, then the row;
 *             on the final call (hasMore false) also the 16 reserved project-counter partitions
 *             HB|p|~0..~15 (no issue row names them; they are not counted in `deleted`)
 *   releases  GSI7 `entity-list` ENTITY|releases|p                -> REL|p|r, RELEASE|p|<version>
 *   bundles   GSI3 pending-bundles|p, GSI7 bundles-deleting|p, and GSI7 bundles|p|<release> for
 *             every release of GSI7 releases|p                    -> BUNDLE|p|b (+ CHUNK| items),
 *             DEBUG|p|<id> markers named by the chunks
 *   keys      GSI7 ENTITY|keys|p                                  -> KEY|<publicKey>, KEYID|project-key|k,
 *             KEYID|active|p guard
 *   meta      GSI9 `erasure-project` ERASUREIDX|project|p         -> ERASURE|p|id; GSI7
 *             subject-manifests|p                                 -> SUBJECTMANIFEST|p|day; ARCHIVE|p
 */

const BATCH = 25;
const CONCURRENCY = 8;

type Key = { PK: { S: string }; SK: { S: string } };
const keyOf = (item: Item): Key => ({
  PK: s(item.PK?.S ?? ""),
  SK: s(item.SK?.S ?? ""),
});

/** BatchWriteItem deletes in chunks of 25 with the retry of `events.deleteBatch`. */
async function deleteKeys(d: Driver, keys: readonly Key[]): Promise<void> {
  const unique = [
    ...new Map(
      keys.map((key) => [`${key.PK.S}\u0000${key.SK.S}`, key]),
    ).values(),
  ];
  for (let offset = 0; offset < unique.length; offset += BATCH) {
    let writes = unique
      .slice(offset, offset + BATCH)
      .map((Key) => ({ DeleteRequest: { Key } }));
    for (let attempt = 0; writes.length && attempt < 10; attempt++) {
      const response = await d.request("BatchWriteItem", {
        RequestItems: { [d.table]: writes },
      });
      const pending = response.UnprocessedItems as
        | Record<string, typeof writes>
        | undefined;
      writes = pending?.[d.table] ?? [];
      if (writes.length)
        await new Promise((resolve) =>
          setTimeout(resolve, Math.random() * Math.min(250, 10 * 2 ** attempt)),
        );
    }
    if (writes.length)
      throw new DynamoStoreError(
        "Unprocessed project purge deletions",
        undefined,
        true,
      );
  }
}

/** Every item of one partition, optionally under a sort-key prefix (strongly consistent). */
async function partitionItems(
  d: Driver,
  PK: string,
  prefix?: string,
): Promise<Item[]> {
  const found: Item[] = [];
  let start: Item | undefined;
  do {
    const page = await d.request("Query", {
      TableName: d.table,
      ConsistentRead: true,
      KeyConditionExpression: prefix
        ? "PK = :pk AND begins_with(SK, :sk)"
        : "PK = :pk",
      ExpressionAttributeValues: {
        ":pk": s(PK),
        ...(prefix ? { ":sk": s(prefix) } : {}),
      },
      ...(start ? { ExclusiveStartKey: start } : {}),
    });
    found.push(...((page.Items ?? []) as Item[]));
    start = page.LastEvaluatedKey as Item | undefined;
  } while (start);
  return found;
}
const partitionKeys = async (d: Driver, PK: string): Promise<Key[]> =>
  (await partitionItems(d, PK)).map(keyOf);

interface IndexSource {
  index: string;
  hashAttribute: string;
  rangeAttribute: string;
  hash: string;
}
const gsi = (index: string, n: number, hash: string): IndexSource => ({
  index,
  hashAttribute: `GSI${n}PK`,
  rangeAttribute: `GSI${n}SK`,
  hash,
});

/** The live (strongly read) rows an index partition names, page by page. */
async function* liveRows(
  d: Driver,
  source: IndexSource,
  pageSize: number,
  seen: Set<string>,
): AsyncGenerator<Item> {
  let start: Item | undefined;
  do {
    const result = await queryIndex(d, {
      TableName: d.table,
      IndexName: source.index,
      KeyConditionExpression: "#h = :h",
      ExpressionAttributeNames: { "#h": source.hashAttribute },
      ExpressionAttributeValues: { ":h": s(source.hash) },
      Limit: pageSize,
      ...(start ? { ExclusiveStartKey: start } : {}),
    });
    const rows = (result.Items ?? []) as Item[];
    const full = await hydrateRows(d, rows);
    for (const row of rows) {
      const id = JSON.stringify([row.PK?.S, row.SK?.S]);
      const item = full.get(id);
      if (!item || item[source.hashAttribute]?.S !== source.hash) continue;
      if (seen.has(id)) continue;
      seen.add(id);
      yield item;
    }
    start = result.LastEvaluatedKey as Item | undefined;
  } while (start);
}

async function* concat(
  ...generators: Array<AsyncGenerator<Item>>
): AsyncGenerator<Item> {
  for (const generator of generators) yield* generator;
}

/** Take the first `limit` rows, then peek for one more. */
async function take(
  rows: AsyncGenerator<Item>,
  limit: number,
): Promise<{ items: Item[]; more: boolean }> {
  const items: Item[] = [];
  while (items.length < limit) {
    const next = await rows.next();
    if (next.done) return { items, more: false };
    items.push(next.value);
  }
  const peek = await rows.next();
  await rows.return(undefined);
  return { items, more: !peek.done };
}

async function inGroups<T>(
  values: readonly T[],
  work: (value: T) => Promise<void>,
): Promise<void> {
  for (let i = 0; i < values.length; i += CONCURRENCY)
    await Promise.all(values.slice(i, i + CONCURRENCY).map(work));
}

/** The release ID in a `releases|project` GSI7 sort key (`hex(utf8)!`). */
function decodeComponent(sort: string): string {
  const hex = sort.endsWith("!") ? sort.slice(0, -1) : sort;
  const bytes = new Uint8Array(
    (hex.match(/../g) ?? []).map((pair) => Number.parseInt(pair, 16)),
  );
  return new TextDecoder().decode(bytes);
}

export function purgeRepository(d: Driver): ProjectPurgeRepo {
  const releaseSource = (project: string) =>
    gsi("entity-list", 7, indexPartition("releases", project));

  async function issues(project: string, limit: number) {
    const seen = new Set<string>();
    const size = Math.min(100, limit + 1);
    const { items, more } = await take(
      concat(
        ...["unresolved", "resolved", "ignored"].map((status) =>
          liveRows(
            d,
            gsi("issue-last", 4, issueStatusPartition(project, status)),
            size,
            seen,
          ),
        ),
      ),
      limit,
    );
    const rows = items.flatMap((item) => {
      const issue = itemData<Issue>(item);
      return issue && issue.projectId === project ? [{ item, issue }] : [];
    });
    // 1. hourly buckets, facet counters and totals; 2. the id pointer; 3. the issue row last.
    await inGroups(rows, async ({ issue }) => {
      const keys = await Promise.all([
        partitionKeys(d, bucketKey(project, issue.id)),
        ...FACET_KEYS.map((key) =>
          partitionKeys(d, facetValueKey(project, issue.id, key)),
        ),
      ]);
      await deleteKeys(d, [
        ...keys.flat(),
        primary(facetTotalsKey(project, issue.id)),
      ]);
    });
    await deleteKeys(
      d,
      rows.map(({ issue }) =>
        primary(issuePointerKey(issue.id), issuePointerSort(project)),
      ),
    );
    await deleteKeys(
      d,
      rows.map(({ issue }) => primary(issueKey(project, issue.id))),
    );
    const hasMore = more && rows.length > 0;
    if (!hasMore)
      await deleteKeys(
        d,
        (
          await Promise.all(
            projectBucketKeys(project).map((pk) => partitionKeys(d, pk)),
          )
        ).flat(),
      );
    return { deleted: rows.length, hasMore };
  }

  async function releases(project: string, limit: number) {
    const { items, more } = await take(
      liveRows(
        d,
        releaseSource(project),
        Math.min(100, limit + 1),
        new Set<string>(),
      ),
      limit,
    );
    const rows = items.flatMap((item) => {
      const release = itemData<Release>(item);
      return release ? [{ item, release }] : [];
    });
    // The version marker goes first: the release row stays the index of a crashed purge, and a
    // marker without its row would be unreachable (and block the version for another release).
    await deleteKeys(
      d,
      rows.map(({ release }) =>
        primary(partition("RELEASE", project, release.version)),
      ),
    );
    await deleteKeys(
      d,
      rows.map(({ item }) => keyOf(item)),
    );
    return { deleted: rows.length, hasMore: more && rows.length > 0 };
  }

  /** Bundle rows: pending (GSI3), being deleted, then those of each release (one Query each). */
  async function* bundleRows(
    project: string,
    pageSize: number,
  ): AsyncGenerator<Item> {
    const seen = new Set<string>();
    yield* liveRows(
      d,
      gsi("issue-id", 3, pendingPartition(project)),
      pageSize,
      seen,
    );
    yield* liveRows(
      d,
      gsi("entity-list", 7, deletingPartition(project)),
      pageSize,
      seen,
    );
    // Release IDs come from the GSI7 sort keys, so a release costs one Query and no hydration.
    let start: Item | undefined;
    const source = releaseSource(project);
    do {
      const result = await queryIndex(d, {
        TableName: d.table,
        IndexName: source.index,
        KeyConditionExpression: "#h = :h",
        ExpressionAttributeNames: { "#h": source.hashAttribute },
        ExpressionAttributeValues: { ":h": s(source.hash) },
        Limit: 100,
        ...(start ? { ExclusiveStartKey: start } : {}),
      });
      for (const row of (result.Items ?? []) as Item[]) {
        const sort = row[source.rangeAttribute]?.S;
        if (!sort) continue;
        yield* liveRows(
          d,
          gsi(
            "entity-list",
            7,
            bundleReleasePartition(project, decodeComponent(sort)),
          ),
          pageSize,
          seen,
        );
      }
      start = result.LastEvaluatedKey as Item | undefined;
    } while (start);
  }

  async function bundles(project: string, limit: number) {
    const { items, more } = await take(
      bundleRows(project, Math.min(100, limit + 1)),
      limit,
    );
    // Per bundle: its debug-ID markers and chunk items, then the bundle row last.
    await inGroups(items, async (item) => {
      const key = item.PK?.S ?? "";
      for (const chunk of await partitionItems(d, key, "CHUNK|")) {
        const ids = itemData<string[]>(chunk) ?? [];
        // Markers first, then the chunk that names them.
        await deleteKeys(
          d,
          ids.map((id) => primary(debugMarkerKey(project, id))),
        );
        await deleteKeys(d, [keyOf(chunk)]);
      }
    });
    await deleteKeys(d, items.map(keyOf));
    return { deleted: items.length, hasMore: more && items.length > 0 };
  }

  async function keys(project: string, limit: number) {
    const { items, more } = await take(
      liveRows(
        d,
        gsi("entity-list", 7, indexPartition("keys", project)),
        Math.min(100, limit + 1),
        new Set<string>(),
      ),
      limit,
    );
    if (items.length)
      await deleteKeys(d, [
        // The active-key guard names a key by public key; it goes with them.
        primary(ownerKey("active", project)),
        ...items.flatMap((item) => {
          const key = itemData<{ id: string }>(item);
          return key ? [primary(ownerKey("project-key", key.id))] : [];
        }),
      ]);
    await deleteKeys(d, items.map(keyOf));
    return { deleted: items.length, hasMore: more && items.length > 0 };
  }

  /** Erasure ledger (every state), then subject manifests, then the archive state last. */
  async function* metaRows(
    project: string,
    pageSize: number,
  ): AsyncGenerator<Item> {
    const seen = new Set<string>();
    yield* liveRows(
      d,
      gsi("erasure-project", 9, projectHash(project)),
      pageSize,
      seen,
    );
    yield* liveRows(
      d,
      gsi("entity-list", 7, manifestIndex(project, "x").partition),
      pageSize,
      seen,
    );
    const state = await d.request("GetItem", {
      TableName: d.table,
      Key: primary(archivePk(project)),
      ConsistentRead: true,
    });
    if (state.Item) yield state.Item as Item;
  }

  async function meta(project: string, limit: number) {
    const { items, more } = await take(
      metaRows(project, Math.min(100, limit + 1)),
      limit,
    );
    // Rows come in dependency order; the lease row is deleted only after the manifests above it
    // (a later chunk, never the same BatchWriteItem), so a fenced holder cannot publish into a
    // project whose manifests are gone.
    const state = archivePk(project);
    await deleteKeys(
      d,
      items.filter((item) => item.PK?.S !== state).map(keyOf),
    );
    await deleteKeys(
      d,
      items.filter((item) => item.PK?.S === state).map(keyOf),
    );
    return { deleted: items.length, hasMore: more && items.length > 0 };
  }

  return {
    deleteFamily: async (
      projectId: ProjectId,
      family: PurgeFamily,
      options,
    ) => {
      const { limit } = options;
      if (!Number.isSafeInteger(limit) || limit < 1)
        throw new RangeError("limit must be a positive integer");
      switch (family) {
        case "issues":
          return issues(projectId, limit);
        case "releases":
          return releases(projectId, limit);
        case "bundles":
          return bundles(projectId, limit);
        case "keys":
          return keys(projectId, limit);
        case "meta":
          return meta(projectId, limit);
        default:
          throw new UnsupportedQueryError(
            `Unknown purge family ${String(family)}`,
          );
      }
    },
  };
}
