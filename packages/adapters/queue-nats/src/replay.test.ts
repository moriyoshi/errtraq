import { describe, expect, it } from "vitest";
import { FakeJetStream } from "./fake.testing.js";
import { namesFor, partitionOf } from "./queue.js";
import { createNatsDeadLetterReplay, replayConsumerName } from "./replay.js";

const encoder = new TextEncoder();
const base = {
  workQueue: false,
  schedules: false,
  storage: "memory" as const,
  replicas: 1,
  maxAgeSec: 3600,
};
async function world(physical = "shared", grouped = false) {
  const fake = new FakeJetStream();
  const names = namesFor("errtraq", physical);
  await fake.ensureStream({
    ...base,
    name: names.stream,
    subjects: grouped ? [`${names.subject}.*`] : [names.subject],
  });
  await fake.ensureStream({
    ...base,
    name: names.dlqStream,
    subjects: [names.dlqSubject],
  });
  const dead = async (message: unknown) =>
    fake.publish(names.dlqSubject, encoder.encode(JSON.stringify(message)), {
      headers: {
        "Errtraq-Topic": "ingest",
        "Errtraq-Dead-Reason": "handler failed",
        "Errtraq-Attempts": "5",
      },
    });
  const replay = createNatsDeadLetterReplay({
    transport: fake,
    streamPrefix: "errtraq",
    physical,
    grouped,
    groupPartitions: 4,
  });
  return { fake, names, dead, replay };
}

describe("NATS dead-letter replay", () => {
  it("a dry run before any replay creates no consumer and sends nothing", async () => {
    const w = await world();
    await w.dead({ key: "e1", body: {} });
    await w.dead({ key: "e2", body: {} });
    const found = await w.replay.peek(100);
    expect(found).toMatchObject({ count: 2, exact: false });
    expect(found.note).toContain("created by the first --execute");
    expect(w.fake.created.some((c) => c.startsWith("consumer:"))).toBe(false);
    expect(w.fake.stored(w.names.stream)).toEqual([]);
    expect(w.fake.stored(w.names.dlqStream)).toHaveLength(2);
  });

  it("execute publishes each dead letter back to the queue's subject, then acknowledges it", async () => {
    const w = await world();
    await w.dead({ key: "e1", body: { a: 1 } });
    await w.dead({ key: "e2", body: { a: 2 } });
    const batch = await w.replay.lease(10);
    expect(batch).toHaveLength(2);
    const outcome = await w.replay.resend(batch);
    expect(outcome.failed).toEqual([]);
    // Sent, and still in the dead-letter stream until acknowledged.
    expect(w.fake.stored(w.names.stream, w.names.subject)).toHaveLength(2);
    expect(w.fake.stored(w.names.dlqStream)).toHaveLength(2);
    expect(await w.replay.remove(outcome.sent)).toBe(0);
    expect(w.fake.stored(w.names.dlqStream)).toEqual([]);
    const [first] = w.fake.stored(w.names.stream, w.names.subject);
    expect(first?.headers).toEqual({ "errtraq-topic": "ingest" });
    expect(JSON.parse(new TextDecoder().decode(first?.data))).toEqual({
      key: "e1",
      body: { a: 1 },
    });
    expect(w.fake.created).toContain(
      `consumer:${w.names.dlqStream}/${replayConsumerName("errtraq", "shared")}`,
    );
  });

  it("a publish the server refuses leaves the message in the dead-letter stream", async () => {
    const w = await world();
    await w.dead({ key: "e1", body: {} });
    w.fake.failPublishTo = w.names.subject;
    const batch = await w.replay.lease(10);
    const outcome = await w.replay.resend(batch);
    expect(outcome.sent).toEqual([]);
    expect(outcome.failed).toHaveLength(1);
    await w.replay.release(outcome.failed);
    expect(w.fake.stored(w.names.dlqStream)).toHaveLength(1);
    expect(w.fake.stored(w.names.stream)).toEqual([]);
  });

  it("returns a grouped message to its group's partition subject", async () => {
    const w = await world("record", true);
    await w.dead({ key: "e1", body: {}, groupKey: "issue-7" });
    const batch = await w.replay.lease(10);
    const outcome = await w.replay.resend(batch);
    await w.replay.remove(outcome.sent);
    const subject = w.names.partitionSubject(partitionOf("issue-7", 4));
    expect(w.fake.stored(w.names.stream, subject)).toHaveLength(1);
  });

  it("keeps a grouped message without a group in the dead-letter stream", async () => {
    const w = await world("record", true);
    await w.dead({ key: "e1", body: {} });
    const outcome = await w.replay.resend(await w.replay.lease(10));
    expect(outcome.sent).toEqual([]);
    expect(outcome.failed).toHaveLength(1);
    expect(w.fake.stored(w.names.stream)).toEqual([]);
  });

  it("peeks through the replay consumer once it exists and returns what it saw", async () => {
    const w = await world();
    await w.dead({ key: "e1", body: {} });
    await w.replay.release(await w.replay.lease(1));
    const found = await w.replay.peek(10);
    expect(found).toMatchObject({ count: 1, exact: true });
    expect(w.fake.stored(w.names.dlqStream)).toHaveLength(1);
  });

  it("refuses a queue without a dead-letter stream", async () => {
    const fake = new FakeJetStream();
    const replay = createNatsDeadLetterReplay({
      transport: fake,
      streamPrefix: "errtraq",
      physical: "shared",
      grouped: false,
      groupPartitions: 4,
    });
    await expect(replay.peek(1)).rejects.toThrow("no dead-letter stream");
    await expect(replay.lease(1)).rejects.toThrow("no dead-letter stream");
  });
});
