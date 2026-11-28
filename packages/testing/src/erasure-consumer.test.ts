import {
  bootstrapProject,
  ConsumerService,
  type Delivery,
  ErasureSuppression,
  type EventId,
  IngestService,
  type Logger,
  type Message,
  normalizeEvent,
  RecordHandler,
  type Timestamp,
} from "@moriyoshi/errtraq-core";
import { createIngestApp } from "@moriyoshi/errtraq-http";
import { describe, expect, it, vi } from "vitest";
import { MemoryActiveStore } from "./memory-active.js";
import { MemoryBlobStore, MemoryKV, MemoryQueue } from "./memory-other.js";
import { IdentitySubjectReducer } from "./memory-subject.js";
import { DeterministicIdGen, FakeClock } from "./shared.js";

const id = (value: number) => value.toString(16).padStart(32, "0");
const SUBJECT = "subject@example.org";
const envelope = (eventId: string, email: string) =>
  `${JSON.stringify({ event_id: eventId })}\n${JSON.stringify({ type: "event" })}\n${JSON.stringify({ event_id: eventId, message: "boom", user: { email } })}\n`;

async function setup(mode: "direct" | "grouped") {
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
  const suppression = new ErasureSuppression(
    kv,
    "secret",
    new IdentitySubjectReducer(),
  );
  const rateRejection = { issueRateLimit: { events: 100, windowSec: 60 } };
  const consumer = new ConsumerService({
    store,
    blobs,
    kv,
    logger,
    recordMode: mode,
    queue,
    rateRejection,
    suppression,
  });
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
      `/api/${project.project.id}/envelope/?sentry_key=${project.key.publicKey}`,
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
  return {
    store,
    clock,
    kv,
    blobs,
    queue,
    project,
    sent,
    logger,
    consumer,
    suppression,
    send,
    rateRejection,
  };
}

describe.each(["direct", "grouped"] as const)(
  "erasure suppression in the %s consumer",
  (mode) => {
    it("drops a suppressed subject before rate limiting and before storing or publishing", async () => {
      const c = await setup(mode);
      const claim = await c.send(envelope(id(1), SUBJECT));
      await c.suppression.publish(
        c.project.project.id,
        { kind: "email", value: SUBJECT },
        c.clock.now(),
        "r1" as never,
      );
      const before = c.sent.length;
      const increment = vi.spyOn(c.kv, "increment");
      const actions = await c.consumer.handle([
        { id: "d1", topic: "ingest", attempt: 1, message: claim },
      ]);
      expect(actions).toEqual([{ deliveryId: "d1", action: "ack" }]);
      expect(increment).not.toHaveBeenCalled();
      expect(c.sent.length).toBe(before);
      expect(
        await c.store.events.get(c.project.project.id, id(1) as EventId),
      ).toBeNull();
      // The claim check was consumed: a suppressed event leaves no blob behind.
      expect(
        await c.blobs.head(JSON.parse(JSON.stringify(claim.body)).blobKey),
      ).toBeNull();
    });

    it("keeps events of other subjects and events received after the request", async () => {
      const c = await setup(mode);
      await c.suppression.publish(
        c.project.project.id,
        { kind: "email", value: SUBJECT },
        c.clock.now(),
        "r1" as never,
      );
      const other = await c.send(envelope(id(2), "someone@example.org"));
      c.clock.advance(1000);
      const later = await c.send(envelope(id(3), SUBJECT));
      for (const claim of [other, later])
        expect(
          await c.consumer.handle([
            { id: "d", topic: "ingest", attempt: 1, message: claim },
          ]),
        ).toEqual([{ deliveryId: "d", action: "ack" }]);
      const kept = (eventId: number) =>
        mode === "direct"
          ? c.store.events.get(c.project.project.id, id(eventId) as EventId)
          : Promise.resolve(c.sent.some((m) => m.key === id(eventId)));
      expect(await kept(2)).toBeTruthy();
      expect(await kept(3)).toBeTruthy();
    });

    it("retries the delivery when the suppression lookup fails, never dropping open", async () => {
      const c = await setup(mode);
      const claim = await c.send(envelope(id(4), SUBJECT));
      vi.spyOn(c.kv, "get").mockRejectedValue(new Error("kv down"));
      expect(
        await c.consumer.handle([
          { id: "d", topic: "ingest", attempt: 1, message: claim },
        ]),
      ).toEqual([{ deliveryId: "d", action: "retry" }]);
      expect(
        await c.store.events.get(c.project.project.id, id(4) as EventId),
      ).toBeNull();
    });
  },
);

describe("erasure suppression in the record handler", () => {
  async function delivery(
    c: Awaited<ReturnType<typeof setup>>,
    n: number,
    email: string,
  ): Promise<Delivery> {
    const value = await normalizeEvent(
      c.project.project.id,
      id(n) as EventId,
      c.clock.now(),
      { message: "same issue", user: { email } },
    );
    return {
      id: String(n),
      topic: "record",
      attempt: 1,
      message: {
        key: value.event.eventId,
        groupKey: value.event.issueId,
        body: JSON.parse(JSON.stringify({ version: 1, ...value })),
      },
    };
  }

  it("acks a queued record of a subject erased since it was published, before any rate check or write", async () => {
    const c = await setup("grouped");
    const handler = new RecordHandler({
      store: c.store,
      blobs: c.blobs,
      kv: c.kv,
      logger: c.logger,
      rateRejection: { newIssueCap: { issues: 2, windowSec: 60 } },
      suppression: c.suppression,
    });
    const gone = await delivery(c, 10, SUBJECT);
    const kept = await delivery(c, 11, "someone@example.org");
    await c.suppression.publish(
      c.project.project.id,
      { kind: "email", value: SUBJECT },
      c.clock.now() as Timestamp,
      "r1" as never,
    );
    const recordEvents = vi.spyOn(c.store, "recordEvents");
    const increments = vi.spyOn(c.kv, "increment");
    expect(await handler.handle([gone])).toEqual([
      { deliveryId: "10", action: "ack" },
    ]);
    expect(recordEvents).not.toHaveBeenCalled();
    expect(increments).not.toHaveBeenCalled();
    expect(
      await c.store.events.get(c.project.project.id, id(10) as EventId),
    ).toBeNull();
    expect(await handler.handle([kept])).toEqual([
      { deliveryId: "11", action: "ack" },
    ]);
    expect(
      await c.store.events.get(c.project.project.id, id(11) as EventId),
    ).not.toBeNull();
  });
});
