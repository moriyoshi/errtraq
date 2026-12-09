import type { Queue } from "@moriyoshi/errtraq-core";
import { queueContract } from "@moriyoshi/errtraq-testing";
import { describe, expect, it, vi } from "vitest";
import { FakeJetStream } from "./fake.testing.js";
import { NatsQueue, namesFor, partitionOf } from "./queue.js";
import { configSchema } from "./stack.js";

const topics = {
  ingest: { physical: "shared" },
  "archive.project": { physical: "shared" },
  notifications: { physical: "shared" },
  contract: { physical: "shared" },
  record: { physical: "record", grouping: "per-key-serial" as const },
};
const settings = {
  servers: ["nats://localhost:4222"],
  ackWaitSec: 5,
  shutdownGraceMs: 100,
};
export function makeQueue(
  fake = new FakeJetStream(),
  overrides: Record<string, unknown> = {},
): NatsQueue {
  return new NatsQueue({
    transport: fake,
    config: configSchema.parse({ ...settings, ...overrides }),
    topics,
    logger: { error: () => {}, warn: () => {} },
  });
}

describe("queue-nats on the in-process JetStream fake", () => {
  queueContract((): Queue => makeQueue(), {
    groupedTopic: "record",
    realTimeDelay: true,
    redeliversAfterLapse: { timeoutMs: 10000 },
  });
});

describe("queue-nats behaviour", () => {
  it("declares honest capabilities", () => {
    const fake = new FakeJetStream();
    fake.maxPayload = 65536;
    const queue = makeQueue(fake);
    expect(queue.capabilities).toMatchObject({
      delivery: "pull",
      delay: true,
      dlq: true,
      grouping: "per-key-serial",
      physicalQueues: {
        shared: { grouping: "none", delay: true },
        record: { grouping: "per-key-serial", delay: false },
      },
      retentionSec: 604800,
      deadLetterRetentionSec: 1209600,
    });
    expect(
      makeQueue(fake, { dlqRetentionSec: 7200 }).capabilities
        .deadLetterRetentionSec,
    ).toBe(7200);
    expect(
      makeQueue(fake, { dlq: false }).capabilities.deadLetterRetentionSec,
    ).toBeUndefined();
    expect(queue.capabilities.maxBytes).toBe(65536 - 8192);
    expect((queue as Queue).push).toBeUndefined();
    expect(makeQueue(fake, { dlq: false }).capabilities.dlq).toBe(false);
  });
  it("derives stream, consumer and subject names from the prefix", () => {
    const names = namesFor("errtraq", "archive_project");
    expect(names).toMatchObject({
      stream: "errtraq_archive_project",
      consumer: "errtraq_archive_project_pull",
      dlqStream: "errtraq_archive_project_dlq",
      subject: "errtraq.archive_project.msg",
      dlqSubject: "errtraq.archive_project.dlq",
    });
    expect(names.scheduleSubject("t")).toBe("errtraq.archive_project.sched.t");
  });
  it("provisions absent streams and the consumer once, and never when provisioning is off", async () => {
    const fake = new FakeJetStream();
    const queue = makeQueue(fake);
    await queue.producer.send("ingest", [{ key: "a", body: 1 }]);
    await queue.producer.send("ingest", [{ key: "b", body: 1 }]);
    expect(fake.created).toEqual([
      "stream:errtraq_shared",
      "stream:errtraq_shared_dlq",
      "consumer:errtraq_shared/errtraq_shared_pull",
    ]);
    const stream = fake.streams.get("errtraq_shared");
    expect(stream?.spec).toMatchObject({ workQueue: true, schedules: true });
    expect(
      fake.consumers.get("errtraq_shared/errtraq_shared_pull")?.spec,
    ).toMatchObject({ maxDeliver: 6, ackWaitSec: 5 });
    const bare = new FakeJetStream();
    await bare.ensureStream({
      name: "errtraq_shared",
      subjects: ["errtraq.shared.msg"],
      maxAgeSec: 60,
      storage: "memory",
      replicas: 1,
      workQueue: true,
      schedules: false,
    });
    bare.created.length = 0;
    await makeQueue(bare, { provision: false }).producer.send("ingest", [
      { key: "a", body: 1 },
    ]);
    expect(bare.created).toEqual([]);
  });
  it("rejects unknown topics and sends a delayed message through a schedule", async () => {
    const fake = new FakeJetStream();
    const queue = makeQueue(fake);
    await expect(
      queue.producer.send("nope", [{ key: "a", body: 1 }]),
    ).rejects.toThrow("Unknown queue topic");
    await queue.producer.send("ingest", [{ key: "a", body: 1 }], {
      delaySec: 30,
    });
    const [stored] = fake.stored("errtraq_shared");
    expect(stored?.subject).toBe("errtraq.shared.msg");
    expect((stored?.availableAt ?? 0) - Date.now()).toBeGreaterThan(25000);
  });
  it("dead-letters a message that fails its last attempt, then acknowledges it", async () => {
    const fake = new FakeJetStream();
    const queue = makeQueue(fake, { maxDeliveryAttempts: 2 });
    await queue.producer.send("ingest", [{ key: "poison", body: 1 }]);
    const attempts: number[] = [];
    const controller = new AbortController();
    const running = queue.pull.run(async (batch) => {
      attempts.push(...batch.map((d) => d.attempt));
      return batch.map((d) => ({
        deliveryId: d.id,
        action: "retry" as const,
      }));
    }, controller.signal);
    try {
      for (let i = 0; i < 200 && !fake.stored("errtraq_shared_dlq").length; i++)
        await new Promise((resolve) => setTimeout(resolve, 20));
      expect(attempts).toEqual([1, 2]);
      const [dead] = fake.stored("errtraq_shared_dlq");
      expect(dead?.headers).toMatchObject({
        "errtraq-topic": "ingest",
        "errtraq-dead-reason": "handler failed",
        "errtraq-attempts": "2",
      });
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(fake.stored("errtraq_shared", "errtraq.shared.msg")).toEqual([]);
    } finally {
      controller.abort();
      await running;
    }
  });
  it("keeps the message when the dead-letter move fails, and finishes it on the extra delivery", async () => {
    const fake = new FakeJetStream();
    fake.failPublishTo = "errtraq.shared.dlq";
    const queue = makeQueue(fake, { maxDeliveryAttempts: 1 });
    await queue.producer.send("ingest", [{ key: "poison", body: 1 }]);
    const calls: number[] = [];
    const controller = new AbortController();
    const running = queue.pull.run(async (batch) => {
      calls.push(...batch.map((d) => d.attempt));
      return batch.map((d) => ({ deliveryId: d.id, action: "retry" as const }));
    }, controller.signal);
    try {
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(fake.stored("errtraq_shared")).toHaveLength(1);
      expect(calls).toEqual([1]);
    } finally {
      controller.abort();
      await running;
    }
  });
  it("isolates a throwing handler call to the message that fails", async () => {
    const fake = new FakeJetStream();
    const queue = makeQueue(fake);
    await queue.producer.send("ingest", [
      { key: "bad", body: null },
      { key: "good", body: null },
    ]);
    const calls: string[][] = [];
    const controller = new AbortController();
    const running = queue.pull.run(async (batch) => {
      calls.push(batch.map((d) => d.message.key));
      if (batch.some((d) => d.message.key === "bad")) throw new Error("poison");
      return batch.map((d) => ({ deliveryId: d.id, action: "ack" as const }));
    }, controller.signal);
    try {
      await new Promise((resolve) => setTimeout(resolve, 150));
      expect(calls.slice(0, 3)).toEqual([["bad", "good"], ["bad"], ["good"]]);
      expect(fake.stored("errtraq_shared", "errtraq.shared.msg")).toHaveLength(
        1,
      );
    } finally {
      controller.abort();
      await running;
    }
  });
  it("dead-letters an undecodable message without calling the handler", async () => {
    const fake = new FakeJetStream();
    const queue = makeQueue(fake);
    await queue.producer.send("ingest", [{ key: "a", body: 1 }]);
    await fake.publish(
      "errtraq.shared.msg",
      new TextEncoder().encode("not json"),
      {
        headers: { "Errtraq-Topic": "ingest" },
      },
    );
    const keys: string[] = [];
    const controller = new AbortController();
    const running = queue.pull.run(async (batch) => {
      keys.push(...batch.map((d) => d.message.key));
      return batch.map((d) => ({ deliveryId: d.id, action: "ack" as const }));
    }, controller.signal);
    try {
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(keys).toEqual(["a"]);
      expect(fake.stored("errtraq_shared_dlq")).toHaveLength(1);
    } finally {
      controller.abort();
      await running;
    }
  });
});

describe("queue-nats grouped delivery", () => {
  const run = (
    queue: NatsQueue,
    handler: Parameters<NatsQueue["pull"]["run"]>[0],
  ) => {
    const controller = new AbortController();
    return {
      controller,
      done: queue.pull.run(handler, controller.signal),
    };
  };
  it("maps a group to a stable partition", () => {
    expect(partitionOf("issue-a", 16)).toBe(partitionOf("issue-a", 16));
    expect(partitionOf("", 16)).toBe(0x811c9dc5 % 16);
    expect(partitionOf("a", 1)).toBe(0);
    const spread = new Set(
      Array.from({ length: 200 }, (_, i) => partitionOf(`issue-${i}`, 16)),
    );
    expect(spread.size).toBe(16);
  });
  it("provisions one consumer per partition with one message in flight, and no schedules", async () => {
    const fake = new FakeJetStream();
    const queue = makeQueue(fake, { groupPartitions: 4 });
    await queue.producer.send("record", [{ key: "a", groupKey: "g", body: 1 }]);
    const stream = fake.streams.get("errtraq_record");
    expect(stream?.spec).toMatchObject({
      workQueue: true,
      schedules: false,
      subjects: ["errtraq.record.msg.*"],
    });
    expect(fake.streams.has("errtraq_record_dlq")).toBe(true);
    const consumers = [...fake.consumers].filter(([key]) =>
      key.startsWith("errtraq_record/"),
    );
    expect(consumers.map(([, c]) => c.spec.maxAckPending)).toEqual([
      1, 1, 1, 1,
    ]);
    expect(consumers.map(([, c]) => c.spec.filterSubject)).toEqual(
      [0, 1, 2, 3].map((p) => `errtraq.record.msg.${p}`),
    );
    // The unordered queue is untouched.
    expect(fake.streams.has("errtraq_shared")).toBe(false);
  });
  it("stores a group's messages on its partition, in send order", async () => {
    const fake = new FakeJetStream();
    const queue = makeQueue(fake, { groupPartitions: 8 });
    await queue.producer.send(
      "record",
      Array.from({ length: 6 }, (_, i) => ({
        key: `e${i}`,
        groupKey: "issue-1",
        body: i,
      })),
    );
    const subject = `errtraq.record.msg.${partitionOf("issue-1", 8)}`;
    const stored = fake.stored("errtraq_record", subject);
    expect(
      stored.map((m) => JSON.parse(new TextDecoder().decode(m.data)).key),
    ).toEqual(["e0", "e1", "e2", "e3", "e4", "e5"]);
  });
  it("rejects a delay and a missing group key on a grouped topic", async () => {
    const queue = makeQueue();
    await expect(
      queue.producer.send("record", [{ key: "a", groupKey: "g", body: 1 }], {
        delaySec: 5,
      }),
    ).rejects.toThrow(RangeError);
    await expect(
      queue.producer.send("record", [{ key: "a", body: 1 }]),
    ).rejects.toThrow("requires a group key");
  });
  it("hands a grouped queue one message per call", async () => {
    const queue = makeQueue(new FakeJetStream(), { groupPartitions: 1 });
    await queue.producer.send(
      "record",
      ["a", "b", "c"].map((key) => ({ key, groupKey: "g", body: 1 })),
    );
    const sizes: number[] = [];
    const { controller, done } = run(queue, async (batch) => {
      sizes.push(batch.length);
      return batch.map((d) => ({ deliveryId: d.id, action: "ack" as const }));
    });
    try {
      await vi.waitFor(() => expect(sizes).toHaveLength(3));
      expect(sizes).toEqual([1, 1, 1]);
    } finally {
      controller.abort();
      await done;
    }
  });
  it("lets a poison message block only its partition until it is dead-lettered, then releases the key", async () => {
    const fake = new FakeJetStream();
    const queue = makeQueue(fake, {
      maxDeliveryAttempts: 2,
      groupPartitions: 1,
    });
    await queue.producer.send("record", [
      { key: "poison", groupKey: "g", body: 1 },
      { key: "after", groupKey: "g", body: 2 },
    ]);
    const seen: string[] = [];
    const { controller, done } = run(queue, async (batch) => {
      const first = batch[0];
      if (!first) return [];
      seen.push(`${first.message.key}#${first.attempt}`);
      return [
        {
          deliveryId: first.id,
          action:
            first.message.key === "poison"
              ? ("retry" as const)
              : ("ack" as const),
        },
      ];
    });
    try {
      await vi.waitFor(() => expect(seen).toContain("after#1"), {
        timeout: 5000,
      });
      // The key is blocked behind the poison message through all its attempts, in order.
      expect(seen).toEqual(["poison#1", "poison#2", "after#1"]);
      expect(fake.stored("errtraq_record_dlq")).toHaveLength(1);
    } finally {
      controller.abort();
      await done;
    }
  });
  it("reports idle only when nothing is stored or running", async () => {
    const queue = makeQueue(new FakeJetStream(), { groupPartitions: 1 });
    expect(await queue.idle()).toBe(true);
    await queue.producer.send("record", [{ key: "a", groupKey: "g", body: 1 }]);
    expect(await queue.idle()).toBe(false);
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let started = false;
    const { controller, done } = run(queue, async (batch) => {
      started = true;
      await gate;
      return batch.map((d) => ({ deliveryId: d.id, action: "ack" as const }));
    });
    try {
      await vi.waitFor(() => expect(started).toBe(true));
      expect(await queue.idle()).toBe(false);
      release?.();
      await vi.waitFor(async () => expect(await queue.idle()).toBe(true));
    } finally {
      release?.();
      controller.abort();
      await done;
    }
  });
  it("rejects a conflicting grouping of one physical queue", () => {
    expect(
      () =>
        new NatsQueue({
          transport: new FakeJetStream(),
          config: configSchema.parse(settings),
          topics: {
            a: { physical: "x", grouping: "per-key-serial" },
            b: { physical: "x" },
          },
        }),
    ).toThrow("Conflicting physical queue grouping");
  });
  it("refuses a consumer that exists with another max_ack_pending", async () => {
    const fake = new FakeJetStream();
    await fake.ensureConsumer({
      stream: "s",
      name: "c",
      filterSubject: "x",
      ackWaitSec: 5,
      maxDeliver: 3,
      maxAckPending: 100,
    });
    await expect(
      fake.ensureConsumer({
        stream: "s",
        name: "c",
        filterSubject: "x",
        ackWaitSec: 5,
        maxDeliver: 3,
        maxAckPending: 1,
      }),
    ).rejects.toThrow("max_ack_pending");
  });
});
