import {
  createCronHandler,
  expireOrphanedBlobs,
  orphanExpiryRules,
  type Project,
  runBundleCleanup,
  type Timestamp,
  toTimestamp,
} from "@moriyoshi/errtraq-core";
import { describe, expect, it, vi } from "vitest";
import { MemoryActiveStore } from "./memory-active.js";
import { MemoryBlobStore } from "./memory-other.js";
import { FakeClock } from "./shared.js";

const DAY = 24 * 60 * 60 * 1000;
const logger = () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() });

/** A blob store that remembers write times and expires by age, like blob-fs. */
class AgedBlobStore extends MemoryBlobStore {
  readonly writtenAt = new Map<string, number>();
  readonly prefixesAsked: string[] = [];
  async expireOlderThan(prefix: string, olderThan: Timestamp) {
    this.prefixesAsked.push(prefix);
    const cutoff = Date.parse(olderThan);
    let removed = 0;
    for (const [key, at] of this.writtenAt)
      if (key.startsWith(prefix) && at < cutoff) {
        await this.delete(key);
        this.writtenAt.delete(key);
        removed++;
      }
    return removed;
  }
  async seed(key: string, ageDays: number, now: number) {
    await this.put(key, new TextEncoder().encode("x"));
    this.writtenAt.set(key, now - ageDays * DAY);
  }
}

const projectsWith = (...retention: number[]) => ({
  async list() {
    return {
      items: retention.map((retentionDays, i) => ({
        id: String(i + 1),
        retentionDays,
      })) as unknown as Project[],
      nextCursor: null,
    };
  },
});

describe("orphanExpiryRules", () => {
  it("mirrors the S3 lifecycle rules of infra/modules/aws/s3", () => {
    const rules = orphanExpiryRules(30);
    expect(rules).toHaveLength(12);
    expect(rules[0]).toEqual({ prefix: "envelopes/", days: 14 });
    expect(rules[1]).toEqual({ prefix: "payloads/records/", days: 30 });
    expect(rules.slice(2)).toEqual(
      ["0", "1", "2", "3", "4", "5", "6", "7", "8", "9"].map((d) => ({
        prefix: `payloads/${d}`,
        days: 37,
      })),
    );
  });

  it("never expires overflow payloads sooner than the longest project retention plus margin", () => {
    expect(orphanExpiryRules(10).at(-1)?.days).toBe(37);
    expect(orphanExpiryRules(90).at(-1)?.days).toBe(97);
  });
});

describe("expireOrphanedBlobs", () => {
  it("deletes only objects older than each prefix's age and touches nothing else", async () => {
    const clock = new FakeClock();
    const now = Date.parse(clock.now());
    const blobs = new AgedBlobStore();
    const old = [
      "envelopes/1/t/e/u",
      "payloads/records/1/e/1-u",
      "payloads/1/e",
      "payloads/9/e/abc",
    ];
    for (const key of old) await blobs.seed(key, 400, now);
    const young: [string, number][] = [
      ["envelopes/1/t/e2/u", 13],
      ["payloads/records/1/e2/1-u", 29],
      ["payloads/1/e2", 36],
      ["payloads/2/e2", 0],
    ];
    for (const [key, age] of young) await blobs.seed(key, age, now);
    // Outside the prefixes, however old.
    const outside = [
      "artifacts/bundles/1/b",
      "archive-overflow/m",
      "cron/bundle-cleanup-cursor",
      "subject-index/x",
      "erasure/x",
    ];
    for (const key of outside) await blobs.seed(key, 400, now);

    const removed = await expireOrphanedBlobs(
      { projects: projectsWith(30), blobs, logger: logger() },
      clock.now(),
    );
    expect(removed).toBe(old.length);
    for (const key of old) expect(await blobs.head(key)).toBeNull();
    for (const [key] of young) expect(await blobs.head(key)).not.toBeNull();
    for (const key of outside) expect(await blobs.head(key)).not.toBeNull();
  });

  it("keeps overflow payloads of a project with long retention", async () => {
    const clock = new FakeClock();
    const now = Date.parse(clock.now());
    const blobs = new AgedBlobStore();
    await blobs.seed("payloads/1/e", 60, now);
    await blobs.seed("payloads/1/old", 100, now);
    await expireOrphanedBlobs(
      { projects: projectsWith(30, 90), blobs, logger: logger() },
      clock.now(),
    );
    expect(await blobs.head("payloads/1/e")).not.toBeNull();
    expect(await blobs.head("payloads/1/old")).toBeNull();
  });

  it("skips the overflow rules when the project listing fails", async () => {
    const clock = new FakeClock();
    const now = Date.parse(clock.now());
    const blobs = new AgedBlobStore();
    await blobs.seed("payloads/1/e", 400, now);
    await blobs.seed("envelopes/1/t/e/u", 400, now);
    const log = logger();
    await expireOrphanedBlobs(
      {
        projects: {
          list: async () => {
            throw new Error("down");
          },
        },
        blobs,
        logger: log,
      },
      clock.now(),
    );
    expect(await blobs.head("payloads/1/e")).not.toBeNull();
    expect(await blobs.head("envelopes/1/t/e/u")).toBeNull();
    expect(log.error).toHaveBeenCalled();
  });
});

describe("bundle-cleanup tick", () => {
  const deps = async (blobs: MemoryBlobStore) => {
    const store = new MemoryActiveStore();
    return {
      projects: store.projects,
      releases: store.releases,
      blobs,
    };
  };

  it("expires orphaned blobs on an expiring store through the cron job", async () => {
    const clock = new FakeClock();
    const blobs = new AgedBlobStore();
    await blobs.seed("envelopes/1/t/e/u", 20, Date.parse(clock.now()));
    await createCronHandler(
      logger(),
      undefined,
      await deps(blobs),
    )("bundle-cleanup", clock.now());
    expect(blobs.prefixesAsked).toEqual(
      expect.arrayContaining(["envelopes/", "payloads/records/", "payloads/0"]),
    );
    expect(await blobs.head("envelopes/1/t/e/u")).toBeNull();
  });

  it("does not expire anything on a store without expireOlderThan", async () => {
    const clock = new FakeClock();
    const blobs = new MemoryBlobStore();
    await blobs.put("envelopes/1/t/e/u", new TextEncoder().encode("x"));
    const spy = vi.spyOn(blobs, "delete");
    await runBundleCleanup(
      { ...(await deps(blobs)), logger: logger() },
      toTimestamp(new Date(Date.parse(clock.now()) + 100 * DAY)),
    );
    expect(spy).not.toHaveBeenCalled();
    expect(await blobs.head("envelopes/1/t/e/u")).not.toBeNull();
  });
});
