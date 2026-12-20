import { gcsBlob } from "@moriyoshi/errtraq-blob-gcs/stack";
import { defineStack, output, variable } from "@moriyoshi/errtraq-core";
import { firestoreKv } from "@moriyoshi/errtraq-kv-firestore/stack";
import { cloudRun } from "@moriyoshi/errtraq-platform-cloud-run/stack";
import { pubsubQueue } from "@moriyoshi/errtraq-queue-pubsub/stack";
import { mysql } from "@moriyoshi/errtraq-store-sql/mysql/stack";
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
 * Cloud Run with an existing MySQL reached through Secret Manager connection URIs
 * (`mysql://user:password@host/db`), one per role (`.agents-docs/LTM/PER_ROLE_DB_USERS.md`). Every
 * service holds, and may access, only its own secret; the shared (schema owner) URI reaches the
 * private bootstrap service alone, which migrates and creates and grants the role users. The
 * instance must be reachable from Cloud Run (a public address, or Direct VPC egress set up outside
 * this stack).
 */
export default defineStack({
  name: "gcp-mysql-roles",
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
    MYSQL_OWNER_SECRET: secret("errtraq-mysql-owner"),
    MYSQL_INGEST_SECRET: secret("errtraq-mysql-ingest"),
    MYSQL_API_SECRET: secret("errtraq-mysql-api"),
    MYSQL_CONSUMER_SECRET: secret("errtraq-mysql-consumer"),
    MYSQL_CRON_SECRET: secret("errtraq-mysql-cron"),
  },
  recordMode: "direct",
  platform: cloudRun({
    projectId,
    region,
    image: variable(IMAGE_VARIABLE),
    roles: ["ingest", "api", "consumer", "cron", "bootstrap"],
    bootstrapSecretName: "errtraq-bootstrap-gcp-mysql-roles",
    operatorMembers: [operator],
  }),
  store: mysql({
    mode: "secret",
    secret: variable("MYSQL_OWNER_SECRET"),
    roleUsers: {
      ingest: variable("MYSQL_INGEST_SECRET"),
      api: variable("MYSQL_API_SECRET"),
      consumer: variable("MYSQL_CONSUMER_SECRET"),
      cron: variable("MYSQL_CRON_SECRET"),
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
