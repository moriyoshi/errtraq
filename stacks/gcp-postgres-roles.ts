import { gcsBlob } from "@moriyoshi/errtraq-blob-gcs/stack";
import { defineStack, output, variable } from "@moriyoshi/errtraq-core";
import { firestoreKv } from "@moriyoshi/errtraq-kv-firestore/stack";
import { cloudRun } from "@moriyoshi/errtraq-platform-cloud-run/stack";
import { pubsubQueue } from "@moriyoshi/errtraq-queue-pubsub/stack";
import { postgres } from "@moriyoshi/errtraq-store-sql/postgres/stack";
import { IMAGE_VARIABLE, requiredEnv } from "./gcp-env.ts";

const projectId = requiredEnv("ERRTRAQ_GCP_PROJECT");
const region = requiredEnv("ERRTRAQ_GCP_REGION");
const operator = requiredEnv("ERRTRAQ_GCP_OPERATOR_MEMBER");
const secret = (name: string) => ({
  type: "string" as const,
  sensitive: false,
  default: `projects/${projectId}/secrets/${name}`,
});

/**
 * Cloud Run with an existing PostgreSQL reached through Secret Manager connection strings, one per
 * role (`.agents-docs/LTM/PER_ROLE_DB_USERS.md`). Every service holds, and may access, only its own
 * secret; the shared (schema owner) connection string reaches the private bootstrap service alone,
 * which migrates and creates and grants the role users.
 */
export default defineStack({
  name: "gcp-postgres-roles",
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
    POSTGRES_OWNER_SECRET: secret("errtraq-postgres-owner"),
    POSTGRES_INGEST_SECRET: secret("errtraq-postgres-ingest"),
    POSTGRES_API_SECRET: secret("errtraq-postgres-api"),
    POSTGRES_CONSUMER_SECRET: secret("errtraq-postgres-consumer"),
    POSTGRES_CRON_SECRET: secret("errtraq-postgres-cron"),
  },
  recordMode: "direct",
  platform: cloudRun({
    projectId,
    region,
    image: variable(IMAGE_VARIABLE),
    roles: ["ingest", "api", "consumer", "cron", "bootstrap"],
    bootstrapSecretName: "errtraq-bootstrap-gcp-roles",
    operatorMembers: [operator],
  }),
  store: postgres({
    mode: "secret",
    secret: variable("POSTGRES_OWNER_SECRET"),
    roleUsers: {
      ingest: variable("POSTGRES_INGEST_SECRET"),
      api: variable("POSTGRES_API_SECRET"),
      consumer: variable("POSTGRES_CONSUMER_SECRET"),
      cron: variable("POSTGRES_CRON_SECRET"),
    },
  }),
  queue: pubsubQueue({ projectId, region, mode: "shared" }),
  blob: gcsBlob({ location: region }),
  kv: firestoreKv({ projectId, location: region }),
  outputs: {
    ingest_url: output("platform", "ingest_url"),
    api_url: output("platform", "api_url"),
  },
});
