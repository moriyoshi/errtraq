import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import type { Delivery } from "@moriyoshi/errtraq-core";
import { afterAll, describe, it } from "vitest";
import { connectJetStream } from "./jetstream.js";
import { NatsQueue, partitionOf } from "./queue.js";
import { configSchema } from "./stack.js";
import type { NatsTransport } from "./transport.js";

/**
 * Opt-in benchmark of the grouped delivery (one message per handler call on each partition):
 * `pnpm test:nats --bench` (sets ERRTRAQ_BENCH_NATS=1). Pushes MESSAGES grouped messages over
 * KEYS group keys through the record queue of a real server and reports, per partition count and
 * consumer count, the drain throughput and the time between consecutive handler starts on one
 * partition (the cycle: fetch, handler, ack, next fetch). The handler is empty or sleeps
 * WORK_MS (a stand-in for a store write). Two consumers are two adapter sets (own NATS
 * connection each) in this one process, so they compete for the server but share one CPU thread.
 */
const url = process.env.ERRTRAQ_TEST_NATS;
const enabled = process.env.ERRTRAQ_BENCH_NATS === "1";
const MESSAGES = Number(process.env.ERRTRAQ_BENCH_MESSAGES ?? 2000);
const KEYS = 64;
const WORK = [0, 5];
const transports: NatsTransport[] = [];
const topics = {
  record: { physical: "record", grouping: "per-key-serial" as const },
};

const quantile = (values: number[], q: number) =>
  [...values].sort((a, b) => a - b)[
    Math.min(values.length - 1, Math.floor(values.length * q))
  ] ?? 0;

async function connectQueue(prefix: string, partitions: number) {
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
      groupPartitions: partitions,
      ackWaitSec: 30,
    }),
    topics,
    logger: { error: () => {}, warn: () => {} },
  });
}

describe.skipIf(!url || !enabled)(
  "queue-nats grouped delivery benchmark",
  { timeout: 600000 },
  () => {
    afterAll(async () => {
      await Promise.all(transports.map((transport) => transport.close()));
    });
    it("reports throughput and per-partition cycle time", async () => {
      const rows: string[] = [];
      for (const workMs of WORK)
        for (const partitions of [1, 4, 16])
          for (const consumers of [1, 2]) {
            const prefix = `b${randomUUID().replaceAll("-", "").slice(0, 12)}`;
            const sets = await Promise.all(
              Array.from({ length: consumers }, () =>
                connectQueue(prefix, partitions),
              ),
            );
            const starts = new Map<number, number[]>();
            let handled = 0;
            let first = 0;
            let last = 0;
            const handler = async (batch: Delivery[]) => {
              const d = batch[0] as Delivery;
              const now = performance.now();
              if (!first) first = now;
              const partition = partitionOf(
                d.message.groupKey as string,
                partitions,
              );
              const list = starts.get(partition) ?? [];
              list.push(now);
              starts.set(partition, list);
              if (workMs) await new Promise((r) => setTimeout(r, workMs));
              handled++;
              last = performance.now();
              return [{ deliveryId: d.id, action: "ack" as const }];
            };
            const messages = Array.from({ length: MESSAGES }, (_, i) => ({
              key: `m${i}`,
              groupKey: `issue-${i % KEYS}`,
              body: i,
            }));
            // Fill the queue first so the consumers run backlogged.
            const sendStart = performance.now();
            for (let i = 0; i < messages.length; i += 500)
              await (sets[0] as NatsQueue).producer.send(
                "record",
                messages.slice(i, i + 500),
              );
            const sendMs = performance.now() - sendStart;
            const controller = new AbortController();
            const runs = sets.map((set) =>
              set.pull.run(handler, controller.signal),
            );
            const began = performance.now();
            while (handled < MESSAGES && performance.now() - began < 120000)
              await new Promise((r) => setTimeout(r, 20));
            controller.abort();
            await Promise.all(runs);
            const cycles = [...starts.values()].flatMap((list) =>
              list.slice(1).map((t, i) => t - (list[i] as number)),
            );
            rows.push(
              `work ${String(workMs).padStart(2)} ms | partitions ${String(partitions).padStart(2)} | consumers ${consumers} | ` +
                `${handled}/${MESSAGES} in ${(last - first).toFixed(0)} ms = ${((handled / (last - first)) * 1000).toFixed(0)} msg/s | ` +
                `cycle p50 ${quantile(cycles, 0.5).toFixed(1)} ms p95 ${quantile(cycles, 0.95).toFixed(1)} ms | ` +
                `send ${((MESSAGES / sendMs) * 1000).toFixed(0)} msg/s`,
            );
          }
      const report = `\nGrouped delivery, ${MESSAGES} messages over ${KEYS} keys\n${rows.join("\n")}\n`;
      // vitest hides the output of a passing test's console; write past it.
      process.stderr.write(report);
      await writeFile(".agents-workspace/tmp/nats-bench-result.txt", report);
    });
  },
);
