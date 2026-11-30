import { randomUUID } from "node:crypto";
import type { Delivery, Queue } from "@moriyoshi/errtraq-core";
import { queueContract } from "@moriyoshi/errtraq-testing";
import { AckPolicy, jetstreamManager } from "@nats-io/jetstream";
import { connect } from "@nats-io/transport-node";
import { afterAll, describe, expect, it } from "vitest";
import { connectJetStream } from "./jetstream.js";
import { NatsQueue, namesFor } from "./queue.js";
import { configSchema } from "./stack.js";
import type { NatsTransport } from "./transport.js";

/**
 * Opt-in: ERRTRAQ_TEST_NATS=<nats://host:port> of a JetStream-enabled server (2.12 or later,
 * for message scheduling). `pnpm test:nats` starts a pinned container and sets it.
 */
const url = process.env.ERRTRAQ_TEST_NATS;
const transports: NatsTransport[] = [];
const topics = {
  ingest: { physical: "shared" },
  "archive.project": { physical: "shared" },
  notifications: { physical: "shared" },
  contract: { physical: "shared" },
  record: { physical: "record", grouping: "per-key-serial" as const },
};
const freshPrefix = () => `t${randomUUID().replaceAll("-", "").slice(0, 12)}`;

async function makeQueue(
  prefix = freshPrefix(),
  overrides: Record<string, unknown> = {},
): Promise<NatsQueue> {
  const transport = await connectJetStream({
    servers: [url as string],
    auth: "none",
  });
  transports.push(transport);
  return new NatsQueue({
    transport,
    config: configSchema.parse({
      servers: [url],
      streamPrefix: prefix,
      storage: "memory",
      ackWaitSec: 5,
      shutdownGraceMs: 100,
      ...overrides,
    }),
    topics,
    logger: { error: () => {}, warn: () => {} },
  });
}

describe.skipIf(!url)(
  "queue-nats on a real JetStream server",
  { timeout: 30000 },
  () => {
    afterAll(async () => {
      await Promise.all(transports.map((transport) => transport.close()));
    });
    queueContract((): Promise<Queue> => makeQueue(), {
      groupedTopic: "record",
      realTimeDelay: true,
      redeliversAfterLapse: { timeoutMs: 20000 },
    });
    it("shares one durable consumer between two connections", async () => {
      const prefix = freshPrefix();
      const one = await makeQueue(prefix);
      const two = await makeQueue(prefix);
      const seen = new Map<string, number>();
      const controller = new AbortController();
      const handler = async (batch: Delivery[]) => {
        for (const d of batch)
          seen.set(d.message.key, (seen.get(d.message.key) ?? 0) + 1);
        await new Promise((resolve) => setTimeout(resolve, 5));
        return batch.map((d) => ({ deliveryId: d.id, action: "ack" as const }));
      };
      const runs = [
        one.pull.run(handler, controller.signal),
        two.pull.run(handler, controller.signal),
      ];
      try {
        await one.producer.send(
          "ingest",
          Array.from({ length: 50 }, (_, i) => ({ key: `k${i}`, body: i })),
        );
        await expect.poll(() => seen.size, { timeout: 10000 }).toBe(50);
        await new Promise((resolve) => setTimeout(resolve, 300));
        expect([...seen.values()].every((count) => count === 1)).toBe(true);
      } finally {
        controller.abort();
        await Promise.all(runs);
      }
    });
    it("keeps per-key order across two connections with groups spread over partitions", async () => {
      const prefix = freshPrefix();
      const one = await makeQueue(prefix, { groupPartitions: 4 });
      const two = await makeQueue(prefix, { groupPartitions: 4 });
      const groups = Array.from({ length: 8 }, (_, i) => `issue-${i}`);
      const perGroup = 15;
      const live = new Map<string, number>();
      const order = new Map<string, number[]>();
      const handledBy = [0, 0];
      let overlapped = false;
      const handlerFor = (index: number) => async (batch: Delivery[]) => {
        handledBy[index]++;
        const d = batch[0] as Delivery;
        const group = d.message.groupKey as string;
        if ((live.get(group) ?? 0) > 0) overlapped = true;
        live.set(group, 1);
        order.set(group, [
          ...(order.get(group) ?? []),
          d.message.body as number,
        ]);
        await new Promise((resolve) => setTimeout(resolve, 3));
        live.set(group, 0);
        return [{ deliveryId: d.id, action: "ack" as const }];
      };
      const controller = new AbortController();
      const runs = [
        one.pull.run(handlerFor(0), controller.signal),
        two.pull.run(handlerFor(1), controller.signal),
      ];
      try {
        const sent = Array.from({ length: perGroup }, (_, i) =>
          groups.map((groupKey) => ({
            key: `${groupKey}:${i}`,
            groupKey,
            body: i,
          })),
        ).flat();
        await one.producer.send("record", sent.slice(0, 60));
        await two.producer.send("record", sent.slice(60));
        await expect
          .poll(
            () => [...order.values()].reduce((n, items) => n + items.length, 0),
            { timeout: 20000 },
          )
          .toBe(groups.length * perGroup);
        expect(overlapped).toBe(false);
        for (const group of groups)
          expect(order.get(group)).toEqual(
            Array.from({ length: perGroup }, (_, i) => i),
          );
        // Both connections pulled, so the order held under real competition.
        expect(handledBy[0]).toBeGreaterThan(0);
        expect(handledBy[1]).toBeGreaterThan(0);
      } finally {
        controller.abort();
        await Promise.all(runs);
      }
    });
    it("holds a key behind a failing message until it is dead-lettered, then releases it", async () => {
      const prefix = freshPrefix();
      const queue = await makeQueue(prefix, {
        maxDeliveryAttempts: 3,
        groupPartitions: 2,
      });
      const seen: string[] = [];
      const controller = new AbortController();
      const running = queue.pull.run(async (batch) => {
        const d = batch[0] as Delivery;
        seen.push(`${d.message.key}#${d.attempt}`);
        return [
          {
            deliveryId: d.id,
            action:
              d.message.key === "poison"
                ? ("retry" as const)
                : ("ack" as const),
          },
        ];
      }, controller.signal);
      const nc = await connect({ servers: [url as string] });
      try {
        await queue.producer.send("record", [
          { key: "poison", groupKey: "g", body: 1 },
          { key: "after", groupKey: "g", body: 2 },
        ]);
        await expect
          .poll(() => seen.includes("after#1"), { timeout: 15000 })
          .toBe(true);
        expect(seen).toEqual(["poison#1", "poison#2", "poison#3", "after#1"]);
        const names = namesFor(prefix, "record");
        const jsm = await jetstreamManager(nc);
        expect((await jsm.streams.info(names.dlqStream)).state.messages).toBe(
          1,
        );
        await expect.poll(() => queue.idle(), { timeout: 5000 }).toBe(true);
      } finally {
        await nc.close();
        controller.abort();
        await running;
      }
    });
    it("provisions partition consumers with one message in flight and rejects a different existing one", async () => {
      const prefix = freshPrefix();
      const queue = await makeQueue(prefix, { groupPartitions: 3 });
      await queue.producer.send("record", [
        { key: "a", groupKey: "g", body: 1 },
      ]);
      const nc = await connect({ servers: [url as string] });
      try {
        const names = namesFor(prefix, "record");
        const jsm = await jetstreamManager(nc);
        for (let p = 0; p < 3; p++) {
          const info = await jsm.consumers.info(
            names.stream,
            names.partitionConsumer(p),
          );
          expect(info.config.max_ack_pending).toBe(1);
          expect(info.config.filter_subject).toBe(names.partitionSubject(p));
        }
        await jsm.consumers.delete(names.stream, names.partitionConsumer(0));
        await jsm.consumers.add(names.stream, {
          durable_name: names.partitionConsumer(0),
          ack_policy: AckPolicy.Explicit,
          filter_subject: names.partitionSubject(0),
          max_ack_pending: 50,
        });
        const again = await makeQueue(prefix, { groupPartitions: 3 });
        await expect(
          again.producer.send("record", [{ key: "b", groupKey: "g", body: 1 }]),
        ).rejects.toThrow("max_ack_pending");
      } finally {
        await nc.close();
      }
    });
    it("moves a message that keeps failing to the dead-letter stream", async () => {
      const prefix = freshPrefix();
      const queue = await makeQueue(prefix, { maxDeliveryAttempts: 3 });
      const attempts: number[] = [];
      const controller = new AbortController();
      const running = queue.pull.run(async (batch) => {
        attempts.push(...batch.map((d) => d.attempt));
        return batch.map((d) => ({
          deliveryId: d.id,
          action: "retry" as const,
        }));
      }, controller.signal);
      const nc = await connect({ servers: [url as string] });
      try {
        await queue.producer.send("ingest", [{ key: "poison", body: 1 }]);
        await expect.poll(() => attempts.length, { timeout: 10000 }).toBe(3);
        const names = namesFor(prefix, "shared");
        const jsm = await jetstreamManager(nc);
        await expect
          .poll(
            async () =>
              (await jsm.streams.info(names.dlqStream)).state.messages,
            { timeout: 10000 },
          )
          .toBe(1);
        expect((await jsm.streams.info(names.stream)).state.messages).toBe(0);
        expect(attempts).toEqual([1, 2, 3]);
      } finally {
        await nc.close();
        controller.abort();
        await running;
      }
    });
  },
);
