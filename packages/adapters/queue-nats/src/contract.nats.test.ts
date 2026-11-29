import { randomUUID } from "node:crypto";
import type { Delivery, Queue } from "@moriyoshi/errtraq-core";
import { queueContract } from "@moriyoshi/errtraq-testing";
import { jetstreamManager } from "@nats-io/jetstream";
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
