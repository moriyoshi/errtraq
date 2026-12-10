import { expect, it } from "vitest";
import { deletingPartition } from "./bundles.js";
import { DynamoStoreError } from "./errors.js";
import { partition, sortKey } from "./keys.js";
import { manifestIndex } from "./meta.js";
import {
  backfillDeletingBundleIndexes,
  backfillSubjectManifestIndexes,
} from "./purge-backfill.js";
import type { Driver, Item } from "./repository-base.js";
import { s } from "./repository-base.js";

/** An in-memory table that honours the one condition shape the backfill writes. */
function table(items: Record<string, Item>) {
  const requests: { action: string; input: Record<string, unknown> }[] = [];
  const driver: Driver = {
    table: "table",
    request: async (action, input) => {
      requests.push({ action, input });
      const key = (input.Key as Item).PK?.S as string;
      if (action === "GetItem") return items[key] ? { Item: items[key] } : {};
      if (action !== "UpdateItem") throw new Error(`unexpected ${action}`);
      const item = items[key];
      const condition = String(input.ConditionExpression);
      const names = input.ExpressionAttributeNames as Record<string, string>;
      const values = input.ExpressionAttributeValues as Record<
        string,
        { S: string }
      >;
      if (
        !item ||
        item.GSI7PK ||
        (condition.includes("attribute_exists(#deleting)") && !item.deleting)
      )
        throw new DynamoStoreError("no", "ConditionalCheckFailedException");
      expect(names["#g7pk"]).toBe("GSI7PK");
      item.GSI7PK = values[":g7pk"] as Item[string];
      item.GSI7SK = values[":g7sk"] as Item[string];
      item.revision = values[":revision"] as Item[string];
      return {};
    },
  };
  return { driver, requests, items };
}

const manifestKey = (p: string, day: string) =>
  partition("SUBJECTMANIFEST", p, day);
const bundleKey = (p: string, id: string) => partition("BUNDLE", p, id);

it("indexes legacy subject manifests, leaves indexed ones and skips absent days, then is a no-op", async () => {
  const indexed = manifestIndex("1", "2026-01-02");
  const { driver, requests, items } = table({
    [manifestKey("1", "2026-01-01")]: { revision: s("r0") },
    [manifestKey("1", "2026-01-02")]: {
      revision: s("r1"),
      GSI7PK: s(indexed.partition),
      GSI7SK: s(indexed.sort),
    },
  });
  const inventory = [
    { projectId: "1", day: "2026-01-01" },
    { projectId: "1", day: "2026-01-02" },
    { projectId: "1", day: "2026-01-03" },
    { projectId: "1", day: "2026-01-01" },
  ];
  expect(
    await backfillSubjectManifestIndexes(driver, inventory, { execute: true }),
  ).toEqual({
    missingIndex: 1,
    updated: 1,
    unchanged: 1,
    missing: 1,
    notDeleting: 0,
  });
  const fixed = items[manifestKey("1", "2026-01-01")];
  expect(fixed?.GSI7PK?.S).toBe(manifestIndex("1", "2026-01-01").partition);
  expect(fixed?.GSI7SK?.S).toBe(sortKey("2026-01-01"));
  expect(fixed?.revision?.S).not.toBe("r0");
  expect(items[manifestKey("1", "2026-01-02")]?.revision?.S).toBe("r1");
  expect(requests.map((r) => r.action).sort()).toEqual([
    "GetItem",
    "GetItem",
    "GetItem",
    "UpdateItem",
  ]);
  // The update never creates an item and never overwrites an existing entry.
  const update = requests.find((r) => r.action === "UpdateItem")?.input;
  expect(update?.ConditionExpression).toContain("attribute_exists(#pk)");
  expect(update?.ConditionExpression).toContain("attribute_not_exists(#g7pk)");
  requests.length = 0;
  expect(
    await backfillSubjectManifestIndexes(driver, inventory, { execute: true }),
  ).toEqual({
    missingIndex: 0,
    updated: 0,
    unchanged: 2,
    missing: 1,
    notDeleting: 0,
  });
  expect(requests.some((r) => r.action === "UpdateItem")).toBe(false);
});

it("a dry run counts and writes nothing", async () => {
  const { driver, requests, items } = table({
    [manifestKey("1", "2026-01-01")]: { revision: s("r0") },
  });
  expect(
    await backfillSubjectManifestIndexes(driver, [
      { projectId: "1", day: "2026-01-01" },
    ]),
  ).toMatchObject({ missingIndex: 1, updated: 0 });
  expect(items[manifestKey("1", "2026-01-01")]?.GSI7PK).toBeUndefined();
  expect(requests.every((r) => r.action === "GetItem")).toBe(true);
});

it("rejects a malformed manifest day", async () => {
  await expect(
    backfillSubjectManifestIndexes(table({}).driver, [
      { projectId: "1", day: "yesterday" },
    ]),
  ).rejects.toBeInstanceOf(TypeError);
});

it("indexes only deleting bundles, leaves indexed and live ones, skips absent ones, then is a no-op", async () => {
  const target = deletingPartition("1");
  const { driver, requests, items } = table({
    [bundleKey("1", "legacy")]: { revision: s("r0"), deleting: s("1") },
    [bundleKey("1", "indexed")]: {
      revision: s("r1"),
      deleting: s("1"),
      GSI7PK: s(target),
      GSI7SK: s(sortKey("indexed")),
    },
    [bundleKey("1", "live")]: { revision: s("r2") },
  });
  const inventory = ["legacy", "indexed", "live", "gone", "legacy"].map(
    (bundleId) => ({ projectId: "1", bundleId }),
  );
  expect(
    await backfillDeletingBundleIndexes(driver, inventory, { execute: true }),
  ).toEqual({
    missingIndex: 1,
    updated: 1,
    unchanged: 1,
    missing: 1,
    notDeleting: 1,
  });
  expect(items[bundleKey("1", "legacy")]?.GSI7PK?.S).toBe(target);
  expect(items[bundleKey("1", "legacy")]?.GSI7SK?.S).toBe(sortKey("legacy"));
  expect(items[bundleKey("1", "live")]?.GSI7PK).toBeUndefined();
  expect(items[bundleKey("1", "live")]?.revision?.S).toBe("r2");
  const update = requests.find((r) => r.action === "UpdateItem")?.input;
  expect(update?.ConditionExpression).toContain("attribute_exists(#deleting)");
  requests.length = 0;
  expect(
    await backfillDeletingBundleIndexes(driver, inventory, { execute: true }),
  ).toMatchObject({ updated: 0, unchanged: 2, notDeleting: 1, missing: 1 });
  expect(requests.some((r) => r.action === "UpdateItem")).toBe(false);
});

it("rereads after losing a race and counts what the other writer did", async () => {
  const { driver, items } = table({
    [bundleKey("1", "b")]: { revision: s("r0"), deleting: s("1") },
  });
  const original = driver.request;
  let raced = false;
  driver.request = async (action, input) => {
    if (action === "UpdateItem" && !raced) {
      raced = true;
      // Another writer indexes the bundle between our read and our update.
      const item = items[bundleKey("1", "b")] as Item;
      item.GSI7PK = s(deletingPartition("1"));
      item.GSI7SK = s(sortKey("b"));
    }
    return original(action, input);
  };
  expect(
    await backfillDeletingBundleIndexes(
      driver,
      [{ projectId: "1", bundleId: "b" }],
      { execute: true },
    ),
  ).toMatchObject({ updated: 0, unchanged: 1 });
});
