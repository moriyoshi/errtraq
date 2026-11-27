import { gcsBlob } from "@moriyoshi/errtraq-blob-gcs/stack";
import { defineStack, output, variable } from "@moriyoshi/errtraq-core";
import { firestoreKv } from "@moriyoshi/errtraq-kv-firestore/stack";
import { cloudRun } from "@moriyoshi/errtraq-platform-cloud-run/stack";
import { pubsubQueue } from "@moriyoshi/errtraq-queue-pubsub/stack";
import { postgres } from "@moriyoshi/errtraq-store-sql/postgres/stack";
import { IMAGE_VARIABLE, requiredEnv } from "./gcp-env.ts";

const projectId = requiredEnv("ERRTRAQ_GCP_PROJECT");
const region = requiredEnv("ERRTRAQ_GCP_REGION");
const instance = requiredEnv("ERRTRAQ_GCP_SQL_INSTANCE");
const operator = requiredEnv("ERRTRAQ_GCP_OPERATOR_MEMBER");
const SQL_ADMIN_VARIABLE = "SQL_ADMIN_SECRET";

/**
 * Cloud Run with an existing Cloud SQL for PostgreSQL instance (IAM database authentication over
 * the built-in unix socket), Pub/Sub push, GCS, and Firestore for the KV (rate counters).
 * SQL_ADMIN_SECRET names the existing Secret Manager secret holding administrator credentials;
 * only the private bootstrap service receives it, and only the configured operator can invoke it.
 */
export default defineStack({
  name: "gcp-cloudsql",
  providers: {
    google: {
      source: "hashicorp/google",
      version: "~> 8.0",
      project: projectId,
      region,
      tags: { app: "errtraq" },
    },
  },
  variables: {
    [IMAGE_VARIABLE]: { type: "string", sensitive: false },
    [SQL_ADMIN_VARIABLE]: { type: "string", sensitive: false },
  },
  platform: cloudRun({
    projectId,
    region,
    image: variable(IMAGE_VARIABLE),
    roles: ["ingest", "api", "consumer", "record", "cron", "bootstrap"],
    bootstrapSecretName: "errtraq-bootstrap-gcp-cloudsql",
    operatorMembers: [operator],
  }),
  store: postgres({
    mode: "cloudsql-iam",
    instanceConnectionName: `${projectId}:${region}:${instance}`,
    region,
    database: "errtraq",
    adminSecret: variable(SQL_ADMIN_VARIABLE),
  }),
  queue: pubsubQueue({ projectId, region, mode: "shared" }),
  blob: gcsBlob({ location: region }),
  kv: firestoreKv({ projectId, location: region }),
  outputs: {
    ingest_url: output("platform", "ingest_url"),
    api_url: output("platform", "api_url"),
    bootstrap_url: output("platform", "bootstrap_url"),
  },
});
