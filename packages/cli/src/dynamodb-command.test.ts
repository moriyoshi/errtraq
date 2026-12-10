import type { ActiveStore, StackConfig } from "@moriyoshi/errtraq-core";
import { MemoryActiveStore, MemoryBlobStore } from "@moriyoshi/errtraq-testing";
import { describe, expect, it, vi } from "vitest";
import {
  DYNAMODB_USAGE,
  parseBackfillArgs,
  parseBundleInventory,
  runDynamodbCommand,
  subjectIndexDays,
} from "./dynamodb-command.js";

const counts = (over: object = {}) => ({
  missingIndex: 0,
  updated: 0,
  unchanged: 0,
  missing: 0,
  notDeleting: 0,
  ...over,
});
async function setup() {
  const store = new MemoryActiveStore();
  await store.projects.putOrg({ id: "o", slug: "o", name: "O" } as never);
  const base = { orgId: "o", retentionDays: 30 };
  await store.projects.put({
    ...base,
    id: "1",
    slug: "live",
    name: "live",
  } as never);
  await store.projects.put({
    ...base,
    id: "2",
    slug: "gone",
    name: "gone",
    deletion: { state: "pending", requestedAt: "2026-01-01T00:00:00.000Z" },
  } as never);
  const blob = new MemoryBlobStore();
  for (const key of [
    "subject-index/v1/p/1/d/2026-01-01/append/a",
    "subject-index/v1/p/1/d/2026-01-01/manifest/m",
    "subject-index/v1/p/1/d/2026-01-02/compact/c",
    "subject-index/v1/p/1/d/not-a-day/append/x",
    "subject-index/v1/p/12/d/2026-03-03/append/other",
    "subject-index/v1/p/2/d/2026-02-02/append/p",
  ])
    await blob.put(key, new Uint8Array([1]));
  const manifests = vi.fn(
    async (
      inventory: readonly { projectId: string; day: string }[],
      o: { execute: boolean },
    ) =>
      counts({
        missingIndex: inventory.length,
        updated: o.execute ? inventory.length : 0,
      }),
  );
  const bundles = vi.fn(
    async (
      inventory: readonly { projectId: string; bundleId: string }[],
      o: { execute: boolean },
    ) =>
      counts({
        missingIndex: inventory.length,
        updated: o.execute ? inventory.length : 0,
      }),
  );
  const adapter = Object.assign(store, {
    backfillSubjectManifestIndexes: manifests,
    backfillDeletingBundleIndexes: bundles,
  }) as unknown as ActiveStore;
  const close = vi.fn(async () => {});
  const run = (args: string[], files: Record<string, string> = {}) =>
    runDynamodbCommand(
      args,
      {},
      {
        loadStack: async () => ({ stack: {} as StackConfig }),
        readFile: async (p) => files[p] ?? "[]",
        open: async () => ({ store: adapter, blob, close }),
      },
    );
  return { run, manifests, bundles, close };
}

describe("dynamodb backfill-purge-index", () => {
  it("parses flags and requires a family", () => {
    expect(parseBackfillArgs(["--stack", "s.ts", "--manifests"])).toEqual({
      stack: "s.ts",
      manifests: true,
      execute: false,
    });
    expect(
      parseBackfillArgs(["--stack", "s", "--bundles", "b.json", "--execute"]),
    ).toEqual({
      stack: "s",
      manifests: false,
      bundles: "b.json",
      execute: true,
    });
    expect(() => parseBackfillArgs(["--stack", "s"])).toThrow(
      "requires --manifests",
    );
    expect(() => parseBackfillArgs(["--manifests"])).toThrow(
      "requires --stack",
    );
    expect(() =>
      parseBackfillArgs(["--stack", "s", "--manifests", "--manifests"]),
    ).toThrow(DYNAMODB_USAGE);
    expect(() => parseBackfillArgs(["--stack", "s", "--bogus"])).toThrow(
      DYNAMODB_USAGE,
    );
  });
  it("validates the bundle inventory", () => {
    expect(parseBundleInventory('[{"projectId":"1","bundleId":"b"}]')).toEqual([
      { projectId: "1", bundleId: "b" },
    ]);
    expect(() => parseBundleInventory("nope")).toThrow("not valid JSON");
    expect(() => parseBundleInventory("{}")).toThrow("JSON array");
    expect(() => parseBundleInventory('[{"projectId":"1"}]')).toThrow(
      "entry 0",
    );
  });
  it("lists a project's days from its own prefix only", async () => {
    const blob = new MemoryBlobStore();
    await blob.put(
      "subject-index/v1/p/1/d/2026-01-01/append/a",
      new Uint8Array([1]),
    );
    await blob.put(
      "subject-index/v1/p/12/d/2026-05-05/append/a",
      new Uint8Array([1]),
    );
    expect(await subjectIndexDays(blob, "1")).toEqual(["2026-01-01"]);
  });
  it("is a dry run by default and walks projects pending deletion too", async () => {
    const { run, manifests, bundles, close } = await setup();
    const result = await run(
      [
        "backfill-purge-index",
        "--stack",
        "s.ts",
        "--manifests",
        "--bundles",
        "b.json",
      ],
      {
        "b.json": JSON.stringify([
          { projectId: "2", bundleId: "dying" },
          { projectId: "9", bundleId: "stray" },
        ]),
      },
    );
    expect(result.ok).toBe(true);
    expect(manifests).toHaveBeenCalledTimes(2);
    expect(manifests).toHaveBeenCalledWith(
      [
        { projectId: "1", day: "2026-01-01" },
        { projectId: "1", day: "2026-01-02" },
      ],
      { execute: false },
    );
    expect(manifests).toHaveBeenCalledWith(
      [{ projectId: "2", day: "2026-02-02" }],
      { execute: false },
    );
    expect(bundles).toHaveBeenCalledOnce();
    expect(bundles).toHaveBeenCalledWith(
      [{ projectId: "2", bundleId: "dying" }],
      { execute: false },
    );
    expect(result.output).toContain(
      "project 1 (live) manifests: 2 listed, 2 without the index entry, 0 updated",
    );
    expect(result.output).toContain(
      "project 2 (gone, deletion pending) bundles:",
    );
    expect(result.output).toContain("Skipped 1 bundle inventory entry");
    expect(result.output).toContain("Dry run: 4 item(s) lack the index entry");
    expect(close).toHaveBeenCalledOnce();
  });
  it("writes with --execute", async () => {
    const { run, manifests } = await setup();
    const result = await run([
      "backfill-purge-index",
      "--stack",
      "s.ts",
      "--manifests",
      "--execute",
    ]);
    expect(manifests).toHaveBeenLastCalledWith(expect.anything(), {
      execute: true,
    });
    expect(result.output).toContain("Wrote the index entry on 3 item(s).");
  });
  it("rejects a store without the backfills and an unknown subcommand", async () => {
    const run = (args: string[]) =>
      runDynamodbCommand(
        args,
        {},
        {
          loadStack: async () => ({ stack: {} as StackConfig }),
          open: async () => ({
            store: new MemoryActiveStore(),
            blob: new MemoryBlobStore(),
            close: async () => {},
          }),
        },
      );
    await expect(
      run(["backfill-purge-index", "--stack", "s", "--manifests"]),
    ).rejects.toThrow("needs a DynamoDB store");
    await expect(run(["nope"])).rejects.toThrow(DYNAMODB_USAGE);
  });
});
