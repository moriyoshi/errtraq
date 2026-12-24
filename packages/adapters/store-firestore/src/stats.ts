import type {
  FacetKey,
  IssueStatsRepo,
  StatsIncrements,
  Timestamp,
} from "@moriyoshi/errtraq-core";
import {
  assertFacetKey,
  assertFacetLimit,
  assertStatsRange,
  DAY_MS,
  FACET_KEYS,
  HOUR_MS,
  PROJECT_STATS_SHARDS,
  projectStatsShard,
  STATS_RETENTION_DAYS,
} from "@moriyoshi/errtraq-core/store";
import {
  encodeFields,
  type FirestoreClient,
  FsTimestamp,
  type Transaction,
  type Write,
} from "@moriyoshi/errtraq-firestore-rest";
import { field, naturalKey, pageQuery, segment } from "./base.js";
import { issuePath } from "./issues.js";

const projectParent = (project: string) => `projects/${segment(project)}`;

export const bucketPath = (project: string, issue: string, hour: string) =>
  `${issuePath(project, issue)}/statsHours/${hour}`;
/**
 * The project-wide counter: one document per (shard, hour) in `statsProjectHours` under the
 * project, never under an issue. A separate collection keeps per-issue reads and the issue
 * subcollection walks untouched, and has its own TTL policy. Sharded by the issue id (core's
 * `projectStatsShard`) because Firestore sustains about one write per second per document.
 */
export const PROJECT_HOURS_COLLECTION = "statsProjectHours";
export const projectBucketPath = (
  project: string,
  shard: number,
  hour: string,
) => `${projectParent(project)}/${PROJECT_HOURS_COLLECTION}/${shard}|${hour}`;
export const facetPath = async (
  project: string,
  issue: string,
  key: string,
  value: string,
) =>
  `${issuePath(project, issue)}/statsFacets/${await naturalKey("stats-facet", key, value)}`;
export const totalPath = (project: string, issue: string, key: string) =>
  `${issuePath(project, issue)}/statsFacetTotals/${key}`;

/**
 * 10 events + issue + pointer + 10 hours + 10 project-hour shard documents (a group is one
 * issue, so one shard and at most one document per distinct hour) + 70 values + 7 totals
 * = 109 writes.
 */
export const MAX_RECORD_WRITES =
  10 + 1 + 1 + 10 + 10 + 10 * FACET_KEYS.length + FACET_KEYS.length;

const expiresAtOf = (hour: string) =>
  new FsTimestamp(
    new Date(
      Date.parse(hour) + STATS_RETENTION_DAYS * DAY_MS + HOUR_MS,
    ).toISOString(),
  );

export async function statsWrites(
  tx: Transaction,
  project: string,
  issue: string,
  increments: StatsIncrements,
): Promise<Write[]> {
  const writes: Write[] = increments.hours.map(({ hour, count }) => ({
    kind: "set",
    path: bucketPath(project, issue, hour),
    fields: encodeFields({ hour, expiresAt: expiresAtOf(hour) }),
    mask: ["hour", "expiresAt"],
    increments: [{ field: "count", by: count }],
  }));
  // The project-wide counter, aggregated per (shard, hour) like the buckets above.
  const shard = projectStatsShard(issue as never);
  for (const { hour, count } of increments.hours)
    writes.push({
      kind: "set",
      path: projectBucketPath(project, shard, hour),
      fields: encodeFields({ shard, hour, expiresAt: expiresAtOf(hour) }),
      mask: ["shard", "hour", "expiresAt"],
      increments: [{ field: "count", by: count }],
    });
  const paths = await Promise.all(
    increments.facets.map((f) => facetPath(project, issue, f.key, f.value)),
  );
  const existing = paths.length ? await tx.batchGet(paths) : [];
  const totals = new Map<FacetKey, { count: number; values: number }>();
  increments.facets.forEach((facet, i) => {
    writes.push({
      kind: "set",
      path: paths[i] as string,
      fields: encodeFields({ key: facet.key, value: facet.value }),
      mask: ["key", "value"],
      increments: [{ field: "count", by: facet.count }],
    });
    const total = totals.get(facet.key) ?? { count: 0, values: 0 };
    total.count += facet.count;
    if (!existing[i]) total.values++;
    totals.set(facet.key, total);
  });
  for (const [key, total] of totals)
    writes.push({
      kind: "set",
      path: totalPath(project, issue, key),
      fields: encodeFields({ key }),
      mask: ["key"],
      increments: [
        { field: "totalCount", by: total.count },
        { field: "totalValues", by: total.values },
      ],
    });
  return writes;
}

function numberField(doc: Parameters<typeof field>[0], name: string): number {
  const n = field(doc, name);
  if (typeof n !== "number" || !Number.isSafeInteger(n))
    throw new Error("Invalid statistics counter");
  return n;
}

export function statsRepository(client: FirestoreClient): IssueStatsRepo {
  const tagValues: IssueStatsRepo["tagValues"] = async (
    project,
    issue,
    key,
    options,
  ) => {
    assertFacetKey(key);
    return pageQuery(client, {
      query: {
        parent: issuePath(project, issue),
        collection: "statsFacets",
        where: [{ field: "key", op: "EQUAL", value: { stringValue: key } }],
        orderBy: [
          { field: "count", direction: "DESC" },
          { field: "value", direction: "ASC" },
        ],
      },
      scope: JSON.stringify(["stats-facets", project, issue, key]),
      cursor: options?.cursor,
      limit: options?.limit,
      read: (doc) => {
        const value = field(doc, "value");
        if (typeof value !== "string") throw new Error("Invalid facet value");
        return { value, count: numberField(doc, "count") };
      },
    });
  };
  return {
    expiry: "ttl",
    async series(project, issueIds, range) {
      assertStatsRange(issueIds, range);
      const ids = [...new Set(issueIds)];
      const rows = new Map<string, Array<{ hour: Timestamp; count: number }>>();
      for (let i = 0; i < ids.length; i += 10)
        await Promise.all(
          ids.slice(i, i + 10).map(async (issue) => {
            const docs =
              range.from === range.to
                ? []
                : await client.runQuery({
                    parent: issuePath(project, issue),
                    collection: "statsHours",
                    where: [
                      {
                        field: "hour",
                        op: "GREATER_THAN_OR_EQUAL",
                        value: { stringValue: range.from },
                      },
                      {
                        field: "hour",
                        op: "LESS_THAN",
                        value: { stringValue: range.to },
                      },
                    ],
                    orderBy: [{ field: "hour", direction: "ASC" }],
                    limit: 31 * 24,
                  });
            rows.set(
              issue,
              docs.map((doc) => {
                const hour = field(doc, "hour");
                if (typeof hour !== "string")
                  throw new Error("Invalid statistics hour");
                return {
                  hour: hour as Timestamp,
                  count: numberField(doc, "count"),
                };
              }),
            );
          }),
        );
      return ids.map((issueId) => ({
        issueId,
        buckets: rows.get(issueId) ?? [],
      }));
    },
    async projectSeries(project, range) {
      assertStatsRange([], range);
      if (range.from === range.to) return [];
      // One single-field range query over every shard (no composite index); at most
      // 16 shards x 31 days x 24 hours documents.
      const docs = await client.runQuery({
        parent: projectParent(project),
        collection: PROJECT_HOURS_COLLECTION,
        where: [
          {
            field: "hour",
            op: "GREATER_THAN_OR_EQUAL",
            value: { stringValue: range.from },
          },
          { field: "hour", op: "LESS_THAN", value: { stringValue: range.to } },
        ],
        orderBy: [{ field: "hour", direction: "ASC" }],
        limit: PROJECT_STATS_SHARDS * (STATS_RETENTION_DAYS * 24 + 1),
      });
      const sums = new Map<string, number>();
      for (const doc of docs) {
        const hour = field(doc, "hour");
        if (typeof hour !== "string")
          throw new Error("Invalid statistics hour");
        sums.set(hour, (sums.get(hour) ?? 0) + numberField(doc, "count"));
      }
      return [...sums]
        .filter(([, count]) => count > 0)
        .sort((a, b) => (a[0] < b[0] ? -1 : 1))
        .map(([hour, count]) => ({ hour: hour as Timestamp, count }));
    },
    async tagFacets(project, issue, options) {
      assertFacetLimit(options.limit);
      const docs = await client.batchGet(
        FACET_KEYS.map((key) => totalPath(project, issue, key)),
      );
      return Promise.all(
        FACET_KEYS.flatMap((key, i) => {
          const doc = docs[i];
          return doc
            ? [
                tagValues(project, issue, key, { limit: options.limit }).then(
                  (page) => ({
                    key,
                    totalValues: numberField(doc, "totalValues"),
                    totalCount: numberField(doc, "totalCount"),
                    topValues: page.items,
                  }),
                ),
              ]
            : [];
        }),
      );
    },
    tagValues,
    // TTL expiry: Firestore deletes per-issue and project-wide buckets alike (both carry
    // `expiresAt`), so there is nothing to sweep.
    async deleteBefore() {
      return { deleted: 0, hasMore: false };
    },
  };
}
