import { gcsBlob } from "@moriyoshi/errtraq-blob-gcs/stack";
import { defineStack } from "@moriyoshi/errtraq-core";
import { firestoreKv } from "@moriyoshi/errtraq-kv-firestore/stack";
import { cloudRun } from "@moriyoshi/errtraq-platform-cloud-run/stack";
import { pubsubQueue } from "@moriyoshi/errtraq-queue-pubsub/stack";
import { firestoreStore } from "@moriyoshi/errtraq-store-firestore/stack";

/**
 * Test-only stack of the alerts proof of `pnpm test:gcp-emulated` (M7d): the stack of `stack.ts`
 * with per-topic queues and an `alerts` section, so the platform adds the `notifier` service
 * next to the one process that hosts every other role. Never deployed (Pub/Sub push
 * authentication is off, as in `stack.ts`). The channel reference is a Secret Manager resource
 * name; the harness answers the Secret Manager call and routes the channel host to a local
 * receiver from a Node preload, so no product code has a test switch.
 */
const gcsEndpoint = process.env.ERRTRAQ_GCP_EMULATOR_GCS_ENDPOINT;
if (!gcsEndpoint)
  throw new Error("ERRTRAQ_GCP_EMULATOR_GCS_ENDPOINT is set by the harness");
const projectId = "errtraq-test";
const region = "europe-west1";

export default defineStack({
  name: "gcp-alerts",
  providers: {
    google: {
      source: "hashicorp/google",
      version: "~> 8.0",
      project: projectId,
      region,
    },
  },
  recordMode: "direct",
  platform: cloudRun({
    projectId,
    region,
    image: `registry.example/errtraq/app@sha256:${"a".repeat(64)}`,
    roles: ["ingest", "api", "consumer", "cron"],
    split: [],
    rateLimit: null,
  }),
  store: firestoreStore({ projectId, location: region }),
  queue: pubsubQueue({
    projectId,
    region,
    mode: "per-topic",
    pushAuth: "none",
  }),
  blob: gcsBlob({
    location: region,
    auth: { mode: "none" },
    endpoint: gcsEndpoint,
  }),
  kv: firestoreKv({ projectId, location: region }),
  alerts: {
    channels: {
      hook: {
        type: "webhook",
        urlRef: `projects/${projectId}/secrets/errtraq-alerts-hook`,
        signingSecretRef: `projects/${projectId}/secrets/errtraq-alerts-hook-signing`,
      },
    },
  },
});
