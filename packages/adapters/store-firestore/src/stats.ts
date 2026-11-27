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
  STATS_RETENTION_DAYS,
} from "@moriyoshi/errtraq-core/store";
import {
  encodeFields,
  type FirestoreClient,
  FsTimestamp,
  type Transaction,
  type Write,
} from "@moriyoshi/errtraq-firestore-rest";
import { field, naturalKey, pageQuery } from "./base.js";
import { issuePath } from "./issues.js";

export const bucketPath = (project: string, issue: string, hour: string) =>
  `${issuePath(project, issue)}/statsHours/${hour}`;
export const facetPath = async (
  project: string,
  issue: string,
  key: string,
  value: string,
) =>
  `${issuePath(project, issue)}/statsFacets/${await naturalKey("stats-facet", key, value)}`;
export const totalPath = (project: string, issue: string, key: string) =>
  `${issuePath(project, issue)}/statsFacetTotals/${key}`;

/** 10 events + issue + pointer + 10 hours + 70 values + 7 totals = 99 writes. */
export const MAX_RECORD_WRITES =
  10 + 1 + 1 + 10 + 10 * FACET_KEYS.length + FACET_KEYS.length;

export async function statsWrites(
  tx: Transaction,
  project: string,
  issue: string,
  increments: StatsIncrements,
): Promise<Write[]> {
  const writes: Write[] = increments.hours.map(({ hour, count }) => ({
    kind: "set",
    path: bucketPath(project, issue, hour),
    fields: encodeFields({
      hour,
      expiresAt: new FsTimestamp(
        new Date(
          Date.parse(hour) + STATS_RETENTION_DAYS * DAY_MS + HOUR_MS,
        ).toISOString(),
      ),
    }),
    mask: ["hour", "expiresAt"],
    increments: [{ field: "count", by: count }],
  }));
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
    async deleteBefore() {
      return { deleted: 0, hasMore: false };
    },
  };
}
