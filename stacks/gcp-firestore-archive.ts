import { gcsCatalogArchive } from "@moriyoshi/errtraq-archive-iceberg/stack";
import { gcsBlob } from "@moriyoshi/errtraq-blob-gcs/stack";
import { defineStack, output, variable } from "@moriyoshi/errtraq-core";
import { firestoreKv } from "@moriyoshi/errtraq-kv-firestore/stack";
import { cloudRun } from "@moriyoshi/errtraq-platform-cloud-run/stack";
import { pubsubQueue } from "@moriyoshi/errtraq-queue-pubsub/stack";
import { firestoreStore } from "@moriyoshi/errtraq-store-firestore/stack";
import { IMAGE_VARIABLE, requiredEnv } from "./gcp-env.ts";

const projectId = requiredEnv("ERRTRAQ_GCP_PROJECT");
const region = requiredEnv("ERRTRAQ_GCP_REGION");
// The released lakekeeper-firestore image in your Artifact Registry (a sha256 digest), built with
// the catalog repository's deploy/cloudbuild.yaml. This stack never builds it.
const catalogImage = requiredEnv("ERRTRAQ_GCP_CATALOG_IMAGE");

/**
 * The Firestore stack with the archive tier (M7g2): the `archive` service (worker on Pub/Sub push,
 * planner and housekeeping on Cloud Scheduler) writes an Iceberg table with errtraq's own committer
 * to a warehouse GCS bucket, through a Lakekeeper catalog on Firestore that runs as a private Cloud
 * Run service (`run.invoker` only). The archive and api services call the catalog with a Cloud Run
 * ID token; the warehouse and the table are created by the archive service at first use. Hot events
 * older than a project's `retentionDays` move to the archive; `archiveRetentionDays` bounds their
 * total life. `archive.project` needs its own queue, so the queue is per-topic.
 */
export default defineStack({
  // Stack names are at most 20 characters (service account ids).
  name: "gcp-fs-archive",
  providers: {
    google: {
      source: "hashicorp/google",
      version: "~> 8.0",
      project: projectId,
      region,
      tags: { app: "errtraq" },
    },
  },
  variables: { [IMAGE_VARIABLE]: { type: "string", sensitive: false } },
  archiveRetentionDays: 730,
  platform: cloudRun({
    projectId,
    region,
    image: variable(IMAGE_VARIABLE),
  }),
  store: firestoreStore({ projectId, location: region }),
  queue: pubsubQueue({ projectId, region, mode: "per-topic" }),
  blob: gcsBlob({ location: region }),
  archive: gcsCatalogArchive({
    projectId,
    location: region,
    image: catalogImage,
  }),
  kv: firestoreKv({ projectId, location: region }),
  outputs: {
    ingest_url: output("platform", "ingest_url"),
    api_url: output("platform", "api_url"),
    catalog_url: output("archive", "service_url"),
  },
});
