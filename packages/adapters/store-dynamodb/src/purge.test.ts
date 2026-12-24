import { readFileSync } from "node:fs";
import type { ProjectId } from "@moriyoshi/errtraq-core";
import { FACET_KEYS } from "@moriyoshi/errtraq-core/store";
import { describe, expect, it } from "vitest";
import {
  bundleReleasePartition,
  debugMarkerKey,
  deletingPartition,
  pendingPartition,
} from "./bundles.js";
import { issueKey, issuePointerKey, issuePointerSort } from "./issues.js";
import { partition, sortKey } from "./keys.js";
import { archivePk, manifestIndex, projectHash } from "./meta.js";
import { indexPartition, ownerKey } from "./projects.js";
import { purgeRepository } from "./purge.js";
import { issueStatusPartition } from "./record-event.js";
import type { Driver, Item } from "./repository-base.js";
import { s } from "./repository-base.js";
import {
  bucketKey,
  facetTotalsKey,
  facetValueKey,
  projectBucketKey,
} from "./stats.js";

/** An in-memory table that serves just what the purge issues and records every action. */
function fakeTable() {
  const rows = new Map<string, Item>();
  const actions: string[] = [];
  const deleted: string[] = [];
  const deletedKeys: string[] = [];
  const id = (PK?: string, SK?: string) => `${PK}\u0000${SK}`;
  const put = (item: Item) => {
    rows.set(id(item.PK?.S, item.SK?.S), item);
  };
  const driver: Driver = {
    table: "t",
    async request(action, input) {
      actions.push(action);
      const names = (input.ExpressionAttributeNames ?? {}) as Record<
        string,
        string
      >;
      const values = (input.ExpressionAttributeValues ?? {}) as Record<
        string,
        { S: string }
      >;
      if (action === "Query") {
        const index = typeof input.IndexName === "string";
        const hashAttribute = index ? (names["#h"] as string) : "PK";
        const prefix = values[":sk"]?.S;
        const hash = (values[":h"] ?? values[":pk"])?.S;
        let found = [...rows.values()]
          .filter((row) => row[hashAttribute]?.S === hash)
          .filter((row) => !prefix || row.SK?.S?.startsWith(prefix))
          .sort((a, b) => (a.SK?.S ?? "").localeCompare(b.SK?.S ?? ""));
        const from = input.ExclusiveStartKey as Item | undefined;
        if (from)
          found = found.slice(
            found.findIndex(
              (row) => row.PK?.S === from.PK?.S && row.SK?.S === from.SK?.S,
            ) + 1,
          );
        const limit = typeof input.Limit === "number" ? input.Limit : 1000;
        const page = found.slice(0, limit);
        return {
          Items: page,
          ...(found.length > limit
            ? { LastEvaluatedKey: page.at(-1) as Item }
            : {}),
        };
      }
      if (action === "GetItem") {
        const key = input.Key as Item;
        const row = rows.get(id(key.PK?.S, key.SK?.S));
        return row ? { Item: row } : {};
      }
      if (action === "BatchGetItem") {
        const request = (input.RequestItems as Record<string, { Keys: Item[] }>)
          .t;
        return {
          Responses: {
            t: (request?.Keys ?? []).flatMap((key) => {
              const row = rows.get(id(key.PK?.S, key.SK?.S));
              return row ? [row] : [];
            }),
          },
        };
      }
      if (action === "BatchWriteItem") {
        const writes = (
          input.RequestItems as Record<
            string,
            Array<{ DeleteRequest: { Key: Item } }>
          >
        ).t;
        expect(writes?.length).toBeLessThanOrEqual(25);
        for (const { DeleteRequest } of writes ?? []) {
          const key = id(DeleteRequest.Key.PK?.S, DeleteRequest.Key.SK?.S);
          rows.delete(key);
          deleted.push(DeleteRequest.Key.PK?.S ?? "");
          deletedKeys.push(key);
        }
        return {};
      }
      throw new Error(`Unexpected ${action}`);
    },
  };
  return { rows, actions, deleted, deletedKeys, put, driver };
}

const ISSUE = "issue-1";
function seed(put: (item: Item) => void, project: string) {
  const row = (PK: string, SK = "DATA", extra: Item = {}): Item => ({
    PK: s(PK),
    SK: s(SK),
    ...extra,
  });
  const group = issueStatusPartition(project, "unresolved");
  put(
    row(issueKey(project, ISSUE), "DATA", {
      data: s(JSON.stringify({ id: ISSUE, projectId: project })),
      GSI4PK: s(group),
      GSI4SK: s("a"),
    }),
  );
  put(row(bucketKey(project, ISSUE), "2026-01-01"));
  put(row(bucketKey(project, ISSUE), "2026-01-02"));
  // Reserved project-counter shards: named by no issue, not counted by the issues family.
  for (const shard of [0, 3, 15])
    put(row(projectBucketKey(project, shard), "2026-01-01"));
  put(row(projectBucketKey(project, 3), "2026-01-02"));
  for (const key of FACET_KEYS)
    put(row(facetValueKey(project, ISSUE, key), "v"));
  put(row(facetTotalsKey(project, ISSUE)));
  put(row(issuePointerKey(ISSUE), issuePointerSort(project)));
  put(
    row(partition("REL", project, "r1"), "DATA", {
      data: s(JSON.stringify({ id: "r1", projectId: project, version: "1.0" })),
      GSI7PK: s(indexPartition("releases", project)),
      GSI7SK: s(sortKey("r1")),
    }),
  );
  put(row(partition("RELEASE", project, "1.0")));
  const bundle = partition("BUNDLE", project, "b1");
  put(
    row(bundle, "DATA", {
      data: s("{}"),
      GSI7PK: s(bundleReleasePartition(project, "r1")),
      GSI7SK: s(sortKey("b1")),
    }),
  );
  put(row(bundle, "CHUNK|x", { data: s(JSON.stringify(["d1", "d2"])) }));
  for (const debug of ["d1", "d2"]) put(row(debugMarkerKey(project, debug)));
  const pending = partition("BUNDLE", project, "b2");
  put(
    row(pending, "DATA", {
      data: s("{}"),
      GSI3PK: s(pendingPartition(project)),
      GSI3SK: s("p"),
    }),
  );
  const deleting = partition("BUNDLE", project, "b3");
  put(
    row(deleting, "DATA", {
      data: s("{}"),
      GSI7PK: s(deletingPartition(project)),
      GSI7SK: s(sortKey("b3")),
    }),
  );
  put(
    row(partition("KEY", `pk-${project}`), "DATA", {
      data: s(JSON.stringify({ id: `k-${project}`, projectId: project })),
      GSI7PK: s(indexPartition("keys", project)),
      GSI7SK: s(sortKey(`k-${project}`)),
    }),
  );
  put(row(ownerKey("project-key", `k-${project}`)));
  put(row(ownerKey("active", project)));
  put(
    row(partition("ERASURE", project, "e1"), "DATA", {
      GSI9PK: s(projectHash(project)),
      GSI9SK: s(sortKey("e1")),
    }),
  );
  const manifest = manifestIndex(project, "2026-01-01");
  put(
    row(partition("SUBJECTMANIFEST", project, "2026-01-01"), "DATA", {
      GSI7PK: s(manifest.partition),
      GSI7SK: s(manifest.sort),
    }),
  );
  put(row(archivePk(project)));
  // Never purged: the project record, its slug marker and an event.
  put(row(partition("PROJECT", project)));
  put(row(partition("PROJECTSLUG", "org", `slug-${project}`)));
  put(row(partition("EV", project, "e")));
}

/** The prefixes a policy statement names, from the module source (`BatchWriteItem` statement). */
function policyDeletePrefixes(): string[] {
  const source = readFileSync(
    new URL("../../../../infra/modules/aws/dynamodb/main.tf", import.meta.url),
    "utf8",
  );
  const block = source.slice(
    source.indexOf("project-purge = "),
    source.indexOf("kv-delete = "),
  );
  const line = block
    .split("\n")
    .find((entry) => entry.includes('["dynamodb:BatchWriteItem"]'));
  return [...(line ?? "").matchAll(/"([A-Z]+\|)\*"/g)].map(
    (match) => match[1] as string,
  );
}

describe("project purge key coverage", () => {
  const target = "1" as ProjectId;
  const neighbour = "2" as ProjectId;

  it("deletes exactly the items a project owns, by Query only, inside the policy's prefixes", async () => {
    const table = fakeTable();
    seed(table.put, target);
    const neighbourRows: string[] = [];
    seed((item) => {
      table.put(item);
      neighbourRows.push(`${item.PK?.S}\u0000${item.SK?.S}`);
    }, neighbour);
    const neighbourKeys = new Set(
      neighbourRows.map((key) => key.split("\u0000")[0] as string),
    );
    const neighbourExtra = new Set(neighbourRows).size;
    const purge = purgeRepository(table.driver);
    const counts: Record<string, number> = {};
    for (const family of [
      "issues",
      "bundles",
      "releases",
      "keys",
      "meta",
    ] as const) {
      const result = await purge.deleteFamily(target, family, { limit: 100 });
      expect(result.hasMore).toBe(false);
      counts[family] = result.deleted;
    }
    expect(counts).toEqual({
      issues: 1,
      bundles: 3,
      releases: 1,
      keys: 1,
      meta: 3,
    });
    expect(table.actions).not.toContain("Scan");
    expect(new Set(table.actions)).toEqual(
      new Set(["Query", "GetItem", "BatchGetItem", "BatchWriteItem"]),
    );
    // What remains of the target is what is not purged, and the neighbour is whole.
    expect(
      new Set(
        [...table.rows.values()]
          .map((row) => row.PK?.S ?? "")
          .filter((key) => !neighbourKeys.has(key)),
      ),
    ).toEqual(
      new Set([
        partition("PROJECT", target),
        partition("PROJECTSLUG", "org", `slug-${target}`),
        partition("EV", target, "e"),
      ]),
    );
    expect(table.rows.size).toBe(neighbourExtra + 3);
    // Every deleted partition key sits under a prefix the IAM policy allows, and every prefix
    // the policy allows is used by the purge.
    const allowed = policyDeletePrefixes();
    expect(allowed.length).toBeGreaterThan(10);
    const used = new Set(table.deleted.map((key) => `${key.split("|")[0]}|`));
    for (const p of used) expect(allowed).toContain(p);
    for (const p of allowed) expect(used).toContain(p);
    expect(allowed).not.toContain("EV|");
    expect(allowed).not.toContain("PROJECT|");
    // The neighbour's items are untouched.
    for (const key of neighbourRows) expect(table.rows.has(key)).toBe(true);
  });

  it("deletes the reserved project-counter partitions with the last issues call only", async () => {
    const table = fakeTable();
    seed(table.put, target);
    const second = "issue-2";
    table.put({
      PK: s(issueKey(target, second)),
      SK: s("DATA"),
      data: s(JSON.stringify({ id: second, projectId: target })),
      GSI4PK: s(issueStatusPartition(target, "unresolved")),
      GSI4SK: s("b"),
    });
    const shardRows = () =>
      [...table.rows.values()].filter((row) =>
        row.PK?.S?.startsWith(`${partition("HB", target)}|~`),
      ).length;
    const purge = purgeRepository(table.driver);
    expect(shardRows()).toBe(4);
    expect(await purge.deleteFamily(target, "issues", { limit: 1 })).toEqual({
      deleted: 1,
      hasMore: true,
    });
    expect(shardRows()).toBe(4);
    expect(await purge.deleteFamily(target, "issues", { limit: 1 })).toEqual({
      deleted: 1,
      hasMore: false,
    });
    expect(shardRows()).toBe(0);
  });

  it("deletes the project-counter partitions even when the project has no issue", async () => {
    const table = fakeTable();
    table.put({
      PK: s(projectBucketKey(target, 7)),
      SK: s("2026-01-01"),
    });
    const purge = purgeRepository(table.driver);
    expect(await purge.deleteFamily(target, "issues", { limit: 5 })).toEqual({
      deleted: 0,
      hasMore: false,
    });
    expect(table.rows.size).toBe(0);
  });

  it("deletes a family's dependents before its primary row and a limit bounds the primary rows", async () => {
    const table = fakeTable();
    seed(table.put, target);
    const purge = purgeRepository(table.driver);
    const first = await purge.deleteFamily(target, "bundles", { limit: 1 });
    expect(first).toEqual({ deleted: 1, hasMore: true });
    expect(table.deletedKeys).toHaveLength(1);
    await purge.deleteFamily(target, "bundles", { limit: 100 });
    // Within the bundle with markers: markers, then its chunk, then its row.
    const at = (key: string) => table.deletedKeys.indexOf(key);
    const bundle = partition("BUNDLE", target, "b1");
    expect(at(`${debugMarkerKey(target, "d1")}\u0000DATA`)).toBeLessThan(
      at(`${bundle}\u0000CHUNK|x`),
    );
    expect(at(`${bundle}\u0000CHUNK|x`)).toBeLessThan(
      at(`${bundle}\u0000DATA`),
    );
    expect(await purge.deleteFamily(target, "bundles", { limit: 100 })).toEqual(
      { deleted: 0, hasMore: false },
    );
    await expect(
      purge.deleteFamily(target, "keys", { limit: 0 }),
    ).rejects.toBeInstanceOf(RangeError);
  });

  it("leaves the archive state for last in meta", async () => {
    const table = fakeTable();
    seed(table.put, target);
    const purge = purgeRepository(table.driver);
    expect(await purge.deleteFamily(target, "meta", { limit: 2 })).toEqual({
      deleted: 2,
      hasMore: true,
    });
    expect(table.rows.has(`${archivePk(target)}\u0000DATA`)).toBe(true);
    expect(await purge.deleteFamily(target, "meta", { limit: 2 })).toEqual({
      deleted: 1,
      hasMore: false,
    });
    expect(table.rows.has(`${archivePk(target)}\u0000DATA`)).toBe(false);
  });
});
