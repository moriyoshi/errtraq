import type { CreateContext, StoredEvent } from "@moriyoshi/errtraq-core";
import { archiveStoreContract } from "@moriyoshi/errtraq-testing";
import { describe, expect, it } from "vitest";
import { s3LocationMapper } from "./native/blob-io.js";
import {
  NativeArchiveStore,
  objectNonce,
  WORKERS_BATCH_LIMITS,
} from "./native/index.js";
import { fakeCatalog } from "./native/test-support/fake-catalog.js";
import { fakeR2 } from "./native/test-support/fake-r2.js";
import {
  ARCHIVE_BUCKET_BINDING,
  ARCHIVE_CATALOG_TOKEN_BINDING,
  ARCHIVE_CATALOG_URI_BINDING,
  ARCHIVE_R2_BINDING,
  ARCHIVE_WAREHOUSE_BINDING,
  type NativeConfig,
} from "./stack.js";
import {
  create,
  type NativeArchiveBindings,
  WorkersArchiveStore,
} from "./workers.js";

const ACCOUNT = "0123456789abcdef0123456789abcdef";
const environment = {
  [ARCHIVE_BUCKET_BINDING]: "wh",
  [ARCHIVE_CATALOG_URI_BINDING]: "http://fake.test",
  [ARCHIVE_WAREHOUSE_BINDING]: "w",
};
function rig(
  config: Partial<NativeConfig> = {},
  extra: Partial<NativeArchiveBindings> = {},
  env: Record<string, string | undefined> = environment,
) {
  // As R2 Data Catalog: the metrics properties are refused (run 1, 2026-12-01).
  const catalog = fakeCatalog({ refuseMetricsProperties: true });
  const r2 = fakeR2();
  const seen: string[] = [];
  const store = create({
    config: { accountId: ACCOUNT, ...config },
    environment: env,
    bindings: {
      [ARCHIVE_R2_BINDING]: r2.bucket,
      [ARCHIVE_CATALOG_TOKEN_BINDING]: "token-1",
      fetch: (async (input, init) => {
        seen.push(new Headers(init?.headers).get("authorization") ?? "");
        return catalog.handler(input, init);
      }) as typeof fetch,
      ...extra,
    },
    dependencies: {},
  } as CreateContext<NativeConfig, NativeArchiveBindings>);
  return { store, catalog, r2, seen };
}
const event = (id: string): StoredEvent =>
  ({
    projectId: "p1",
    eventId: id,
    issueId: "i1",
    timestamp: "2024-03-01T00:00:01.000Z",
    receivedAt: "2024-03-01T00:00:01.000Z",
    level: "error",
    tags: {},
    event: { event_id: id },
  }) as unknown as StoredEvent;

describe("the native archive on Workers", () => {
  it("builds the native store with the Workers batch bound and the v3 delete mode", () => {
    const { store } = rig();
    expect(store).toBeInstanceOf(WorkersArchiveStore);
    expect(store).toBeInstanceOf(NativeArchiveStore);
    expect(store.batchLimits).toEqual(WORKERS_BATCH_LIMITS);
    expect(store.capabilities.rowDelete).toBe("deletion-vector");
    expect(typeof store.sweepOrphans).toBe("function");
  });

  it("takes the configured batch bound", () => {
    const { store } = rig({
      batchLimits: { maxRows: 100, maxBytes: 2 * 1024 * 1024 },
    });
    expect(store.batchLimits).toEqual({
      maxRows: 100,
      maxBytes: 2 * 1024 * 1024,
    });
  });

  it("fails closed without the delivered bindings, and on a config it does not know", () => {
    expect(() =>
      rig({}, {}, { ...environment, [ARCHIVE_CATALOG_URI_BINDING]: undefined }),
    ).toThrow(ARCHIVE_CATALOG_URI_BINDING);
    expect(() =>
      rig({}, {}, { ...environment, [ARCHIVE_BUCKET_BINDING]: "" }),
    ).toThrow(ARCHIVE_BUCKET_BINDING);
    expect(() => rig({}, { [ARCHIVE_R2_BINDING]: {} })).toThrow(
      ARCHIVE_R2_BINDING,
    );
    expect(() => rig({ formatVersion: 2 } as never)).toThrow();
    expect(() => rig({ unknown: true } as never)).toThrow();
  });

  it("touches neither the catalog nor the bucket until a write needs the table, then sends the token", async () => {
    const { store, catalog, r2, seen } = rig();
    expect(seen).toEqual([]);
    expect(r2.calls).toEqual([]);
    expect(catalog.tables.size).toBe(0);
    await expect(
      store.hasBatch("b1", ["2024-03-01", "2024-03-01"] as never),
    ).resolves.toBe(false);
    expect(catalog.tables.size).toBe(1);
    // Created without the metrics properties R2 refuses.
    const [created] = [...catalog.tables.values()];
    expect(
      Object.keys(created?.properties ?? {}).filter((k) =>
        k.startsWith("write.metadata.metrics."),
      ),
    ).toEqual([]);
    expect(seen.length).toBeGreaterThan(0);
    expect(new Set(seen)).toEqual(new Set(["Bearer token-1"]));
  });

  it("reads the token from the secret source when the binding is absent, and fails without either", async () => {
    const reads: string[] = [];
    const catalog = fakeCatalog();
    const store = create({
      config: { accountId: ACCOUNT },
      environment,
      secretSource: {
        read: async (id: string) => {
          reads.push(id);
          return "from-source";
        },
      },
      bindings: {
        [ARCHIVE_R2_BINDING]: fakeR2().bucket,
        fetch: catalog.handler,
      },
      dependencies: {},
    } as unknown as CreateContext<NativeConfig, NativeArchiveBindings>);
    await store.hasBatch("b1", ["2024-03-01", "2024-03-01"] as never);
    expect(new Set(reads)).toEqual(new Set([ARCHIVE_CATALOG_TOKEN_BINDING]));
    const bare = create({
      config: { accountId: ACCOUNT },
      environment,
      bindings: {
        [ARCHIVE_R2_BINDING]: fakeR2().bucket,
        fetch: catalog.handler,
      },
      dependencies: {},
    } as unknown as CreateContext<NativeConfig, NativeArchiveBindings>);
    await expect(
      bare.hasBatch("b2", ["2024-03-01", "2024-03-01"] as never),
    ).rejects.toThrow(/secret source/);
  });

  it("reads locations of the warehouse bucket, a configured location bucket, or a mapper binding", async () => {
    const batch = {
      batchId: "b1",
      dayRange: ["2024-03-01", "2024-03-01"] as never,
      rows: [event("e1")],
    };
    // The fake catalog hands out s3://wh/...; the R2 bucket is named `wh` in the environment.
    await expect(rig().store.append(batch)).resolves.toMatchObject({
      rowCount: 1,
    });
    // A catalog that names another bucket in its locations is refused unless told so.
    await expect(
      rig({ locationBucket: "other" }).store.append(batch),
    ).rejects.toThrow(/outside the warehouse bucket/);
    await expect(
      rig(
        { locationBucket: "wh" },
        {},
        { ...environment, [ARCHIVE_BUCKET_BINDING]: "x" },
      ).store.append(batch),
    ).resolves.toMatchObject({ rowCount: 1 });
    await expect(
      rig(
        { locationBucket: "other" },
        { locations: s3LocationMapper({ bucket: "wh" }) },
      ).store.append(batch),
    ).resolves.toMatchObject({ rowCount: 1 });
  });

  it("reads an archive nothing was written to as empty, and housekeeping calls as no-ops", async () => {
    const { store, catalog } = rig();
    expect(
      await store.query({ projectId: "p1", issueId: "i1", limit: 5 } as never),
    ).toEqual({
      items: [],
      hasMore: false,
      nextCursor: null,
    });
    expect(await store.getEvent("p1" as never, "e1" as never)).toBeNull();
    expect(
      await store.batchEventIds("p1" as never, "b", [
        "2024-03-01",
        "2024-03-01",
      ] as never),
    ).toEqual([]);
    expect(
      await store.deleteOlderThan(
        "p1" as never,
        "2024-03-01T00:00:00.000Z" as never,
      ),
    ).toEqual({ rowsDeleted: 0 });
    await expect(
      store.expireSnapshots("2024-03-01T00:00:00.000Z" as never),
    ).resolves.toBeUndefined();
    expect(await store.sweepOrphans?.()).toMatchObject({ deleted: [] });
    // None of it created the table.
    expect(catalog.tables.size).toBe(0);
  });

  it("deletes a project of an archive nothing was written to as a true zero, and fails when the catalog is unavailable", async () => {
    // Deletion is not a read: it ensures the table, so an empty archive answers zero rows.
    const fresh = rig();
    expect(await fresh.store.deleteProject("p1" as never)).toEqual({
      rowsDeleted: 0,
    });
    expect(fresh.catalog.tables.size).toBe(1);
    // An unavailable catalog is not "nothing to delete" (reads still degrade to empty above).
    const down = rig(
      {},
      {
        fetch: (async () =>
          new Response(
            JSON.stringify({
              error: {
                message: "warehouse not found",
                type: "NoSuchWarehouseException",
                code: 404,
              },
            }),
            { status: 404, headers: { "content-type": "application/json" } },
          )) as typeof fetch,
      },
    );
    await expect(down.store.deleteProject("p1" as never)).rejects.toThrow();
    expect(
      await down.store.query({
        projectId: "p1",
        issueId: "i1",
        limit: 5,
      } as never),
    ).toEqual({ items: [], hasMore: false, nextCursor: null });
  });

  it("sweeps an orphan of a lost attempt past the grace, through the port, and never what a snapshot reaches", async () => {
    const start = Date.parse("2024-03-01T00:00:00.000Z");
    let now = start;
    const { store, r2 } = rig({}, { now: () => now });
    await store.append({
      batchId: "b1",
      dayRange: ["2024-03-01", "2024-03-01"] as never,
      rows: [event("e1")],
    });
    const committed = [...r2.objects.keys()].sort();
    const orphan = `errtraq/events/data/received_at_day=2024-03-01/${objectNonce(start)}.parquet`;
    r2.objects.set(orphan, { bytes: new Uint8Array([1]) });
    expect(await store.sweepOrphans?.({ graceMs: 60_000 })).toMatchObject({
      deleted: [],
    });
    // an orphan no intent names waits for the daily listing sweep
    now += 10 * 60_000;
    expect(await store.sweepOrphans?.({ graceMs: 60_000 })).toMatchObject({
      deleted: [],
    });
    now += 24 * 3_600_000;
    expect(await store.sweepOrphans?.({ graceMs: 60_000 })).toMatchObject({
      deleted: [orphan],
    });
    expect(
      [...r2.objects.keys()]
        .filter((k) => !k.includes("/errtraq/intent-state/"))
        .sort(),
    ).toEqual(committed);
  });
});

describe("the orphan grace of the snapshot expiry on Workers", () => {
  const MINUTE = 60_000;
  const start = Date.parse("2024-03-01T00:00:00.000Z");
  /** Is an object of a lost attempt, `ageMs` old, deleted by `expireSnapshots`? */
  async function orphanDeletedAt(
    ageMs: number,
    config: Partial<NativeConfig>,
    extra: Partial<NativeArchiveBindings> = {},
  ): Promise<boolean> {
    let now = start;
    const { store, r2 } = rig(config, { now: () => now, ...extra });
    await store.append({
      batchId: "b1",
      dayRange: ["2024-03-01", "2024-03-01"] as never,
      rows: [event("e1")],
    });
    const orphan = `errtraq/events/data/received_at_day=2024-03-01/${objectNonce(start)}.parquet`;
    r2.objects.set(orphan, { bytes: new Uint8Array([1]) });
    now += ageMs;
    await store.expireSnapshots(new Date(now).toISOString() as never);
    return !r2.objects.has(orphan);
  }

  it("keeps the configured default of 60 minutes when the platform sets no floor", async () => {
    expect(await orphanDeletedAt(59 * MINUTE, {})).toBe(false);
    expect(await orphanDeletedAt(61 * MINUTE, {})).toBe(true);
  });

  it("raises a configured grace below the platform floor to the floor", async () => {
    const floor = { orphanGraceFloorMs: 20 * MINUTE };
    // One minute configured, twenty required: a ten-minute-old upload may be in flight.
    expect(
      await orphanDeletedAt(10 * MINUTE, { orphanGraceMinutes: 1 }, floor),
    ).toBe(false);
    expect(
      await orphanDeletedAt(21 * MINUTE, { orphanGraceMinutes: 1 }, floor),
    ).toBe(true);
  });

  it("keeps a configured grace above the floor, and the default above a lower floor", async () => {
    const floor = { orphanGraceFloorMs: 20 * MINUTE };
    expect(await orphanDeletedAt(59 * MINUTE, {}, floor)).toBe(false);
    expect(await orphanDeletedAt(61 * MINUTE, {}, floor)).toBe(true);
    expect(
      await orphanDeletedAt(100 * MINUTE, { orphanGraceMinutes: 120 }, floor),
    ).toBe(false);
  });
});

describe("the native archive on Workers (the whole contract over an R2 binding)", () => {
  archiveStoreContract(async () => rig().store, {
    rowDelete: "deletion-vector",
    scan: async (store, needle) =>
      (store as NativeArchiveStore).scanForSubject(needle),
  });
});
