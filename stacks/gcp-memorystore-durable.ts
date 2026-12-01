import { gcsBlob } from "@moriyoshi/errtraq-blob-gcs/stack";
import { defineStack, output, variable } from "@moriyoshi/errtraq-core";
import { firestoreKv } from "@moriyoshi/errtraq-kv-firestore/stack";
import { memorystoreKv } from "@moriyoshi/errtraq-kv-redis/memorystore/stack";
import { cloudRun } from "@moriyoshi/errtraq-platform-cloud-run/stack";
import { pubsubQueue } from "@moriyoshi/errtraq-queue-pubsub/stack";
import { firestoreStore } from "@moriyoshi/errtraq-store-firestore/stack";
import { IMAGE_VARIABLE, requiredEnv } from "./gcp-env.ts";

const projectId = requiredEnv("ERRTRAQ_GCP_PROJECT");
const region = requiredEnv("ERRTRAQ_GCP_REGION");
// The operator's VPC network and subnetwork. The platform's `vpc` takes literal values (no stack
// variables), so both the platform and the KV read them from the environment, like the project.
const network = requiredEnv("ERRTRAQ_GCP_NETWORK");
const subnetwork = requiredEnv("ERRTRAQ_GCP_SUBNETWORK");

/**
 * An explicit `durableKv` (KV_MANAGED_PLAN section 16). `kv` (rate-limit windows, alert
 * throttles) is a Memorystore for Valkey instance that the stack creates on the operator's
 * network; the durable group (the erasure suppression list and drain markers, the project id
 * counter) is a separate Firestore KV database under `durableKv`. Without `durableKv` the active
 * store (Firestore here) serves the group, so the override is optional; this stack keeps it to
 * show it. Erasure by subject (`subjectIndex`) is on.
 *
 * Warning: Cloud NAT is off by default and errtraq creates none; see `stacks/gcp-memorystore.ts`.
 */
export default defineStack({
  name: "gcp-mstore-durable",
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
  kv: memorystoreKv({ project: projectId, region, network, subnetwork }),
  // The durable group: Firestore, persistent, so no warning.
  durableKv: firestoreKv({ projectId, location: region }),
  subjectIndex: {
    suppressionSecretId: "projects/example-project/secrets/errtraq-erasure",
    peppers: [
      {
        id: "p1",
        secretId: "projects/example-project/secrets/errtraq-pepper-1",
      },
    ],
    writePepper: "p1",
  },
  outputs: {
    ingest_url: output("platform", "ingest_url"),
    api_url: output("platform", "api_url"),
  },
});
