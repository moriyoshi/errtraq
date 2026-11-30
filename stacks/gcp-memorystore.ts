import { gcsBlob } from "@moriyoshi/errtraq-blob-gcs/stack";
import { defineStack, output, variable } from "@moriyoshi/errtraq-core";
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
 * Cloud Run with the KV in a Memorystore for Valkey instance that the stack creates on the
 * operator's network, authenticated by IAM (the service account's access token; no password).
 * Every service reaches the instance's private endpoint through Direct VPC egress on that
 * network, so the platform and the instance take the same network and subnetwork.
 *
 * Warning: Cloud NAT is off by default and errtraq creates none (it is billed hourly). With the
 * default `private-ranges-only` egress public traffic (Pub/Sub, Firestore, alert webhooks, OIDC
 * JWKS) leaves Cloud Run directly and needs no NAT; if you set a role's `vpcEgress` to
 * `all-traffic`, give the subnetwork Cloud NAT or Private Google Access first.
 */
export default defineStack({
  name: "gcp-memorystore",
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
  outputs: {
    ingest_url: output("platform", "ingest_url"),
    api_url: output("platform", "api_url"),
  },
});
