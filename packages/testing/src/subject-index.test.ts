import {
  type BlobStore,
  type Cursor,
  type Day,
  type EventId,
  type IssueId,
  type ParquetSubjectIndex,
  type ProjectId,
  type ReducedSubjectKey,
  type SubjectEntry,
  type SubjectEventRef,
  SubjectLeaseLostError,
  type Timestamp,
} from "@moriyoshi/errtraq-core";
import { describe, expect, it } from "vitest";
import { subjectIndexContract } from "./contracts.js";
import { MemoryBlobStore } from "./memory-other.js";
import {
  fixtureLease,
  parquetIndexFixture,
  seedArchiveState,
} from "./subject-index-parquet.js";

const project = "1" as ProjectId;
const issueId = "issue" as IssueId;
const day = "2024-01-01" as Day;
const at = (n: number) =>
  `2024-01-01T00:00:${String(n).padStart(2, "0")}.000Z` as Timestamp;
const email: ReducedSubjectKey = {
  field: "email",
  version: "n1.p1",
  digest: "d-email",
};
const entry = (
  id: string,
  n: number,
  subject: ReducedSubjectKey = email,
): SubjectEntry => ({
  projectId: project,
  subject,
  issueId,
  eventId: id as EventId,
  receivedAt: at(n),
});
const ref = (id: string, n: number): SubjectEventRef => ({
  projectId: project,
  issueId,
  eventId: id as EventId,
  receivedAt: at(n),
});

subjectIndexContract(
  "parquet",
  async () => (await parquetIndexFixture()).index,
);

/** Counts what the index asks of the blob store, and can fail chosen operations. */
class SpyBlobs implements BlobStore {
  readonly inner = new MemoryBlobStore();
  bytesRead = 0;
  failDelete = false;
  put: BlobStore["put"] = (key, body, metadata) =>
    this.inner.put(key, body, metadata);
  head: BlobStore["head"] = (key) => this.inner.head(key);
  list: BlobStore["list"] = (prefix, cursor, limit) =>
    this.inner.list(prefix, cursor, limit);
  async get(
    key: string,
    options?: { range?: { offset: number; length?: number } },
  ) {
    const body = await this.inner.get(key, options);
    if (!body) return null;
    const data = new Uint8Array(await new Response(body).arrayBuffer());
    this.bytesRead += data.length;
    return new Response(data).body as ReadableStream<Uint8Array>;
  }
  async delete(key: string) {
    if (this.failDelete) throw new Error("injected delete failure");
    await this.inner.delete(key);
  }
  async keys(prefix = "") {
    const out: string[] = [];
    let cursor: Cursor | undefined;
    do {
      const page = await this.inner.list(prefix, cursor, 1000);
      out.push(...page.items);
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
    return out;
  }
}

const ids = async (
  index: ParquetSubjectIndex,
  keys: readonly ReducedSubjectKey[] = [email],
) => {
  const out: string[] = [];
  let cursor: Cursor | undefined;
  do {
    const page = await index.lookup(project, keys, at(59), { cursor });
    out.push(...page.items.map((r) => r.eventId));
    cursor = page.nextCursor ?? undefined;
  } while (cursor);
  return out;
};

describe("ParquetSubjectIndex", () => {
  it("names files by purpose, project and day with no subject material", async () => {
    const blobs = new SpyBlobs();
    const { index } = await parquetIndexFixture(undefined, { blobs });
    await index.append([entry("a", 1), entry("b", 2)], ["delivery-1"]);
    await index.remove(project, [ref("a", 1)]);
    const keys = await blobs.keys();
    expect(keys).toHaveLength(2);
    expect(keys[0]).toMatch(
      /^subject-index\/v1\/p\/1\/d\/2024-01-01\/append\/[0-9a-f]{64}-[0-9a-f]{64}\.parquet$/,
    );
    expect(keys[1]).toMatch(
      /^subject-index\/v1\/p\/1\/d\/2024-01-01\/tombstone\/[0-9a-f]{64}\.parquet$/,
    );
    expect(keys.join()).not.toContain("d-email");
  });

  it("writes the same logical file for a repeated batch and more files when regrouped", async () => {
    const blobs = new SpyBlobs();
    const { index } = await parquetIndexFixture(undefined, { blobs });
    await index.append([entry("b", 2), entry("a", 1)], ["d1", "d2"]);
    await index.append([entry("a", 1), entry("b", 2)], ["d2", "d1", "d1"]);
    expect(await blobs.keys()).toHaveLength(1);
    await index.append([entry("a", 1)], ["d1"]);
    expect(await blobs.keys()).toHaveLength(2);
    expect(await ids(index)).toEqual(["a", "b"]);
  });

  it("splits entries by day", async () => {
    const blobs = new SpyBlobs();
    const { index } = await parquetIndexFixture(undefined, { blobs });
    const nextDay: SubjectEntry = {
      ...entry("n", 1),
      receivedAt: "2024-01-02T00:00:01.000Z" as Timestamp,
    };
    await index.append([entry("a", 1), nextDay], ["d1"]);
    const keys = await blobs.keys();
    expect(keys.filter((k) => k.includes("/d/2024-01-01/"))).toHaveLength(1);
    expect(keys.filter((k) => k.includes("/d/2024-01-02/"))).toHaveLength(1);
  });

  it("compacts under the lease, keeps late appends visible and deletes only captured inputs", async () => {
    const blobs = new SpyBlobs();
    const { index, store } = await parquetIndexFixture(undefined, { blobs });
    await index.append([entry("a", 1)], ["d1"]);
    await index.append([entry("b", 2)], ["d2"]);
    await index.compact(project, day, fixtureLease(project));
    let keys = await blobs.keys();
    expect(keys.filter((k) => k.includes("/append/"))).toHaveLength(0);
    expect(keys.filter((k) => k.includes("/compact/"))).toHaveLength(1);
    expect(keys.filter((k) => k.includes("/manifest/"))).toHaveLength(1);
    expect((await store.meta.getSubjectManifest(project, day))?.version).toBe(
      0,
    );
    await index.append([entry("late", 3)], ["d3"]);
    expect(await ids(index)).toEqual(["a", "b", "late"]);
    await index.compact(project, day, fixtureLease(project));
    expect((await store.meta.getSubjectManifest(project, day))?.version).toBe(
      1,
    );
    keys = await blobs.keys();
    expect(keys.filter((k) => k.includes("/compact/"))).toHaveLength(1);
    expect(keys.filter((k) => k.includes("/manifest/"))).toHaveLength(1);
    expect(await ids(index)).toEqual(["a", "b", "late"]);
    // Nothing new: no further publication.
    await index.compact(project, day, fixtureLease(project));
    expect((await store.meta.getSubjectManifest(project, day))?.version).toBe(
      1,
    );
  });

  it("splits a large day into deterministic compact segments", async () => {
    const blobs = new SpyBlobs();
    const { index } = await parquetIndexFixture(undefined, {
      blobs,
      compactSegmentRows: 2,
      rowGroupRows: 1,
    });
    await index.append(
      ["a", "b", "c", "d", "e"].map((id, n) => entry(id, n + 1)),
      ["d1"],
    );
    await index.compact(project, day, fixtureLease(project));
    const keys = await blobs.keys();
    expect(keys.filter((k) => k.includes("/compact/"))).toHaveLength(3);
    expect(await ids(index)).toEqual(["a", "b", "c", "d", "e"]);
  });

  it("refuses a stale lease before and at publication, and deletes nothing", async () => {
    const blobs = new SpyBlobs();
    const { index, store } = await parquetIndexFixture(undefined, { blobs });
    await index.append([entry("a", 1)], ["d1"]);
    const stale = fixtureLease(project);
    // Another holder takes over: the fence version moves.
    await seedArchiveState(store, project, 2, "other");
    await expect(index.compact(project, day, stale)).rejects.toBeInstanceOf(
      SubjectLeaseLostError,
    );
    await expect(
      index.lookup(project, [email], at(59), { lease: stale }),
    ).rejects.toBeInstanceOf(SubjectLeaseLostError);
    await expect(
      store.meta.compareAndSetSubjectManifest(
        project,
        day,
        null,
        { projectId: project, day, version: 0, blobKey: "x" },
        stale,
      ),
    ).rejects.toBeInstanceOf(SubjectLeaseLostError);
    expect(await blobs.keys()).toHaveLength(1);
    expect(await store.meta.getSubjectManifest(project, day)).toBeNull();
    // The new holder compacts.
    await index.compact(project, day, fixtureLease(project, 2, "other"));
    expect(await ids(index)).toEqual(["a"]);
  });

  it("loses the lease between publication and cleanup without deleting inputs", async () => {
    const blobs = new SpyBlobs();
    const { index, store } = await parquetIndexFixture(undefined, { blobs });
    await index.append([entry("a", 1)], ["d1"]);
    // The takeover happens right after the manifest CAS, before any delete.
    const cas = store.meta.compareAndSetSubjectManifest.bind(store.meta);
    store.meta.compareAndSetSubjectManifest = async (...args) => {
      await cas(...args);
      await seedArchiveState(store, project, 2, "other");
    };
    await index.compact(project, day, fixtureLease(project));
    const keys = await blobs.keys();
    expect(keys.filter((k) => k.includes("/append/"))).toHaveLength(1);
    expect(await ids(index)).toEqual(["a"]);
    // The new holder compacts again, publishes, and cleans the leftover input.
    await index.compact(project, day, fixtureLease(project, 2, "other"));
    expect(
      (await blobs.keys()).filter((k) => k.includes("/append/")),
    ).toHaveLength(0);
    expect(await ids(index)).toEqual(["a"]);
  });

  it("survives a crash before the manifest CAS and after it (duplicates deduplicate)", async () => {
    const blobs = new SpyBlobs();
    const { index, store } = await parquetIndexFixture(undefined, { blobs });
    await index.append([entry("a", 1), entry("b", 2)], ["d1"]);
    const cas = store.meta.compareAndSetSubjectManifest.bind(store.meta);
    store.meta.compareAndSetSubjectManifest = async () => {
      throw new Error("crash before publication");
    };
    await expect(
      index.compact(project, day, fixtureLease(project)),
    ).rejects.toThrow("crash before publication");
    expect(await ids(index)).toEqual(["a", "b"]);
    store.meta.compareAndSetSubjectManifest = cas;
    blobs.failDelete = true;
    await expect(
      index.compact(project, day, fixtureLease(project)),
    ).rejects.toThrow("injected delete failure");
    // Published, inputs still present: duplicates, one logical result.
    expect(await ids(index)).toEqual(["a", "b"]);
    blobs.failDelete = false;
    await index.compact(project, day, fixtureLease(project));
    expect(
      (await blobs.keys()).filter((k) => k.includes("/append/")),
    ).toHaveLength(0);
    expect(await ids(index)).toEqual(["a", "b"]);
  });

  it("applies tombstones to compaction and keeps removed events from resurrecting", async () => {
    const blobs = new SpyBlobs();
    const { index } = await parquetIndexFixture(undefined, { blobs });
    await index.append([entry("a", 1), entry("b", 2)], ["d1"]);
    await index.remove(project, [ref("b", 2)]);
    await index.compact(project, day, fixtureLease(project));
    const compacted = (await blobs.keys()).filter((k) =>
      k.includes("/compact/"),
    );
    // Physically gone: the compact file equals the one built from the survivor alone.
    const only = new SpyBlobs();
    const { index: alone } = await parquetIndexFixture(undefined, {
      blobs: only,
    });
    await alone.append([entry("a", 1)], ["x"]);
    await alone.compact(project, day, fixtureLease(project));
    expect(compacted).toEqual(
      (await only.keys()).filter((k) => k.includes("/compact/")),
    );
    // A retried delivery brings it back as an append: the tombstone still masks it.
    await index.append([entry("b", 2)], ["d1"]);
    expect(await ids(index)).toEqual(["a"]);
    await index.compact(project, day, fixtureLease(project));
    expect(await ids(index)).toEqual(["a"]);
  });

  it("prunes row groups by statistics and bloom filters but never misses a match", async () => {
    const blobs = new SpyBlobs();
    const { index } = await parquetIndexFixture(undefined, {
      blobs,
      rowGroupRows: 10000,
      compactSegmentRows: 1000000,
    });
    const rows = Array.from({ length: 200000 }, (_, n) =>
      entry(`e${String(n).padStart(6, "0")}`, n % 60, {
        field: "email",
        version: "n1.p1",
        digest: `digest-${String(n).padStart(6, "0")}`,
      }),
    );
    await index.append(rows, ["d1"]);
    await index.compact(project, day, fixtureLease(project));
    const compactKey = (await blobs.keys()).find((k) =>
      k.includes("/compact/"),
    );
    const total = (await blobs.head(compactKey as string))?.size ?? 0;
    blobs.bytesRead = 0;
    const hit = await index.lookup(
      project,
      [{ field: "email", version: "n1.p1", digest: "digest-077777" }],
      at(59),
      {},
    );
    expect(hit.items.map((r) => r.eventId)).toEqual(["e077777"]);
    const hitBytes = blobs.bytesRead;
    blobs.bytesRead = 0;
    const miss = await index.lookup(
      project,
      [{ field: "email", version: "n1.p1", digest: "digest-077777x" }],
      at(59),
      {},
    );
    expect(miss.items).toEqual([]);
    // Sorted by digest, so statistics isolate one row group: far less than the file is read.
    expect(hitBytes).toBeLessThan(total / 2);
    expect(blobs.bytesRead).toBeLessThan(total / 2);
  }, 30_000); // Writes a multi-row-group Parquet file; took 6.9 s once under the full parallel run.

  it("matches exactly with bloom filter reads enabled", async () => {
    const { index } = await parquetIndexFixture(undefined, {
      bloomFilters: true,
      rowGroupRows: 2,
    });
    const keyOf = (digest: string): ReducedSubjectKey => ({
      field: "email",
      version: "n1.p1",
      digest,
    });
    await index.append(
      ["a", "b", "c", "d", "e"].map((id, n) =>
        entry(id, n + 1, keyOf(`d-${id}`)),
      ),
      ["d1"],
    );
    await index.compact(project, day, fixtureLease(project));
    expect(await ids(index, [keyOf("d-d")])).toEqual(["d"]);
    expect(await ids(index, [keyOf("d-zz")])).toEqual([]);
    expect(await ids(index, [keyOf("d-a"), keyOf("d-e")])).toEqual(["a", "e"]);
  });

  it("raises on a missing or corrupt file instead of treating it as empty", async () => {
    const blobs = new SpyBlobs();
    const { index, store } = await parquetIndexFixture(undefined, { blobs });
    await index.append([entry("a", 1)], ["d1"]);
    const [key] = await blobs.keys();
    await blobs.put(key as string, new TextEncoder().encode("not parquet"));
    await expect(index.lookup(project, [email], at(59), {})).rejects.toThrow();
    await blobs.delete(key as string);
    await index.append([entry("a", 1)], ["d1"]);
    await index.compact(project, day, fixtureLease(project));
    const compact = (await blobs.keys()).find((k) => k.includes("/compact/"));
    await blobs.delete(compact as string);
    await expect(index.lookup(project, [email], at(59), {})).rejects.toThrow();
    expect(await store.meta.getSubjectManifest(project, day)).not.toBeNull();
  });

  it("expires closed days, tombstones and manifests, and accepts a late append afterwards", async () => {
    const blobs = new SpyBlobs();
    const { index } = await parquetIndexFixture(undefined, { blobs });
    await index.append([entry("a", 1), entry("b", 2)], ["d1"]);
    await index.compact(project, day, fixtureLease(project));
    await index.remove(project, [ref("a", 1)]);
    await index.expire(project, "2024-01-02" as Day, fixtureLease(project));
    const left = await blobs.keys();
    expect(left.filter((k) => !k.includes("/manifest/"))).toEqual([]);
    expect(await ids(index)).toEqual([]);
    await index.append([entry("late", 5)], ["d9"]);
    expect(await ids(index)).toEqual(["late"]);
    await index.compact(project, day, fixtureLease(project));
    expect(await ids(index)).toEqual(["late"]);
  });
});
