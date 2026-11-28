import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { join, resolve } from "node:path";
import { queueContract } from "@moriyoshi/errtraq-testing";
import { Miniflare } from "miniflare";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { create } from "./runtime.ts";

const TOPICS = ["ingest", "archive.project", "notifications", "contract"];
const accountId = "0123456789abcdef0123456789abcdef";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// Opt-in: `pnpm test:cf-queue` starts Miniflare and sets ERRTRAQ_CF_QUEUE=1.
describe.skipIf(process.env.ERRTRAQ_CF_QUEUE !== "1")(
  "Cloudflare Queues on Miniflare",
  () => {
    let directory, outfile;
    const opened = [];
    beforeAll(() => {
      directory = mkdtempSync(resolve(".agents-workspace/tmp/m6e-worker-"));
      outfile = join(directory, "worker.mjs");
      const build = spawnSync(
        "pnpm",
        [
          "--filter",
          "@moriyoshi/errtraq-cli",
          "exec",
          "esbuild",
          "../../scripts/cf-queue/workers-entry.mjs",
          "--bundle",
          "--platform=browser",
          "--format=esm",
          "--conditions=development",
          `--outfile=${outfile}`,
        ],
        { encoding: "utf8" },
      );
      expect(build.status, build.stderr).toBe(0);
    });
    afterAll(() => rmSync(directory, { recursive: true, force: true }));
    afterEach(async () => {
      for (const env of opened.splice(0)) await env.close();
    });

    /** One Miniflare queue "main" (consumer: this Worker) with a dead-letter queue "dlq". */
    async function open({
      maxRetries = 3,
      retryDelay = 0,
      batchSize = 10,
    } = {}) {
      const incoming = [];
      const waiters = [];
      const dead = [];
      const server = createServer(async (req, res) => {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const body = JSON.parse(Buffer.concat(chunks).toString() || "null");
        if (req.url === "/dead") {
          dead.push(...body);
          res.end("{}");
          return;
        }
        const item = { deliveries: body, res };
        const waiter = waiters.shift();
        if (waiter) waiter(item);
        else incoming.push(item);
      });
      await new Promise((r) => server.listen(0, "127.0.0.1", r));
      const mf = new Miniflare({
        modules: true,
        scriptPath: outfile,
        compatibilityDate: "2026-01-01",
        cf: false,
        bindings: { RELAY: `http://127.0.0.1:${server.address().port}` },
        queueProducers: { Q: "main", DLQ: "dlq" },
        queueConsumers: {
          main: {
            maxBatchSize: batchSize,
            maxBatchTimeout: 0,
            maxRetries,
            retryDelay,
            deadLetterQueue: "dlq",
          },
          dlq: { maxBatchTimeout: 0 },
        },
      });
      await mf.ready;
      const queue = create({
        config: { accountId },
        bindings: { ERRTRAQ_QUEUE_SHARED: await mf.getQueueProducer("Q") },
        dependencies: {},
        topics: Object.fromEntries(
          TOPICS.map((topic) => [
            topic,
            { physical: "shared", producerBinding: "ERRTRAQ_QUEUE_SHARED" },
          ]),
        ),
      });
      /** Run `handler` on the next batch the in-workerd bridge relays; null if none arrives. */
      const next = async (handler, waitMs = 4000) => {
        const item =
          incoming.shift() ??
          (await Promise.race([
            new Promise((r) => waiters.push(r)),
            sleep(waitMs).then(() => null),
          ]));
        if (!item) return null;
        let results;
        try {
          results = await handler(item.deliveries);
        } catch {
          item.res.writeHead(500).end();
          return item.deliveries;
        }
        item.res.end(JSON.stringify(results));
        return item.deliveries;
      };
      const env = {
        mf,
        queue,
        dead,
        next,
        close: async () => {
          for (const item of incoming) item.res.writeHead(500).end();
          await mf.dispose();
          server.closeAllConnections();
          server.close();
        },
      };
      opened.push(env);
      return env;
    }
    const drivers = new WeakMap();

    queueContract(
      async () => {
        const env = await open();
        drivers.set(env.queue, env);
        return env.queue;
      },
      {
        skip: { pull: true, delay: true },
        deliverPush: async (queue, handler) => {
          await drivers.get(queue).next(handler);
        },
      },
    );

    const ack = (batch) =>
      batch.map((d) => ({ deliveryId: d.id, action: "ack" }));
    it("delivers a message with its attempt count and redelivers retries", async () => {
      const { queue, next } = await open();
      await queue.producer.send("ingest", [{ key: "a", body: { n: 1 } }]);
      const attempts = [];
      for (let i = 0; i < 2; i++)
        await next(async (batch) => {
          attempts.push(...batch.map((d) => [d.message.key, d.attempt]));
          return batch.map((d) => ({
            deliveryId: d.id,
            action: d.attempt === 1 ? "retry" : "ack",
          }));
        });
      expect(attempts).toEqual([
        ["a", 1],
        ["a", 2],
      ]);
      expect(await next(async (b) => ack(b), 500)).toBeNull();
    });
    it("acks some and retries others of one batch", async () => {
      const { queue, next } = await open();
      await queue.producer.send("ingest", [
        { key: "a", body: 1 },
        { key: "b", body: 2 },
        { key: "c", body: 3 },
      ]);
      const seen = [];
      const handler = async (batch) => {
        seen.push(batch.map((d) => `${d.message.key}${d.attempt}`));
        return batch.map((d) => ({
          deliveryId: d.id,
          action: d.message.key === "b" && d.attempt === 1 ? "retry" : "ack",
        }));
      };
      for (let i = 0; i < 3; i++) await next(handler, 1500);
      expect(seen.flat().sort()).toEqual(["a1", "b1", "b2", "c1"]);
    });
    it("redelivers the whole batch when the handler throws, then acks", async () => {
      const { queue, next } = await open();
      await queue.producer.send("ingest", [{ key: "a", body: 1 }]);
      let calls = 0;
      for (let i = 0; i < 2; i++)
        await next(async (batch) => {
          calls++;
          if (calls === 1) throw new Error("boom");
          return ack(batch);
        });
      expect(calls).toBe(2);
      expect(await next(async (b) => ack(b), 500)).toBeNull();
    });
    it("retries a message with no result and never acks it", async () => {
      const { queue, next } = await open();
      await queue.producer.send("ingest", [{ key: "a", body: 1 }]);
      const attempts = [];
      for (let i = 0; i < 2; i++)
        await next(async (batch) => {
          attempts.push(batch[0].attempt);
          return batch[0].attempt === 1 ? [] : ack(batch);
        });
      expect(attempts).toEqual([1, 2]);
    });
    it("dead-letters a message after maxRetries redeliveries", async () => {
      // maxRetries 2 means three deliveries in all, then the dead-letter queue.
      const env = await open({ maxRetries: 2 });
      await env.queue.producer.send("ingest", [{ key: "poison", body: 1 }]);
      const attempts = [];
      for (let i = 0; i < 4; i++)
        await env.next(async (batch) => {
          attempts.push(...batch.map((d) => d.attempt));
          return batch.map((d) => ({ deliveryId: d.id, action: "retry" }));
        }, 1500);
      expect(attempts).toEqual([1, 2, 3]);
      await expect.poll(() => env.dead.length, { timeout: 5000 }).toBe(1);
      expect(JSON.parse(env.dead[0].body).message.key).toBe("poison");
    });
    it("honours a per-message retry delay and a producer delay", async () => {
      const { queue, next } = await open();
      const sentAt = Date.now();
      await queue.producer.send("ingest", [{ key: "later", body: 1 }], {
        delaySec: 2,
      });
      await next(async (batch) => {
        expect(Date.now() - sentAt).toBeGreaterThanOrEqual(1800);
        return batch.map((d) => ({
          deliveryId: d.id,
          action: "retry",
          delaySec: 2,
        }));
      });
      const retriedAt = Date.now();
      await next(async (batch) => {
        expect(Date.now() - retriedAt).toBeGreaterThanOrEqual(1800);
        expect(batch[0].attempt).toBe(2);
        return ack(batch);
      });
    });
    it("sends more than 100 messages in chunks and delivers each once", async () => {
      const { queue, next } = await open({ batchSize: 100 });
      await queue.producer.send(
        "ingest",
        Array.from({ length: 230 }, (_, i) => ({ key: `k${i}`, body: i })),
      );
      const keys = [];
      while (keys.length < 230) {
        const batch = await next(async (b) => {
          expect(b.length).toBeLessThanOrEqual(100);
          return ack(b);
        }, 3000);
        if (!batch) break;
        keys.push(...batch.map((d) => d.message.key));
      }
      expect(new Set(keys).size).toBe(230);
    });
    it("produces and consumes from inside workerd through the real binding", async () => {
      const { mf, next } = await open();
      const response = await mf.dispatchFetch("http://localhost/", {
        method: "POST",
        body: JSON.stringify({
          topic: "notifications",
          messages: [{ key: "w", body: { from: "worker" } }],
        }),
      });
      expect(response.status).toBe(200);
      let seen;
      await next(async (batch) => {
        seen = batch[0];
        return ack(batch);
      });
      expect(seen).toMatchObject({
        topic: "notifications",
        message: { key: "w", body: { from: "worker" } },
        attempt: 1,
      });
    });
  },
);
