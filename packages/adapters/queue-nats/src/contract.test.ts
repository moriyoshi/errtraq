import type { Queue } from "@moriyoshi/errtraq-core";
import { queueContract } from "@moriyoshi/errtraq-testing";
import { describe, expect, it } from "vitest";
import { FakeJetStream } from "./fake.testing.js";
import { NatsQueue, namesFor } from "./queue.js";
import { configSchema } from "./stack.js";

const topics = {
  ingest: { physical: "shared" },
  "archive.project": { physical: "shared" },
  notifications: { physical: "shared" },
  contract: { physical: "shared" },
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
      grouping: "none",
      retentionSec: 604800,
    });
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
