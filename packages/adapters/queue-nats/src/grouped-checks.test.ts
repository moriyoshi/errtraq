import { describe, expect, it } from "vitest";
import { makeQueue } from "./contract.test.js";
import { FakeJetStream } from "./fake.testing.js";
import { namesFor, PARTITIONS_METADATA } from "./queue.js";

const names = namesFor("errtraq", "record");
const base = {
  storage: "memory" as const,
  replicas: 1,
  workQueue: true,
  schedules: false,
  maxAgeSec: 3600,
};

/** What an operator creates for `partitions` partitions; `tweak` bends one part of it. */
async function operatorSetup(
  fake: FakeJetStream,
  partitions: number,
  tweak: {
    subjects?: string[];
    metadata?: Record<string, string>;
    skip?: number;
    ackPending?: (partition: number) => number | undefined;
    filter?: (partition: number) => string;
  } = {},
) {
  await fake.ensureStream({
    ...base,
    name: names.stream,
    subjects: tweak.subjects ?? [`${names.subject}.*`],
    ...(tweak.metadata ? { metadata: tweak.metadata } : {}),
  });
  for (let p = 0; p < partitions; p++) {
    if (p === tweak.skip) continue;
    const maxAckPending = tweak.ackPending ? tweak.ackPending(p) : 1;
    await fake.ensureConsumer({
      stream: names.stream,
      name: names.partitionConsumer(p),
      filterSubject: tweak.filter?.(p) ?? names.partitionSubject(p),
      ackWaitSec: 5,
      maxDeliver: 6,
      ...(maxAckPending === undefined ? {} : { maxAckPending }),
    });
  }
}
/** Consume until the start-up checks have run, then stop. */
async function consume(
  fake: FakeJetStream,
  overrides: Record<string, unknown>,
) {
  const queue = makeQueue(fake, { provision: false, ...overrides });
  const controller = new AbortController();
  const running = queue.pull.run(async () => [], controller.signal);
  const outcome = await Promise.race([
    running.then(
      () => "ended" as const,
      (error: unknown) => error as Error,
    ),
    new Promise<"running">((resolve) => setTimeout(resolve, 100, "running")),
  ]);
  controller.abort();
  await running.catch(() => {});
  return outcome;
}

describe("operator-provisioned grouped queue (provision: false)", () => {
  it("consumes when every partition consumer is as expected, and creates nothing", async () => {
    const fake = new FakeJetStream();
    await operatorSetup(fake, 4);
    const before = [...fake.created];
    expect(await consume(fake, { groupPartitions: 4 })).toBe("running");
    expect(fake.created).toEqual(before);
  });
  it("refuses a consumer with another max_ack_pending, naming it", async () => {
    const fake = new FakeJetStream();
    await operatorSetup(fake, 4, { ackPending: (p) => (p === 2 ? 50 : 1) });
    const outcome = await consume(fake, { groupPartitions: 4 });
    expect(outcome).toBeInstanceOf(Error);
    expect((outcome as Error).message).toContain(
      `${names.stream}/${names.partitionConsumer(2)}`,
    );
    expect((outcome as Error).message).toContain("max_ack_pending 50");
    expect((outcome as Error).message).toContain("expected 1");
  });
  it("refuses a consumer left at the server default", async () => {
    const fake = new FakeJetStream();
    await operatorSetup(fake, 2, { ackPending: () => undefined });
    expect(
      ((await consume(fake, { groupPartitions: 2 })) as Error).message,
    ).toContain("max_ack_pending 1000");
  });
  it("refuses a missing partition consumer", async () => {
    const fake = new FakeJetStream();
    await operatorSetup(fake, 4, { skip: 3 });
    const outcome = (await consume(fake, { groupPartitions: 4 })) as Error;
    expect(outcome.message).toContain(names.partitionConsumer(3));
    expect(outcome.message).toContain("is missing");
  });
  it("refuses a consumer filtered on another subject", async () => {
    const fake = new FakeJetStream();
    await operatorSetup(fake, 2, {
      filter: (p) => names.partitionSubject(p === 1 ? 0 : p),
    });
    const outcome = (await consume(fake, { groupPartitions: 2 })) as Error;
    expect(outcome.message).toContain(names.partitionConsumer(1));
    expect(outcome.message).toContain(`expected ${names.partitionSubject(1)}`);
  });
  it("refuses a stream that does not store the partition subjects", async () => {
    const fake = new FakeJetStream();
    await operatorSetup(fake, 2, { subjects: [`${names.subject}.0`] });
    expect(
      ((await consume(fake, { groupPartitions: 2 })) as Error).message,
    ).toContain("does not store");
  });
  it("accepts a stream whose subjects use a tail wildcard", async () => {
    const fake = new FakeJetStream();
    await operatorSetup(fake, 2, { subjects: ["errtraq.>"] });
    expect(await consume(fake, { groupPartitions: 2 })).toBe("running");
  });
  it("refuses an absent stream", async () => {
    expect(
      ((await consume(new FakeJetStream(), { groupPartitions: 2 })) as Error)
        .message,
    ).toContain("does not exist");
  });
  it("does not inspect on the producing side", async () => {
    const fake = new FakeJetStream();
    await operatorSetup(fake, 2, { ackPending: () => 50 });
    await makeQueue(fake, {
      provision: false,
      groupPartitions: 2,
    }).producer.send("record", [{ key: "a", groupKey: "g", body: 1 }]);
  });
  it("refuses a partition count that differs from the recorded one, or from the consumers present", async () => {
    const fake = new FakeJetStream();
    await operatorSetup(fake, 8, { metadata: { [PARTITIONS_METADATA]: "8" } });
    const recorded = (await consume(fake, { groupPartitions: 4 })) as Error;
    expect(recorded.message).toContain("set up for 8 partitions");
    expect(recorded.message).toContain("Drain first");
    expect(recorded.message).toContain("operator-provisioned");
    // No metadata: the extra consumers alone give it away.
    const bare = new FakeJetStream();
    await operatorSetup(bare, 8);
    expect(
      ((await consume(bare, { groupPartitions: 4 })) as Error).message,
    ).toContain("8 or more");
    // Fewer than expected is a missing consumer.
    expect(
      ((await consume(bare, { groupPartitions: 16 })) as Error).message,
    ).toContain("is missing");
  });
});

describe("grouped queue the adapter provisions", () => {
  const send = (queue: ReturnType<typeof makeQueue>) =>
    queue.producer.send("record", [{ key: "a", groupKey: "g", body: 1 }]);
  it("records the partition count on the stream", async () => {
    const fake = new FakeJetStream();
    await send(makeQueue(fake, { groupPartitions: 4 }));
    expect((await fake.describeStream(names.stream))?.metadata).toEqual({
      [PARTITIONS_METADATA]: "4",
    });
  });
  it("refuses another count while messages are stored, naming the drain procedure", async () => {
    const fake = new FakeJetStream();
    await send(makeQueue(fake, { groupPartitions: 4 }));
    await expect(send(makeQueue(fake, { groupPartitions: 8 }))).rejects.toThrow(
      /set up for 4 partitions but groupPartitions is 8: 1 messages are still stored.*Drain first: stop the producers/,
    );
    await expect(send(makeQueue(fake, { groupPartitions: 2 }))).rejects.toThrow(
      "Drain first",
    );
    // Nothing was created or removed by the refusals.
    expect(await fake.listConsumers(names.stream)).toHaveLength(4);
    // The same count still works.
    await send(makeQueue(fake, { groupPartitions: 4 }));
  });
  it("re-partitions once the queue is drained: grows, then shrinks", async () => {
    const fake = new FakeJetStream();
    await send(makeQueue(fake, { groupPartitions: 4 }));
    fake.streams.get(names.stream)?.messages.splice(0);
    await send(makeQueue(fake, { groupPartitions: 8 }));
    expect(await fake.listConsumers(names.stream)).toHaveLength(8);
    expect((await fake.describeStream(names.stream))?.metadata).toEqual({
      [PARTITIONS_METADATA]: "8",
    });
    fake.streams.get(names.stream)?.messages.splice(0);
    await send(makeQueue(fake, { groupPartitions: 2 }));
    expect((await fake.listConsumers(names.stream)).sort()).toEqual([
      names.partitionConsumer(0),
      names.partitionConsumer(1),
    ]);
    expect((await fake.describeStream(names.stream))?.metadata).toEqual({
      [PARTITIONS_METADATA]: "2",
    });
  });
  it("adopts an operator-created stream that matches, without recreating it", async () => {
    const fake = new FakeJetStream();
    await operatorSetup(fake, 4);
    await send(makeQueue(fake, { groupPartitions: 4 }));
    expect(fake.created.filter((c) => c.startsWith("stream:"))).toHaveLength(2);
  });
});
