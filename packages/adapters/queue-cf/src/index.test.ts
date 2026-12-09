import type { BatchResult, Delivery } from "@moriyoshi/errtraq-core";
import { InvalidQueueMessageError } from "@moriyoshi/errtraq-core/queue";
import { queueContract } from "@moriyoshi/errtraq-testing";
import { describe, expect, it } from "vitest";
import { assertSafeStackImports } from "../../../../scripts/adapter-stack-check.js";
import { FakeCfQueue } from "./fake.testing.js";
import { CfQueue, create, QueueSendError } from "./runtime.js";
import { cloudflareQueue, configSchema, infra, manifest } from "./stack.js";

const accountId = "0123456789abcdef0123456789abcdef";
const TOPICS = ["ingest", "archive.project", "notifications", "contract"];
function setup(fake = new FakeCfQueue(), logs: unknown[][] = []) {
  const queue = new CfQueue({
    bindings: { ERRTRAQ_QUEUE_SHARED: fake },
    topics: Object.fromEntries(
      TOPICS.map((topic) => [
        topic,
        { physical: "shared", producerBinding: "ERRTRAQ_QUEUE_SHARED" },
      ]),
    ),
    consumers: [{ physical: "shared", eventSource: "main", topics: TOPICS }],
    logger: {
      warn: (...args: unknown[]) => void logs.push(["warn", ...args]),
      error: (...args: unknown[]) => void logs.push(["error", ...args]),
    },
  });
  return { queue, fake, logs };
}
/** Hand the next due batch to the bridge, returning the real ack and retry calls it made. */
async function deliver(
  queue: CfQueue,
  fake: FakeCfQueue,
  handler: (batch: Delivery[]) => Promise<BatchResult>,
) {
  const taken = fake.take();
  if (!taken) return null;
  await queue.push.handle(taken.batch, handler);
  return taken.calls;
}

describe("queue-cf contract through the fake platform", () => {
  const fakes = new WeakMap<object, FakeCfQueue>();
  queueContract(
    async () => {
      const { queue, fake } = setup();
      fakes.set(queue, fake);
      return queue;
    },
    {
      deliverPush: async (queue, handler) => {
        const fake = fakes.get(queue);
        if (!fake) throw new Error("Missing fake");
        await deliver(queue as CfQueue, fake, handler);
      },
    },
  );
});

describe("producer", () => {
  it("wraps each message in a topic envelope and sends text bodies", async () => {
    const { queue, fake } = setup();
    await queue.producer.send("ingest", [
      { key: "a", body: { n: 1 } },
      { key: "b", body: null, groupKey: "g" },
    ]);
    expect(fake.sends).toEqual([{ size: 2, options: undefined }]);
    expect(fake.pending.map((item) => JSON.parse(item.body as string))).toEqual(
      [
        { topic: "ingest", message: { key: "a", body: { n: 1 } } },
        { topic: "ingest", message: { key: "b", body: null, groupKey: "g" } },
      ],
    );
  });
  it("applies the delay to the whole send and bounds it", async () => {
    const { queue, fake } = setup();
    await queue.producer.send("ingest", [{ key: "a", body: 1 }], {
      delaySec: 86400,
    });
    expect(fake.sends[0]?.options).toEqual({ delaySeconds: 86400 });
    expect(fake.take()).toBeNull();
    for (const delaySec of [86401, -1, 1.5, Number.NaN, Infinity])
      await expect(
        queue.producer.send("ingest", [{ key: "a", body: 1 }], { delaySec }),
      ).rejects.toBeInstanceOf(RangeError);
    expect(fake.sends).toHaveLength(1);
  });
  it("rejects unknown topics and a missing binding", async () => {
    const { queue } = setup();
    await expect(
      queue.producer.send("nope", [{ key: "a", body: 1 }]),
    ).rejects.toThrow(/Unknown or unavailable/);
    const bare = new CfQueue({
      bindings: {},
      topics: { ingest: { physical: "s", producerBinding: "X" } },
      consumers: [],
    });
    await expect(
      bare.producer.send("ingest", [{ key: "a", body: 1 }]),
    ).rejects.toThrow(/Missing queue binding X/);
  });
  it("splits at 100 messages per sendBatch", async () => {
    const { queue, fake } = setup();
    await queue.producer.send(
      "ingest",
      Array.from({ length: 250 }, (_, i) => ({ key: `k${i}`, body: i })),
    );
    expect(fake.sends.map((send) => send.size)).toEqual([100, 100, 50]);
    expect(fake.pending).toHaveLength(250);
  });
  it("splits at 256 KB per sendBatch counting 100 bytes of metadata per message", async () => {
    const { queue, fake } = setup();
    // About 100 000 bytes of body each: two fit (2 x 100 100 < 256 000), the third does not.
    const body = "x".repeat(99_900);
    await queue.producer.send(
      "ingest",
      Array.from({ length: 5 }, (_, i) => ({ key: `k${i}`, body })),
    );
    expect(fake.sends.map((send) => send.size)).toEqual([2, 2, 1]);
  });
  it("accepts the largest message and rejects one byte more, sending nothing", async () => {
    const { queue, fake } = setup();
    const overhead = JSON.stringify({
      topic: "ingest",
      message: { key: "k", body: "" },
    }).length;
    const max = queue.capabilities.maxBytes - overhead;
    await queue.producer.send("ingest", [{ key: "k", body: "x".repeat(max) }]);
    expect(fake.sends).toHaveLength(1);
    await expect(
      queue.producer.send("ingest", [
        { key: "ok", body: 1 },
        { key: "k", body: "x".repeat(max + 1) },
      ]),
    ).rejects.toThrow(/maxBytes/);
    expect(fake.sends).toHaveLength(1);
  });
  it("counts multibyte characters as bytes", async () => {
    const { queue, fake } = setup();
    await expect(
      queue.producer.send("ingest", [{ key: "k", body: "あ".repeat(50_000) }]),
    ).rejects.toThrow(/maxBytes/);
    expect(fake.sends).toHaveLength(0);
  });
  it("validates the whole batch before sending", async () => {
    const { queue, fake } = setup();
    await expect(
      queue.producer.send("ingest", [
        { key: "good", body: 1 },
        { key: "bad", body: new Date() },
      ]),
    ).rejects.toBeInstanceOf(InvalidQueueMessageError);
    expect(fake.sends).toHaveLength(0);
  });
  it("reports a failure of a single chunk as is and of a later chunk as partial", async () => {
    const one = setup();
    one.fake.failSendAt = 0;
    await expect(
      one.queue.producer.send("ingest", [{ key: "a", body: 1 }]),
    ).rejects.toThrow("send failed");
    const many = setup();
    many.fake.failSendAt = 1;
    const error = await many.queue.producer
      .send(
        "ingest",
        Array.from({ length: 150 }, (_, i) => ({ key: `k${i}`, body: i })),
      )
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(QueueSendError);
    expect(error).toMatchObject({ accepted: 100, total: 150 });
    expect(many.fake.pending).toHaveLength(100);
  });
});

describe("consumer bridge", () => {
  const send = (_fake: FakeCfQueue, queue: CfQueue, keys: string[]) =>
    queue.producer.send(
      "ingest",
      keys.map((key) => ({ key, body: key })),
    );
  it("maps messages to deliveries and acks through each message", async () => {
    const { queue, fake } = setup();
    await send(fake, queue, ["a", "b"]);
    const seen: Delivery[] = [];
    const calls = await deliver(queue, fake, async (batch) => {
      seen.push(...batch);
      return batch.map((d) => ({ deliveryId: d.id, action: "ack" as const }));
    });
    expect(seen.map((d) => [d.topic, d.message.key, d.attempt])).toEqual([
      ["ingest", "a", 1],
      ["ingest", "b", 1],
    ]);
    expect(calls?.map((c) => c.action)).toEqual(["ack", "ack"]);
    expect(fake.pending).toHaveLength(0);
  });
  it("acks some and retries others, with per-message delay, from one result list", async () => {
    const { queue, fake } = setup();
    await send(fake, queue, ["a", "b", "c"]);
    const calls = await deliver(queue, fake, async (batch) => [
      { deliveryId: batch[0]?.id ?? "", action: "ack" },
      { deliveryId: batch[1]?.id ?? "", action: "retry", delaySec: 30 },
      { deliveryId: batch[2]?.id ?? "", action: "retry" },
    ]);
    expect(calls).toEqual([
      { id: "m1", action: "ack" },
      { id: "m2", action: "retry", delaySeconds: 30 },
      { id: "m3", action: "retry", delaySeconds: undefined },
    ]);
    expect(fake.pending.map((p) => [p.id, p.attempts])).toEqual([
      ["m2", 2],
      ["m3", 2],
    ]);
    expect(fake.take()?.batch.messages.map((m) => m.id)).toEqual(["m3"]);
    fake.advance(30_000);
    expect(fake.take()?.batch.messages.map((m) => m.id)).toContain("m2");
  });
  it("retries every message when the handler throws and never acks", async () => {
    const { queue, fake } = setup();
    await send(fake, queue, ["a", "b"]);
    const calls = await deliver(queue, fake, async () => {
      throw new Error("boom");
    });
    expect(calls?.map((c) => c.action)).toEqual(["retry", "retry"]);
    expect(fake.pending.map((p) => p.attempts)).toEqual([2, 2]);
  });
  it("retries messages with a missing, duplicate or unknown result", async () => {
    const { queue, fake } = setup();
    await send(fake, queue, ["a", "b", "c"]);
    const calls = await deliver(queue, fake, async (batch) => [
      { deliveryId: batch[0]?.id ?? "", action: "ack" },
      { deliveryId: batch[0]?.id ?? "", action: "retry" },
      { deliveryId: batch[1]?.id ?? "", action: "ack" },
      { deliveryId: batch[1]?.id ?? "", action: "ack" },
      { deliveryId: "ghost", action: "ack" },
    ]);
    expect(calls?.map((c) => `${c.id}:${c.action}`)).toEqual([
      "m1:retry",
      "m2:retry",
      "m3:retry",
    ]);
  });
  it("retries on a malformed result list", async () => {
    const { queue, fake } = setup();
    await send(fake, queue, ["a"]);
    const calls = await deliver(
      queue,
      fake,
      async () => undefined as unknown as BatchResult,
    );
    expect(calls?.map((c) => c.action)).toEqual(["retry"]);
  });
  it("clamps retry delays to 24 hours and drops non-finite ones", async () => {
    const { queue, fake, logs } = setup();
    await send(fake, queue, ["a", "b", "c"]);
    const calls = await deliver(queue, fake, async (batch) => [
      { deliveryId: batch[0]?.id ?? "", action: "retry", delaySec: 1e9 },
      { deliveryId: batch[1]?.id ?? "", action: "retry", delaySec: -5 },
      { deliveryId: batch[2]?.id ?? "", action: "retry", delaySec: Number.NaN },
    ]);
    expect(calls?.map((c) => c.delaySeconds)).toEqual([86400, 0, undefined]);
    expect(logs.length).toBeGreaterThanOrEqual(3);
  });
  it("retries malformed messages without calling the handler for them", async () => {
    const { queue, fake, logs } = setup();
    fake.pending.push(
      { id: "x1", body: "not json", attempts: 1, due: 0 },
      {
        id: "x2",
        body: JSON.stringify({ topic: "zzz", message: { key: "k", body: 1 } }),
        attempts: 1,
        due: 0,
      },
      {
        id: "x3",
        body: JSON.stringify({ topic: "ingest", message: { key: "k" } }),
        attempts: 1,
        due: 0,
      },
    );
    let called = false;
    const calls = await deliver(queue, fake, async () => {
      called = true;
      return [];
    });
    expect(called).toBe(false);
    expect(calls?.map((c) => c.action)).toEqual(["retry", "retry", "retry"]);
    expect(logs.map((l) => (l[2] as { reason: string }).reason)).toEqual([
      "invalid JSON",
      "invalid envelope",
      "invalid envelope",
    ]);
  });
  it("accepts a JSON object body as well as text", async () => {
    const { queue, fake } = setup();
    fake.pending.push({
      id: "j",
      body: { topic: "ingest", message: { key: "k", body: 5 } },
      attempts: 1,
      due: 0,
    });
    const seen: Delivery[] = [];
    await deliver(queue, fake, async (batch) => {
      seen.push(...batch);
      return batch.map((d) => ({ deliveryId: d.id, action: "ack" as const }));
    });
    expect(seen[0]?.message).toEqual({ key: "k", body: 5 });
  });
  it("retries the whole batch of an unknown queue", async () => {
    const { queue, fake } = setup(new FakeCfQueue("other"));
    await queue.producer.send("ingest", [{ key: "a", body: 1 }]);
    const calls = await deliver(queue, fake, async () => []);
    expect(calls?.map((c) => c.action)).toEqual(["retry"]);
  });
  it("keeps going when an ack throws", async () => {
    const { queue, fake, logs } = setup();
    await send(fake, queue, ["a", "b"]);
    const taken = fake.take();
    if (!taken) throw new Error("no batch");
    const [first, second] = taken.batch.messages;
    const acked: string[] = [];
    const batch = {
      queue: "main",
      messages: [
        {
          ...first,
          ack: () => {
            throw new Error("gone");
          },
        },
        { ...second, ack: () => void acked.push("b") },
      ],
    } as never;
    await queue.push.handle(batch, async (items) =>
      items.map((d) => ({ deliveryId: d.id, action: "ack" as const })),
    );
    expect(acked).toEqual(["b"]);
    expect(logs[0]?.[0]).toBe("error");
  });
  it("sends a message to the dead-letter queue once its retries are exhausted", async () => {
    const { queue, fake } = setup(new FakeCfQueue("main", 2));
    await send(fake, queue, ["poison"]);
    const attempts: number[] = [];
    for (let i = 0; i < 6; i++)
      await deliver(queue, fake, async (batch) => {
        attempts.push(...batch.map((d) => d.attempt));
        return batch.map((d) => ({
          deliveryId: d.id,
          action: "retry" as const,
        }));
      });
    // maxRetries 2 means three deliveries in all, then the message is dead-lettered.
    expect(attempts).toEqual([1, 2, 3]);
    expect(fake.pending).toHaveLength(0);
    expect(fake.dead).toHaveLength(1);
  });
});

describe("stack", () => {
  it("keeps the stack helper's import graph free of runtime code", async () => {
    await assertSafeStackImports(new URL("./stack.ts", import.meta.url));
  });
  it("accepts account and tuning and rejects anything else", () => {
    expect(configSchema.parse({ accountId })).toMatchObject({
      mode: "shared",
      batchSize: 10,
      maxBatchWaitSec: 5,
      maxDeliveryAttempts: 5,
      dlq: true,
    });
    for (const bad of [
      {},
      { accountId: "ABC" },
      { accountId, batchSize: 101 },
      { accountId, batchSize: 0 },
      { accountId, maxBatchWaitSec: 61 },
      { accountId, maxDeliveryAttempts: 102 },
      { accountId, retryDelaySec: 86401 },
      { accountId, maxConcurrency: 251 },
      { accountId, jurisdiction: "us" },
      { accountId, extra: 1 },
    ])
      expect(configSchema.safeParse(bad).success).toBe(false);
  });
  it("declares a Workers queue without grouping, with push delivery, delay and a DLQ", () => {
    expect(manifest).toMatchObject({
      id: "queue-cf",
      kind: "queue",
      runtimes: ["workers"],
      requires: [],
      capabilities: {
        delivery: "push",
        grouping: "none",
        delay: true,
        dlq: true,
        maxBytes: 127_900,
      },
    });
    const selection = cloudflareQueue({ accountId });
    expect(selection).toMatchObject({
      manifest,
      runtimeModule: "@moriyoshi/errtraq-queue-cf/runtime",
    });
    expect(Object.keys(infra.topics?.routes ?? {}).sort()).toEqual([
      "archive.project",
      "ingest",
      "notifications",
    ]);
  });
  it("describes whole-binding queue bindings and the module call", () => {
    const { infra: per } = cloudflareQueue({
      accountId,
      mode: "per-topic",
      maxConcurrency: 4,
      maxDeliveryAttempts: 7,
      retryDelaySec: 20,
      jurisdiction: "eu",
    });
    expect(per.module).toMatchObject({
      provider: "cloudflare",
      component: "queues",
    });
    expect(per.bindings.map((b) => [b.name, b.kind, b.platformType])).toEqual([
      ["ERRTRAQ_QUEUE_INGEST", "platform", "queue"],
      ["ERRTRAQ_QUEUE_ARCHIVE_PROJECT", "platform", "queue"],
      ["ERRTRAQ_QUEUE_NOTIFICATIONS", "platform", "queue"],
    ]);
    expect(per.topics?.settings?.ingest).toEqual({
      batchSize: 10,
      maxConcurrency: 4,
      dlq: { enabled: true, maxReceiveCount: 7 },
      extras: {
        maxBatchWaitSec: 5,
        maxDeliveryAttempts: 7,
        retryDelaySec: 20,
      },
    });
    expect(Object.values(per.capabilities.produce ?? {})).toEqual([
      null,
      null,
      null,
    ]);
    const inputs = per.inputs(
      { accountId },
      {
        functions: [],
        triggers: [
          {
            kind: "queue",
            functionId: "consumer",
            physical: "ingest",
            resource: null,
            topics: ["ingest"],
            settings: {},
          },
        ],
      },
    );
    expect(inputs).toMatchObject({
      account_id: accountId,
      jurisdiction: "eu",
      physical_queues: {
        ingest: {
          batch_size: 10,
          max_batch_timeout_sec: 5,
          max_concurrency: 4,
          max_retries: 6,
          retry_delay_sec: 20,
          dlq_enabled: true,
        },
      },
    });
  });
  it("delivers the archive queue one message at a time, as the archive worker's budget is per project", () => {
    const { infra: per } = cloudflareQueue({
      accountId,
      mode: "per-topic",
      batchSize: 25,
    });
    expect(per.topics?.settings?.ingest?.batchSize).toBe(25);
    expect(per.topics?.settings?.archive_project?.batchSize).toBe(1);
    const inputs = per.inputs(
      { accountId },
      {
        functions: [],
        triggers: ["ingest", "archive_project"].map((physical) => ({
          kind: "queue" as const,
          functionId: "consumer",
          physical,
          resource: null,
          topics: [],
          settings: {},
        })),
      },
    ) as { physical_queues: Record<string, { batch_size: number }> };
    expect(inputs.physical_queues.ingest?.batch_size).toBe(25);
    expect(inputs.physical_queues.archive_project?.batch_size).toBe(1);
    // One shared queue carries the archive topic with the rest: no special size applies.
    expect(
      cloudflareQueue({ accountId, mode: "shared", batchSize: 25 }).infra.topics
        ?.settings?.shared?.batchSize,
    ).toBe(25);
  });
  it("requires nothing at construction and builds from a create context", () => {
    const fake = new FakeCfQueue();
    const queue = create({
      config: { accountId },
      bindings: { ERRTRAQ_QUEUE_SHARED: fake },
      dependencies: {},
      topics: {
        ingest: { physical: "shared", producerBinding: "ERRTRAQ_QUEUE_SHARED" },
      },
    });
    expect(queue.capabilities.grouping).toBe("none");
    expect(queue.push).toBeDefined();
    expect((queue as { pull?: unknown }).pull).toBeUndefined();
  });
});

describe("Cloudflare dead-letter retention", () => {
  it("declares the stack's dlqRetentionSec, or the service default the module leaves", () => {
    expect(setup().queue.capabilities.deadLetterRetentionSec).toBe(345600);
    expect(
      new CfQueue({
        bindings: {},
        topics: {},
        consumers: [],
        deadLetterRetentionSec: 86400,
      }).capabilities.deadLetterRetentionSec,
    ).toBe(86400);
    expect(
      create({
        config: { accountId: "a", dlqRetentionSec: 7200 },
        bindings: {},
      } as never).capabilities.deadLetterRetentionSec,
    ).toBe(7200);
  });
});

describe("Cloudflare queue retention", () => {
  it("declares the service default of 4 days, or the configured one", () => {
    expect(setup().queue.capabilities.retentionSec).toBe(345600);
    expect(
      new CfQueue({
        bindings: {},
        topics: {},
        consumers: [],
        retentionSec: 7200,
      }).capabilities.retentionSec,
    ).toBe(7200);
  });
});
