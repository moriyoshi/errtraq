import { gcsCatalogArchive } from "@moriyoshi/errtraq-archive-iceberg/stack";
import { gcsBlob } from "@moriyoshi/errtraq-blob-gcs/stack";
import { defineStack } from "@moriyoshi/errtraq-core";
import { firestoreKv } from "@moriyoshi/errtraq-kv-firestore/stack";
import { cloudRun } from "@moriyoshi/errtraq-platform-cloud-run/stack";
import { pubsubQueue } from "@moriyoshi/errtraq-queue-pubsub/stack";
import { firestoreStore } from "@moriyoshi/errtraq-store-firestore/stack";

/**
 * Test-only stack of the archive variant of `pnpm test:gcp-emulated`: `stack.ts` plus the
 * `archive` role over the native Iceberg engine (`gcsCatalogArchive`). Never deployed. The
 * catalog image is a placeholder: the harness stands in for the catalog service and routes the
 * archive's two outbound hosts (the catalog and `storage.googleapis.com`) without touching the
 * generated entry (see `archive-preload.mjs`).
 */
const gcsEndpoint = process.env.ERRTRAQ_GCP_EMULATOR_GCS_ENDPOINT;
if (!gcsEndpoint)
  throw new Error("ERRTRAQ_GCP_EMULATOR_GCS_ENDPOINT is set by the harness");
const projectId = "errtraq-test";
const region = "europe-west1";

export default defineStack({
  name: "gcp-archive-emu",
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
    // One function hosts every role: a single process to start and to push to.
    roles: ["ingest", "api", "consumer", "cron", "archive"],
    split: ["api", "archive"],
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
  archive: gcsCatalogArchive({
    projectId,
    location: region,
    image: `registry.example/errtraq/catalog@sha256:${"b".repeat(64)}`,
  }),
  kv: firestoreKv({ projectId, location: region }),
});
