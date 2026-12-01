import { fsBlob } from "@moriyoshi/errtraq-blob-fs/stack";
import { defineStack, env } from "@moriyoshi/errtraq-core";
import { memoryKv } from "@moriyoshi/errtraq-kv-memory/stack";
import { standalone } from "@moriyoshi/errtraq-platform-standalone/stack";
import { natsQueue } from "@moriyoshi/errtraq-queue-nats/stack";
import { sqlite } from "@moriyoshi/errtraq-store-sql/stack";

/**
 * The standalone process on a durable NATS JetStream queue instead of the in-process one: the
 * queue survives a restart, several processes (on a shared store) can consume it, and recording is
 * grouped (the `record` role applies each issue's events in order) because queue-nats serializes
 * its record queue per issue. NATS is the operator's own server (K-D4).
 */
export default defineStack({
  name: "local-nats",
  providers: {},
  platform: standalone({
    host: env("ERRTRAQ_HOST", { defaultValue: "127.0.0.1" }),
    port: env("ERRTRAQ_PORT", { defaultValue: "8787", valueType: "number" }),
    tokenDirectory: env("ERRTRAQ_DATA_DIR", { defaultValue: ".errtraq" }),
    rateLimit: 10000,
    roles: ["ingest", "api", "consumer", "record", "cron"],
    split: [],
    http: ["ingest", "api"],
  }),
  store: sqlite({
    path: env("ERRTRAQ_DATA_DIR", {
      defaultValue: ".errtraq",
      suffix: "/events.sqlite",
    }),
  }),
  recordMode: "grouped",
  // The server and the stream prefix come from the environment so a test (`pnpm test:nats`) can
  // point two processes at a throwaway server; the defaults are a local server and `errtraq`.
  queue: natsQueue({
    servers: [process.env.ERRTRAQ_NATS_URL ?? "nats://127.0.0.1:4222"],
    ...(process.env.ERRTRAQ_NATS_PREFIX
      ? { streamPrefix: process.env.ERRTRAQ_NATS_PREFIX }
      : {}),
  }),
  blob: fsBlob({
    root: env("ERRTRAQ_DATA_DIR", {
      defaultValue: ".errtraq",
      suffix: "/blobs",
    }),
  }),
  kv: memoryKv(),
});
