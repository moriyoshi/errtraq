import {
  ArchiveWorker,
  bootstrapProject,
  ConsumerService,
  type Cursor,
  createLeaseHolder,
  type Delivery,
  ErasureService,
  ErasureSuppression,
  ErasureWorker,
  type EventId,
  HmacSubjectReducer,
  IngestService,
  type Logger,
  type Message,
  maintainSubjectIndex,
  ParquetSubjectIndex,
  RecordHandler,
  type ReducedSubjectKey,
  type SubjectEntry,
  SubjectIndexer,
  type SubjectStoragePolicy,
  type Timestamp,
} from "@moriyoshi/errtraq-core";
import { createIngestApp } from "@moriyoshi/errtraq-http";
import { describe, expect, it, vi } from "vitest";
import { MemoryActiveStore } from "./memory-active.js";
import {
  MemoryArchiveStore,
  MemoryBlobStore,
  MemoryKV,
  MemoryQueue,
} from "./memory-other.js";
import { DeterministicIdGen, FakeClock } from "./shared.js";

const id = (value: number) => value.toString(16).padStart(32, "0");
const SUBJECT = "Subject@Example.ORG";
const envelope = (eventId: string, email: string, ip?: string) =>
  `${JSON.stringify({ event_id: eventId })}\n${JSON.stringify({ type: "event" })}\n${JSON.stringify({ event_id: eventId, message: "boom", user: { email, ...(ip ? { ip_address: ip } : {}) } })}\n`;

async function setup(
  mode: "direct" | "grouped",
  storage: SubjectStoragePolicy = {},
) {
  const store = new MemoryActiveStore();
  const clock = new FakeClock();
  const kv = new MemoryKV(clock);
  const blobs = new MemoryBlobStore();
  const queue = new MemoryQueue(clock);
  const project = await bootstrapProject({
    store,
    kv,
    ids: new DeterministicIdGen(),
    orgSlug: "org",
    projectSlug: "project",
  });
  const projectId = project.project.id;
  // The index shares the store's metadata, so the archive lease fences it like in a deployment.
  const index: ParquetSubjectIndex = new ParquetSubjectIndex({
    blobs,
    meta: store.meta,
  });
  const reducer = new HmacSubjectReducer({
    secrets: { read: async () => "pepper-secret" },
    config: {
      fields: { email: "hmac", ipAddress: "hmac" },
      peppers: [{ id: "p1", secretId: "pepper" }],
      writePepper: "p1",
    },
  });
  const sent: Message[] = [];
  const producerSend = queue.producer.send.bind(queue.producer);
  vi.spyOn(queue.producer, "send").mockImplementation(
    async (topic, messages, options) => {
      sent.push(...structuredClone(messages));
      return producerSend(topic, messages, options);
    },
  );
  const logger: Logger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  };
  const suppression = new ErasureSuppression(kv, "secret", reducer);
  const indexer = new SubjectIndexer({ reducer, storage });
  const consumer = new ConsumerService({
    store,
    blobs,
    kv,
    logger,
    recordMode: mode,
    queue,
    suppression,
    subjects: { indexer, index },
  });
  const records = new RecordHandler({ store, blobs, logger, suppression });
  const ingest = createIngestApp(
    new IngestService({
      store,
      blobs,
      queue: queue.producer,
      kv,
      clock,
      logger,
    }),
  );
  sent.length = 0;
  const send = async (payload: string) => {
    const response = await ingest.request(
      `/api/${projectId}/envelope/?sentry_key=${project.key.publicKey}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/x-sentry-envelope" },
        body: payload,
      },
    );
    expect(response.status).toBe(200);
    const claim = sent.at(-1);
    if (!claim) throw new Error("No claim was enqueued");
    return claim;
  };
  const deliver = (claim: Message, deliveryId = "d1", attempt = 1) =>
    consumer.handle([
      { id: deliveryId, topic: "ingest", attempt, message: claim },
    ]);
  const keysOf = async (email: string) =>
    reducer.readKeys(projectId, "email", email);
  const found = async (keys: readonly ReducedSubjectKey[]) => {
    const out: string[] = [];
    let cursor: Cursor | undefined;
    do {
      const page = await index.lookup(
        projectId,
        keys,
        "9999-12-31T23:59:59.999Z" as Timestamp,
        { cursor },
      );
      out.push(...page.items.map((r) => r.eventId));
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
    return out;
  };
  return {
    store,
    clock,
    kv,
    blobs,
    queue,
    project,
    projectId,
    sent,
    logger,
    consumer,
    records,
    suppression,
    reducer,
    index,
    send,
    deliver,
    keysOf,
    found,
  };
}

describe("the consumer's inline subject index append", () => {
  it("indexes an event in direct mode before the ack, however the email is written", async () => {
    const c = await setup("direct");
    const claim = await c.send(envelope(id(1), SUBJECT, "203.0.113.9"));
    expect(await c.deliver(claim)).toEqual([
      { deliveryId: "d1", action: "ack" },
    ]);
    expect(await c.found(await c.keysOf("  Subject@example.org "))).toEqual([
      id(1),
    ]);
    expect(await c.found(await c.keysOf("subject@example.org"))).toEqual([]);
    const ip = await c.reducer.readKeys(
      c.projectId,
      "ipAddress",
      "203.0.113.9",
    );
    expect(await c.found(ip)).toEqual([id(1)]);
    // `raw` is the default storage: the value stays on the event.
    expect(
      (await c.store.events.get(c.projectId, id(1) as EventId))?.user?.email,
    ).toBe(SUBJECT);
  });

  it("stores the reduced digest, or nothing, as configured", async () => {
    const c = await setup("direct", { email: "reduced", ipAddress: "drop" });
    const claim = await c.send(envelope(id(2), SUBJECT, "203.0.113.9"));
    await c.deliver(claim);
    const [key] = await c.keysOf(SUBJECT);
    const stored = await c.store.events.get(c.projectId, id(2) as EventId);
    expect(stored?.user).toEqual({ email: key?.digest });
    expect(JSON.stringify(stored?.user)).not.toContain("example");
    expect(await c.found(await c.keysOf(SUBJECT))).toEqual([id(2)]);
  });

  it("drops a value it cannot reduce instead of storing it raw", async () => {
    const c = await setup("direct", { email: "reduced" });
    await c.deliver(await c.send(envelope(id(3), "not an email")));
    expect(
      (await c.store.events.get(c.projectId, id(3) as EventId))?.user,
    ).toBeUndefined();
  });

  it("repairs a crash between the commit and the append on redelivery", async () => {
    const c = await setup("direct");
    const claim = await c.send(envelope(id(4), SUBJECT));
    const append = vi.spyOn(c.index, "append");
    append.mockRejectedValueOnce(new Error("crash before append"));
    expect(await c.deliver(claim)).toEqual([
      { deliveryId: "d1", action: "retry" },
    ]);
    // Committed, not indexed.
    expect(
      await c.store.events.get(c.projectId, id(4) as EventId),
    ).not.toBeNull();
    expect(await c.found(await c.keysOf(SUBJECT))).toEqual([]);
    expect(await c.deliver(claim, "d1", 2)).toEqual([
      { deliveryId: "d1", action: "ack" },
    ]);
    expect(await c.found(await c.keysOf(SUBJECT))).toEqual([id(4)]);
  });

  it("repairs a reduced duplicate from the persisted digest", async () => {
    const c = await setup("direct", { email: "reduced" });
    const claim = await c.send(envelope(id(5), SUBJECT));
    vi.spyOn(c.index, "append").mockRejectedValueOnce(new Error("crash"));
    await c.deliver(claim);
    expect(await c.found(await c.keysOf(SUBJECT))).toEqual([]);
    await c.deliver(claim, "d1", 2);
    expect(await c.found(await c.keysOf(SUBJECT))).toEqual([id(5)]);
  });

  it("appends before publishing in grouped mode and carries the keys in the record", async () => {
    const c = await setup("grouped", { email: "reduced" });
    const claim = await c.send(envelope(id(6), SUBJECT));
    const publish = vi.spyOn(c.queue.producer, "send");
    publish.mockClear();
    expect(await c.deliver(claim)).toEqual([
      { deliveryId: "d1", action: "ack" },
    ]);
    // Indexed although the record handler has not committed the event yet.
    expect(await c.found(await c.keysOf(SUBJECT))).toEqual([id(6)]);
    const record = c.sent.at(-1);
    const body = record?.body as {
      subjectKeys: ReducedSubjectKey[];
      event: { user: unknown };
    };
    expect(body.subjectKeys).toEqual(await c.keysOf(SUBJECT));
    // The promoted field is reduced; the nested payload is out of scope (documented).
    expect(JSON.stringify(body.event.user)).not.toContain("Example");
  });

  it("matches a reduced record against the suppression list in the record handler", async () => {
    const c = await setup("grouped", { email: "reduced" });
    const claim = await c.send(envelope(id(7), SUBJECT));
    await c.deliver(claim);
    const record = c.sent.at(-1) as Message;
    await c.suppression.publish(
      c.projectId,
      { kind: "email", value: SUBJECT },
      c.clock.now(),
      "r1" as never,
    );
    const delivery: Delivery = {
      id: "r",
      topic: "record",
      attempt: 1,
      message: record,
    };
    expect(await c.records.handle([delivery])).toEqual([
      { deliveryId: "r", action: "ack" },
    ]);
    expect(await c.store.events.get(c.projectId, id(7) as EventId)).toBeNull();
  });

  it("purges a committed event and its entries when a suppressed delivery arrives again", async () => {
    const c = await setup("direct");
    const claim = await c.send(envelope(id(8), SUBJECT));
    const blobKey = (claim.body as { blobKey: string }).blobKey;
    // The first attempt commits and indexes, then fails before the envelope is deleted.
    const del = vi.spyOn(c.blobs, "delete");
    del.mockRejectedValueOnce(new Error("crash"));
    expect(await c.deliver(claim)).toEqual([
      { deliveryId: "d1", action: "retry" },
    ]);
    expect(await c.found(await c.keysOf(SUBJECT))).toEqual([id(8)]);
    await c.suppression.publish(
      c.projectId,
      { kind: "email", value: SUBJECT },
      c.clock.now(),
      "r1" as never,
    );
    expect(await c.deliver(claim, "d1", 2)).toEqual([
      { deliveryId: "d1", action: "ack" },
    ]);
    expect(await c.store.events.get(c.projectId, id(8) as EventId)).toBeNull();
    expect(await c.found(await c.keysOf(SUBJECT))).toEqual([]);
    del.mockRestore();
    // The consumed envelope is gone once the suppressed delivery is acknowledged.
    expect(await c.blobs.head(blobKey)).toBeNull();
  });

  it("erases through the Parquet index end to end, with reduced storage", async () => {
    const c = await setup("direct", { email: "reduced" });
    for (const [n, email] of [
      [10, SUBJECT],
      [11, SUBJECT],
      [12, "other@example.org"],
    ] as const)
      await c.deliver(await c.send(envelope(id(n), email)), `d${n}`);
    const service = new ErasureService({
      meta: c.store.meta,
      suppression: c.suppression,
      reducer: c.reducer,
      kv: c.kv,
      clock: c.clock,
    });
    c.clock.advance(1000);
    const request = await service.request(c.projectId, {
      kind: "email",
      value: SUBJECT,
    });
    await service.confirmDrain(c.projectId, request.id);
    const worker = new ErasureWorker({
      store: c.store,
      blobs: c.blobs,
      reducer: c.reducer,
      index: c.index,
      suppression: c.suppression,
      kv: c.kv,
      queue: { capabilities: { retentionSec: 1 } },
      logger: c.logger,
      clock: c.clock,
      purgePageSize: 1,
    });
    await worker.run();
    const state = await service.get(c.projectId, request.id);
    expect(state?.state).toBe("done");
    expect(await c.store.events.get(c.projectId, id(10) as EventId)).toBeNull();
    expect(await c.store.events.get(c.projectId, id(11) as EventId)).toBeNull();
    expect(
      await c.store.events.get(c.projectId, id(12) as EventId),
    ).not.toBeNull();
    expect(await c.found(await c.keysOf(SUBJECT))).toEqual([]);
    expect(await c.found(await c.keysOf("other@example.org"))).toEqual([
      id(12),
    ]);
  });
});

describe("SubjectIndexer", () => {
  it("builds one entry per key and never changes an unconfigured event", async () => {
    const indexer = new SubjectIndexer({
      reducer: new HmacSubjectReducer({
        secrets: { read: async () => "s" },
        config: undefined,
      }),
    });
    const event = {
      projectId: "1",
      user: { email: "a@example.org" },
    } as never;
    expect(await indexer.keysOf(event)).toEqual([]);
    const entries: SubjectEntry[] = indexer.entries(
      { projectId: "1", issueId: "i", eventId: "e", receivedAt: "t" } as never,
      [{ field: "email", version: "n1.p1", digest: "d" }],
    );
    expect(entries).toHaveLength(1);
    expect(indexer.applyStorage(event, []).user).toEqual({
      email: "a@example.org",
    });
  });
});

describe("maintainSubjectIndex", () => {
  it("compacts closed days under the archive lease, skips a busy project, and logs no subject", async () => {
    const c = await setup("direct");
    await c.deliver(await c.send(envelope(id(20), SUBJECT)));
    const lease = new ArchiveWorker({
      store: c.store,
      blobs: c.blobs,
      archive: new MemoryArchiveStore(),
      queue: c.queue.producer,
      logger: c.logger,
      clock: c.clock,
    });
    const options = {
      index: c.index,
      store: c.store,
      leases: lease,
      logger: c.logger,
    };
    // The day of the event is still open: nothing to compact.
    expect(
      await maintainSubjectIndex(
        options,
        "2024-01-01T12:00:00.000Z" as Timestamp,
      ),
    ).toEqual({ compacted: 0, expired: 0, busy: 0 });
    // A holder that is not us keeps the lease: skipped, not failed.
    const held = await lease.acquire(c.projectId);
    expect(held).not.toBeNull();
    expect(
      await maintainSubjectIndex(
        options,
        "2024-01-03T00:00:00.000Z" as Timestamp,
      ),
    ).toEqual({ compacted: 0, expired: 0, busy: 1 });
    if (held) await lease.release(held);
    expect(
      await maintainSubjectIndex(
        options,
        "2024-01-03T00:00:00.000Z" as Timestamp,
      ),
    ).toEqual({ compacted: 1, expired: 0, busy: 0 });
    expect(c.logger.warn).not.toHaveBeenCalled();
    expect(await c.found(await c.keysOf(SUBJECT))).toEqual([id(20)]);
    const keys = await c.blobs.list("subject-index/");
    expect(keys.items.some((key) => key.includes("/compact/"))).toBe(true);
    expect(keys.items.some((key) => key.includes("/append/"))).toBe(false);
  });

  it("keeps the index day of an event the archive has not yet taken, and expires it once it has", async () => {
    const c = await setup("direct");
    await c.deliver(await c.send(envelope(id(21), SUBJECT)));
    const holder = createLeaseHolder({ store: c.store, clock: c.clock });
    const options = {
      index: c.index,
      store: c.store,
      leases: holder,
      logger: c.logger,
    };
    // Far past retention plus margin, yet the event is still in the active store (archiving lags).
    const later = "2026-01-01T00:00:00.000Z" as Timestamp;
    expect((await maintainSubjectIndex(options, later)).expired).toBe(0);
    expect(await c.found(await c.keysOf(SUBJECT))).toEqual([id(21)]);
    // The archive catches up: the event leaves the active store and its day may expire.
    await c.store.events.deleteBatch(c.projectId, [id(21) as EventId]);
    // An expired day keeps its empty manifest, so `expired` counts the days expired in this run.
    expect((await maintainSubjectIndex(options, later)).expired).toBe(1);
    expect(await c.found(await c.keysOf(SUBJECT))).toEqual([]);
    // The day is already expired: a later run has nothing to do.
    expect((await maintainSubjectIndex(options, later)).expired).toBe(0);
  });
});

describe("duplicate repair of a reduced field", () => {
  it("indexes the stored digest under every readable key version after a rotation", async () => {
    const secrets = {
      read: async (secretId: string) => `secret-${secretId}`,
    };
    const config = (peppers: string[], writePepper: string) => ({
      fields: { email: "hmac" as const },
      peppers: peppers.map((p) => ({ id: p, secretId: p })),
      writePepper,
    });
    const before = new HmacSubjectReducer({
      secrets,
      config: config(["p1"], "p1"),
    });
    const after = new HmacSubjectReducer({
      secrets,
      config: config(["p1", "p2"], "p2"),
    });
    const projectId = "proj" as never;
    const [written] = await before.readKeys(projectId, "email", SUBJECT);
    if (!written) throw new Error("no key");
    const indexer = new SubjectIndexer({
      reducer: after,
      storage: { email: "reduced" },
    });
    const keys = await indexer.keysOfStored(
      { projectId, user: { email: written.digest } },
      [],
    );
    // The digest was made under p1, but the write version is now p2: both labels are indexed.
    expect(keys.map((key) => key.version).sort()).toEqual(
      (await after.readVersions(projectId, "email")).slice().sort(),
    );
    const lookup = await after.readKeys(projectId, "email", SUBJECT);
    expect(
      lookup.some((key) =>
        keys.some((k) => k.version === key.version && k.digest === key.digest),
      ),
    ).toBe(true);
    expect(keys.length).toBe(2);
  });
});

describe("ErasureSuppression secret", () => {
  it("reads a secret source lazily, once, and retries after a failure", async () => {
    const kv = new MemoryKV();
    const reducer = new HmacSubjectReducer({
      secrets: { read: async () => "pepper" },
      config: {
        fields: { email: "hmac" },
        peppers: [{ id: "p1", secretId: "p" }],
        writePepper: "p1",
      },
    });
    const read = vi
      .fn<() => Promise<string>>()
      .mockRejectedValueOnce(new Error("secret store down"))
      .mockResolvedValue("salt");
    const suppression = new ErasureSuppression(kv, read, reducer);
    expect(read).not.toHaveBeenCalled();
    const publish = () =>
      suppression.publish(
        "1" as never,
        { kind: "email", value: "a@example.org" },
        "2024-01-01T00:00:00.000Z" as Timestamp,
        "r" as never,
      );
    await expect(publish()).rejects.toThrow("secret store down");
    await publish();
    await publish();
    expect(read).toHaveBeenCalledTimes(2);
  });
});
