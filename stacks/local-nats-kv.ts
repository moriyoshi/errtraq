import { fsBlob } from "@moriyoshi/errtraq-blob-fs/stack";
import { defineStack, env } from "@moriyoshi/errtraq-core";
import { natsKv } from "@moriyoshi/errtraq-kv-nats/stack";
import { standalone } from "@moriyoshi/errtraq-platform-standalone/stack";
import { memoryQueue } from "@moriyoshi/errtraq-queue-memory/stack";
import { sqlite } from "@moriyoshi/errtraq-store-sql/stack";

/**
 * The standalone process with its KV (rate counters, alert markers, the erasure suppression list)
 * in a NATS JetStream KV bucket instead of memory: it survives a restart and is shared by every
 * process that points at the same server. NATS 2.11 or later with JetStream; the server is the
 * operator's own, and its URL comes from `ERRTRAQ_NATS_URL` when the process starts.
 */
export default defineStack({
  name: "local-nats-kv",
  providers: {},
  platform: standalone({
    host: env("ERRTRAQ_HOST", { defaultValue: "127.0.0.1" }),
    port: env("ERRTRAQ_PORT", { defaultValue: "8787", valueType: "number" }),
    tokenDirectory: env("ERRTRAQ_DATA_DIR", { defaultValue: ".errtraq" }),
    rateLimit: 10000,
    roles: ["ingest", "api", "consumer", "cron"],
    split: [],
    http: ["ingest", "api"],
  }),
  store: sqlite({
    path: env("ERRTRAQ_DATA_DIR", {
      defaultValue: ".errtraq",
      suffix: "/events.sqlite",
    }),
  }),
  queue: memoryQueue(),
  blob: fsBlob({
    root: env("ERRTRAQ_DATA_DIR", {
      defaultValue: ".errtraq",
      suffix: "/blobs",
    }),
  }),
  kv: natsKv({
    servers: [
      env("ERRTRAQ_NATS_URL", { defaultValue: "nats://127.0.0.1:4222" }),
    ],
  }),
});
