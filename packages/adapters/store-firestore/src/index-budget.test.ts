import type { Issue, StoredEvent } from "@moriyoshi/errtraq-core";
import {
  FACET_KEYS,
  MAX_FACET_VALUE_CHARS,
} from "@moriyoshi/errtraq-core/store";
import {
  encodeFields,
  type Fields,
  type Transaction,
  type Value,
} from "@moriyoshi/errtraq-firestore-rest";
import { describe, expect, it } from "vitest";
import { eventFields, eventPath } from "./events.js";
import { compositeIndexes, fieldExemptions } from "./indexes.js";
import { issueFields, issuePath, issuePointerPath } from "./issues.js";
import { statsWrites } from "./stats.js";

// Firestore collection-scope formulas. Path components are strings; a root document has no parent.
const bytes = (s: string) => new TextEncoder().encode(s).length;
const str = (s: string) => bytes(s) + 1;
const docName = (path: string) =>
  path.split("/").reduce((n, s) => n + str(s), 16);
function valueBytes(value: Value): number {
  if ("stringValue" in value)
    return Math.min(bytes(value.stringValue), 1500) + 1;
  if ("integerValue" in value || "doubleValue" in value) return 8;
  if ("timestampValue" in value) return 8;
  throw new Error("Unexpected indexed value type");
}
function indexSizes(path: string, fields: Fields): number[] {
  const parts = path.split("/");
  const collection = parts.at(-2) as string;
  const parent = parts.slice(0, -2).join("/");
  const base = docName(path) + (parent ? docName(parent) : 0) + 32;
  const exempt = new Set(
    fieldExemptions
      .filter((e) => e.collection === collection)
      .map((e) => e.field),
  );
  const sizes: number[] = [];
  for (const [name, value] of Object.entries(fields)) {
    if (exempt.has(name)) continue;
    const size = base + str(name) + valueBytes(value);
    sizes.push(size, size); // ascending and descending single-field indexes
  }
  for (const index of compositeIndexes.filter(
    (item) => item.collection === collection,
  )) {
    const values = index.fields
      .filter((f) => f.field !== "__name__")
      .map((f) => fields[f.field]);
    if (values.every((v) => v !== undefined))
      sizes.push(
        base + values.reduce<number>((n, v) => n + valueBytes(v as Value), 0),
      );
  }
  return sizes;
}

describe("Firestore record index budget", () => {
  it("accounts for the actual document fields and declared indexes at group width ten", async () => {
    const project = "p".repeat(100),
      issue = "i".repeat(100),
      eventId = "e".repeat(100);
    const at = "2026-01-01T00:00:00.000Z";
    const event = {
      projectId: project,
      issueId: issue,
      eventId,
      timestamp: at,
      receivedAt: at,
      level: "error",
      tags: { browser: "x" },
      payload: { breadcrumbs: [{ frames: [{ huge: "x".repeat(5000) }] }] },
    } as unknown as StoredEvent;
    const eventDoc = await eventFields(event);
    expect(Object.keys(eventDoc).sort()).toEqual([
      "data",
      "issueId",
      "payload",
      "receivedAt",
    ]);
    expect(fieldExemptions).toEqual(
      expect.arrayContaining([
        { collection: "events", field: "data" },
        { collection: "events", field: "payload" },
        { collection: "issues", field: "data" },
      ]),
    );
    const issueDoc = issueFields({
      id: issue,
      projectId: project,
      status: "unresolved",
      firstSeen: at,
      lastSeen: at,
      count: 10,
    } as Issue);
    expect(Object.keys(issueDoc).sort()).toEqual([
      "count",
      "data",
      "firstSeen",
      "lastSeen",
      "status",
    ]);
    const tx = {
      batchGet: async (paths: readonly string[]) => paths.map(() => null),
    } as Transaction;
    const value = "x".repeat(255);
    const stats = await statsWrites(tx, project, issue, {
      hours: Array.from({ length: 10 }, (_, i) => ({
        hour: new Date(Date.UTC(2026, 0, 1, i)).toISOString() as never,
        count: 1,
      })),
      facets: FACET_KEYS.flatMap((key) =>
        Array.from({ length: 10 }, (_, i) => ({
          key,
          value: `${value.slice(0, -2)}${String(i).padStart(2, "0")}`,
          count: 1,
        })),
      ),
    });
    expect(MAX_FACET_VALUE_CHARS).toBe(200);
    expect(stats).toHaveLength(87);
    const docs = [
      ...Array.from({ length: 10 }, () => ({
        path: eventPath(project, eventId),
        fields: eventDoc,
      })),
      { path: issuePath(project, issue), fields: issueDoc },
      {
        path: issuePointerPath(project, issue),
        fields: encodeFields({ projectId: project, issueId: issue }),
      },
      ...stats.map((write) => {
        if (write.kind !== "set")
          throw new Error("unexpected statistics write");
        const fields = { ...write.fields };
        for (const increment of write.increments ?? [])
          fields[increment.field] = { integerValue: "1" };
        return { path: write.path, fields };
      }),
    ];
    const byCollection = new Map<
      string,
      { documents: number; entries: number; bytes: number; maxEntry: number }
    >();
    for (const doc of docs) {
      const collection = doc.path.split("/").at(-2) as string;
      const sizes = indexSizes(doc.path, doc.fields);
      const row = byCollection.get(collection) ?? {
        documents: 0,
        entries: 0,
        bytes: 0,
        maxEntry: 0,
      };
      row.documents++;
      row.entries += sizes.length;
      row.bytes += sizes.reduce((a, b) => a + b, 0);
      row.maxEntry = Math.max(row.maxEntry, ...sizes);
      byCollection.set(collection, row);
    }
    const result = Object.fromEntries(byCollection);
    expect(result).toMatchSnapshot();
    const total = [...byCollection.values()].reduce(
      (n, row) => n + row.bytes,
      0,
    );
    // Bound a replacement as both old and new entries; Firestore does not document its exact accounting.
    expect(total * 2).toBeLessThan(1024 * 1024);
    expect(
      Math.max(...[...byCollection.values()].map((row) => row.maxEntry)),
    ).toBeLessThan(7680);
  });
});
