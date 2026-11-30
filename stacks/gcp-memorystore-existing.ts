import { gcsBlob } from "@moriyoshi/errtraq-blob-gcs/stack";
import { defineStack, output, variable } from "@moriyoshi/errtraq-core";
import { memorystoreKv } from "@moriyoshi/errtraq-kv-redis/memorystore/stack";
import { cloudRun } from "@moriyoshi/errtraq-platform-cloud-run/stack";
import { pubsubQueue } from "@moriyoshi/errtraq-queue-pubsub/stack";
import { firestoreStore } from "@moriyoshi/errtraq-store-firestore/stack";
import { IMAGE_VARIABLE, requiredEnv } from "./gcp-env.ts";

const projectId = requiredEnv("ERRTRAQ_GCP_PROJECT");
const region = requiredEnv("ERRTRAQ_GCP_REGION");
const network = requiredEnv("ERRTRAQ_GCP_NETWORK");
const subnetwork = requiredEnv("ERRTRAQ_GCP_SUBNETWORK");
const instanceId = requiredEnv("ERRTRAQ_GCP_MEMORYSTORE_INSTANCE");
const host = requiredEnv("ERRTRAQ_GCP_MEMORYSTORE_HOST");
const caPem = requiredEnv("ERRTRAQ_GCP_MEMORYSTORE_CA_PEM");

/**
 * Cloud Run with the KV in a Memorystore for Valkey instance the operator already runs. The stack
 * creates only the `roles/memorystore.dbConnectionUser` grant, conditioned on that instance. The
 * instance must have IAM authentication and server-authenticated TLS on, and a private endpoint
 * reachable from the network the platform's Direct VPC egress uses. Its CA (a public certificate)
 * is read from the environment and carried in the runtime config.
 *
 * Warning: Cloud NAT is off by default and errtraq creates none. See `gcp-memorystore.ts`.
 */
export default defineStack({
  name: "gcp-ms-existing",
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
    vpc: { network, subnetwork },
  }),
  store: firestoreStore({ projectId, location: region }),
  queue: pubsubQueue({ projectId, region, mode: "shared" }),
  blob: gcsBlob({ location: region }),
  kv: memorystoreKv({
    existing: { host, project: projectId, region, instanceId, caPem },
  }),
  outputs: {
    ingest_url: output("platform", "ingest_url"),
    api_url: output("platform", "api_url"),
  },
});
