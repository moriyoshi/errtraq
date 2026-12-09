import {
  ConsumerService,
  RecordGroupTooLarge,
  VersionConflictError,
} from "@moriyoshi/errtraq-core";
import {
  activeStoreContract,
  archivalSuite,
  FakeClock,
  federationSuite,
  housekeepingSuite,
  kvContract,
  MemoryBlobStore,
} from "@moriyoshi/errtraq-testing";
import { afterEach, describe, expect, it } from "vitest";
import { createD1Proxy } from "../../../../../scripts/d1-proof/d1-proxy.mjs";
import { create } from "../d1.ts";

const opened = [];
describe.skipIf(process.env.ERRTRAQ_D1 !== "1")("D1 proof store", () => {
  afterEach(async () => {
    for (const db of opened.splice(0)) await db.dispose();
  });
  const factory = async () => {
    const binding = createD1Proxy();
    opened.push(binding);
    const store = await create({
      config: { accountId: "0123456789abcdef0123456789abcdef" },
      bindings: { ERRTRAQ_STORE_D1: binding },
      dependencies: {},
    });
    await store.migrate();
    return store;
  };
  activeStoreContract(factory);
  const kvClock = new FakeClock();
  kvContract(
    async () => {
      const binding = createD1Proxy();
      opened.push(binding);
      const store = await create({
        config: { accountId: "0123456789abcdef0123456789abcdef" },
        bindings: { ERRTRAQ_STORE_D1: binding, clock: kvClock },
        dependencies: {},
      });
      await store.migrate();
      return store.kv;
    },
    { clock: kvClock, advance: (ms) => kvClock.advance(ms) },
  );
  federationSuite(factory);
  archivalSuite(factory);
  housekeepingSuite(factory);
  const input = (id, extra = {}) => {
    const timestamp = "2024-01-01T00:00:00.000Z";
    const base = {
      projectId: "1",
      issueId: "i",
      eventId: id,
      timestamp,
      receivedAt: timestamp,
    };
    return {
      occurrence: {
        ...base,
        fingerprint: "fp",
        title: "title",
        culprit: "",
        level: "error",
        type: "error",
        metadata: {},
      },
      event: { ...base, level: "error", tags: {}, payload: {}, ...extra },
    };
  };
  it("deduplicates racing copies of the same group and a retry after an unknown outcome", async () => {
    const store = await factory();
    const group = Array.from({ length: 10 }, (_, i) => input(`event-${i}`));
    const results = (
      await Promise.all(
        Array.from({ length: 4 }, () => store.recordEvents(group)),
      )
    ).flat();
    expect(results.filter((result) => result.inserted)).toHaveLength(10);
    expect(
      (await store.recordEvents(group)).every((result) => !result.inserted),
    ).toBe(true);
    expect((await store.issues.get("1", "i")).count).toBe(10);
  });
  it("returns one CAS winner and one stable bundle cleanup claim", async () => {
    const store = await factory();
    const state = {
      projectId: "1",
      version: 0,
      archivedThrough: "2024-01-01T00:00:00.000Z",
      seq: 0,
    };
    await store.meta.compareAndSetArchiveState("1", null, state);
    const outcomes = await Promise.allSettled(
      [1, 2].map((seq) =>
        store.meta.compareAndSetArchiveState("1", 0, {
          ...state,
          version: 1,
          seq,
        }),
      ),
    );
    expect(
      outcomes.filter((result) => result.status === "fulfilled"),
    ).toHaveLength(1);
    expect(
      outcomes.find((result) => result.status === "rejected").reason,
    ).toBeInstanceOf(VersionConflictError);
    const manifest = { blobKey: "manifest", debugIdCount: 0, digest: "unused" };
    const bundle = {
      id: "bundle",
      projectId: "1",
      releaseId: "release",
      blobKey: "blob",
      state: "pending",
      pendingExpiresAt: "2024-01-01T00:00:00.000Z",
      manifest,
    };
    await store.releases.beginBundle(bundle, manifest);
    const claims = await Promise.all(
      Array.from({ length: 4 }, () =>
        store.releases.claimPendingBundleCleanup(
          "1",
          "bundle",
          "2024-01-02T00:00:00.000Z",
        ),
      ),
    );
    expect(new Set(claims.map((claim) => claim.cleanupId)).size).toBe(1);
  });
  it("rolls back an entire group on a later D1 statement failure", async () => {
    const store = await factory(),
      binding = opened.at(-1);
    await binding.batch([
      binding.prepare(
        "CREATE TRIGGER fail_event BEFORE INSERT ON events WHEN NEW.event_id='fail' BEGIN SELECT RAISE(ABORT,'injected'); END",
      ),
    ]);
    await expect(
      store.recordEvents([input("first"), input("fail")]),
    ).rejects.toThrow();
    expect(await store.events.get("1", "first")).toBeNull();
    expect(await store.issues.get("1", "i")).toBeNull();
  });
  it("measures the real ten-event batch and rejects an oversized complete row", async () => {
    const store = await factory(),
      binding = opened.at(-1);
    const levels = ["fatal", "error", "warning", "info", "debug"];
    const group = Array.from({ length: 10 }, (_, i) => {
      const item = input(`sized-${i}`, {
        tags: {
          server_name: `s${i}`,
          "browser.name": `b${i}`,
          "os.name": `o${i}`,
          "runtime.name": `r${i}`,
        },
        environment: `prod${i}`,
        release: `release${i}`,
        level: levels[i % 5],
      });
      const time = `2024-01-01T${String(i).padStart(2, "0")}:00:00.000Z`;
      item.occurrence.timestamp = item.occurrence.receivedAt = time;
      item.event.timestamp = item.event.receivedAt = time;
      return item;
    });
    binding.batches.length = 0;
    await store.recordEvents(group);
    expect(binding.batches).toHaveLength(1);
    const batch = binding.batches[0];
    expect(batch).toHaveLength(12);
    const maxParameters = Math.max(
      ...batch.map((statement) => statement.values.length),
    );
    const maxSqlBytes = Math.max(
      ...batch.map(
        (statement) => new TextEncoder().encode(statement.sql).length,
      ),
    );
    expect(maxParameters).toBe(15);
    expect(maxSqlBytes).toBe(492);
    expect(maxParameters).toBeLessThanOrEqual(100);
    expect(maxSqlBytes).toBeLessThanOrEqual(100000);
    expect(
      await binding
        .prepare("SELECT count(*) AS n FROM issue_tag_counts")
        .first("n"),
    ).toBe(65);
    expect(
      await binding
        .prepare("SELECT count(*) AS n FROM issue_stats_hourly")
        .first("n"),
    ).toBe(10);
    await expect(
      store.recordEvents([
        input("too-large", { payload: { data: "x".repeat(1_950_000) } }),
      ]),
    ).rejects.toBeInstanceOf(RecordGroupTooLarge);
    expect(await store.events.get("1", "too-large")).toBeNull();
    await expect(
      store.recordEvents([
        input("wide-tags", { tags: { custom: "x".repeat(1_000_000) } }),
      ]),
    ).rejects.toBeInstanceOf(RecordGroupTooLarge);
    expect(await store.events.get("1", "wide-tags")).toBeNull();
  });
  it("uses the core consumer overflow path before recording to D1", async () => {
    const store = await factory(),
      blobs = new MemoryBlobStore();
    await store.projects.put({
      id: "1",
      orgId: "org",
      slug: "p",
      name: "p",
      retentionDays: 30,
    });
    const id = "00000000000000000000000000000001";
    const payload = JSON.stringify({
      event_id: id,
      message: "overflow",
      extra: { large: "x".repeat(210000) },
    });
    const envelope = `${JSON.stringify({ event_id: id })}\n${JSON.stringify({ type: "event" })}\n${payload}\n`;
    await blobs.put("claim", new TextEncoder().encode(envelope));
    const logger = { debug() {}, info() {}, warn() {}, error() {} };
    const consumer = new ConsumerService({ store, blobs, logger });
    const results = await consumer.handle([
      {
        id: "delivery",
        topic: "ingest",
        attempt: 1,
        message: {
          key: id,
          body: {
            projectId: "1",
            blobKey: "claim",
            receivedAt: "2024-01-01T00:00:00.000Z",
          },
        },
      },
    ]);
    expect(results).toEqual([{ deliveryId: "delivery", action: "ack" }]);
    const saved = await store.events.get("1", id);
    expect(saved.payload).toEqual({});
    expect(saved.payloadBlobKey).toBeTruthy();
    expect(await blobs.get(saved.payloadBlobKey)).not.toBeNull();
  });
});
