import { gcsBlob } from "@moriyoshi/errtraq-blob-gcs/stack";
import { defineStack, output, variable } from "@moriyoshi/errtraq-core";
import { memorystoreKv } from "@moriyoshi/errtraq-kv-redis/memorystore/stack";
import { cloudRun } from "@moriyoshi/errtraq-platform-cloud-run/stack";
import { pubsubQueue } from "@moriyoshi/errtraq-queue-pubsub/stack";
import { firestoreStore } from "@moriyoshi/errtraq-store-firestore/stack";
import { IMAGE_VARIABLE, requiredEnv } from "./gcp-env.ts";

const projectId = requiredEnv("ERRTRAQ_GCP_PROJECT");
const region = requiredEnv("ERRTRAQ_GCP_REGION");

/**
 * Cloud Run with the KV in a Memorystore for Valkey instance, on a network the stack creates
 * (`vpc: { created: {} }`; nothing of the operator's is needed). The instance module creates the
 * network (the `private-network` module: a custom-mode VPC and one subnetwork with Private Google
 * Access, no firewall rule) and the platform takes the network and subnetwork from the instance
 * module's outputs.
 *
 * Only the services that hold the KV join the VPC (`vpcAttach: "required"`). The `notifier` holds
 * none, so it stays outside, keeps its default internet egress and needs no Cloud NAT to call the
 * alert channels.
 *
 * Warning: this stack creates no Cloud NAT (`nat: true` adds a Cloud Router and Cloud NAT, billed by
 * the hour plus per GB). With the default `private-ranges-only` egress the services in the VPC send
 * public traffic (alert webhooks, OIDC JWKS fetches, external APIs) directly, not through the VPC.
 * If you set a role's `vpcEgress` to `all-traffic`, that role has no internet without `nat: true`:
 * only Google APIs (Private Google Access) and the VPC are reachable.
 */
export default defineStack({
  name: "gcp-ms-created-net",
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
    // Only the KV-holding services join the VPC, so the notifier keeps internet egress. Safe here
    // because every other backend is a Google API; keep the default `all` if a database is VPC-only.
    vpcAttach: "required",
    vpc: {
      network: output("kv", "network"),
      subnetwork: output("kv", "subnetwork"),
    },
  }),
  store: firestoreStore({ projectId, location: region }),
  queue: pubsubQueue({ projectId, region, mode: "per-topic" }),
  blob: gcsBlob({ location: region }),
  kv: memorystoreKv({
    project: projectId,
    region,
    vpc: { created: { nat: false } },
  }),
  alerts: {
    channels: {
      ops: {
        type: "slack",
        urlRef: `projects/${projectId}/secrets/errtraq-alerts-ops`,
      },
    },
  },
  outputs: {
    ingest_url: output("platform", "ingest_url"),
    api_url: output("platform", "api_url"),
  },
});
