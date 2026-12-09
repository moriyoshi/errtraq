import {
  ConsumerService,
  RecordGroupTooLarge,
  VersionConflictError,
} from "@moriyoshi/errtraq-core";
import {
  activeStoreContract,
  alertPipelineSuite,
  archivalSuite,
  federationSuite,
  housekeepingSuite,
  MemoryBlobStore,
} from "@moriyoshi/errtraq-testing";
import { describe, expect, it } from "vitest";
import type { LibsqlClientLike } from "./binding.js";
import type { createLibsqlStore } from "./store.js";

type Store = ReturnType<typeof createLibsqlStore>;
/** A migrated store and the client under it, on a database no other case uses. */
export type OpenLibsql = () => Promise<{
  store: Store;
  client: LibsqlClientLike;
}>;

const input = (id: string, extra: Record<string, unknown> = {}) => {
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
  } as never;
};

/**
 * The D1 store's contract set and batch-atomicity cases over a libSQL client. The D1-only
 * measurements (the 100 bound-parameter and 100 KB statement limits) are not repeated: the
 * statements are the same, and libSQL's limits are larger.
 */
export function libsqlStoreSuite(name: string, open: OpenLibsql): void {
  describe(`${name} store`, () => {
    const factory = async () => (await open()).store;
    activeStoreContract(factory);
    federationSuite(factory);
    archivalSuite(factory);
    housekeepingSuite(factory);
    alertPipelineSuite(name, factory);

    it("deduplicates racing copies of the same group and a retry after an unknown outcome", async () => {
      const { store } = await open();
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
      expect((await store.issues.get("1" as never, "i" as never))?.count).toBe(
        10,
      );
    });

    it("returns one CAS winner and one stable bundle cleanup claim", async () => {
      const { store } = await open();
      const state = {
        projectId: "1",
        version: 0,
        archivedThrough: "2024-01-01T00:00:00.000Z",
        seq: 0,
      } as never;
      await store.meta.compareAndSetArchiveState("1" as never, null, state);
      const outcomes = await Promise.allSettled(
        [1, 2].map((seq) =>
          store.meta.compareAndSetArchiveState("1" as never, 0, {
            ...(state as object),
            version: 1,
            seq,
          } as never),
        ),
      );
      expect(
        outcomes.filter((result) => result.status === "fulfilled"),
      ).toHaveLength(1);
      expect(
        (
          outcomes.find((result) => result.status === "rejected") as never as {
            reason: unknown;
          }
        ).reason,
      ).toBeInstanceOf(VersionConflictError);
      const manifest = {
        blobKey: "manifest",
        debugIdCount: 0,
        digest: "unused",
      };
      await store.releases.beginBundle(
        {
          id: "bundle",
          projectId: "1",
          releaseId: "release",
          blobKey: "blob",
          state: "pending",
          pendingExpiresAt: "2024-01-01T00:00:00.000Z",
          manifest,
        } as never,
        manifest as never,
      );
      const claims = await Promise.all(
        Array.from({ length: 4 }, () =>
          store.releases.claimPendingBundleCleanup(
            "1" as never,
            "bundle" as never,
            "2024-01-02T00:00:00.000Z" as never,
          ),
        ),
      );
      expect(new Set(claims.map((claim) => claim?.cleanupId)).size).toBe(1);
    });

    it("rolls back an entire group on a later statement failure", async () => {
      const { store, client } = await open();
      await client.execute({
        sql: "CREATE TRIGGER fail_event BEFORE INSERT ON events WHEN NEW.event_id='fail' BEGIN SELECT RAISE(ABORT,'injected'); END",
        args: [],
      });
      await expect(
        store.recordEvents([input("first"), input("fail")]),
      ).rejects.toThrow();
      expect(await store.events.get("1" as never, "first" as never)).toBeNull();
      expect(await store.issues.get("1" as never, "i" as never)).toBeNull();
      // No scratch row survives the failed batch.
      const left = await client.execute({
        sql: "SELECT count(*) AS n FROM d1_record",
        args: [],
      });
      expect(Number(left.rows[0]?.[0])).toBe(0);
    });

    it("rejects an oversized complete row and leaves nothing behind", async () => {
      const { store } = await open();
      await expect(
        store.recordEvents([
          input("too-large", { payload: { data: "x".repeat(1_950_000) } }),
        ]),
      ).rejects.toBeInstanceOf(RecordGroupTooLarge);
      expect(
        await store.events.get("1" as never, "too-large" as never),
      ).toBeNull();
    });

    it("uses the core consumer overflow path before recording", async () => {
      const { store } = await open();
      const blobs = new MemoryBlobStore();
      await store.projects.put({
        id: "1",
        orgId: "org",
        slug: "p",
        name: "p",
        retentionDays: 30,
      } as never);
      const id = "00000000000000000000000000000001";
      const payload = JSON.stringify({
        event_id: id,
        message: "overflow",
        extra: { large: "x".repeat(210000) },
      });
      const envelope = `${JSON.stringify({ event_id: id })}\n${JSON.stringify({ type: "event" })}\n${payload}\n`;
      await blobs.put("claim", new TextEncoder().encode(envelope));
      const logger = { debug() {}, info() {}, warn() {}, error() {} };
      const consumer = new ConsumerService({ store, blobs, logger } as never);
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
      ] as never);
      expect(results).toEqual([{ deliveryId: "delivery", action: "ack" }]);
      const saved = await store.events.get("1" as never, id as never);
      expect(saved?.payload).toEqual({});
      expect(saved?.payloadBlobKey).toBeTruthy();
      expect(await blobs.get(saved?.payloadBlobKey as never)).not.toBeNull();
    });
  });
}
