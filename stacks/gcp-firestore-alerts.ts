import { gcsBlob } from "@moriyoshi/errtraq-blob-gcs/stack";
import { defineStack, output, variable } from "@moriyoshi/errtraq-core";
import { firestoreKv } from "@moriyoshi/errtraq-kv-firestore/stack";
import { cloudRun } from "@moriyoshi/errtraq-platform-cloud-run/stack";
import { pubsubQueue } from "@moriyoshi/errtraq-queue-pubsub/stack";
import { firestoreStore } from "@moriyoshi/errtraq-store-firestore/stack";
import { IMAGE_VARIABLE, requiredEnv } from "./gcp-env.ts";

const projectId = requiredEnv("ERRTRAQ_GCP_PROJECT");
const region = requiredEnv("ERRTRAQ_GCP_REGION");

/**
 * The per-topic Firestore stack with alerts (M7d). The channel references are Secret Manager
 * resource names the operator creates; only the `notifier` service's account may access them. The
 * `notifications` topic has a push subscription (with the same OIDC push identity as the other
 * consumers) to the notifier service. The notifier calls out to the channel hosts: a service
 * attached to a VPC with `vpcEgress: "all-traffic"` needs Cloud NAT for that egress.
 */
export default defineStack({
  // Stack names are at most 20 characters (service account ids).
  name: "gcp-fs-alerts",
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
  platform: cloudRun({
    projectId,
    region,
    image: variable(IMAGE_VARIABLE),
    // Delivered to the notifier too, so alerts carry issue links.
    publicApiUrl: "https://errtraq.example.com",
  }),
  store: firestoreStore({ projectId, location: region }),
  queue: pubsubQueue({ projectId, region, mode: "per-topic" }),
  blob: gcsBlob({ location: region }),
  kv: firestoreKv({ projectId, location: region }),
  alerts: {
    channels: {
      ops: {
        type: "slack",
        urlRef: `projects/${projectId}/secrets/errtraq-alerts-ops`,
      },
      hook: {
        type: "webhook",
        urlRef: `projects/${projectId}/secrets/errtraq-alerts-hook`,
        signingSecretRef: `projects/${projectId}/secrets/errtraq-alerts-hook-signing`,
      },
    },
  },
  outputs: {
    ingest_url: output("platform", "ingest_url"),
    api_url: output("platform", "api_url"),
  },
});
