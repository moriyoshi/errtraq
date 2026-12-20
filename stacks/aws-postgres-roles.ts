import { s3Blob } from "@moriyoshi/errtraq-blob-s3/stack";
import { defineStack, output, variable } from "@moriyoshi/errtraq-core";
import { dynamoKv } from "@moriyoshi/errtraq-kv-dynamodb/stack";
import { awsLambda } from "@moriyoshi/errtraq-platform-aws-lambda/stack";
import { sqsQueue } from "@moriyoshi/errtraq-queue-sqs/stack";
import { postgres } from "@moriyoshi/errtraq-store-sql/postgres/stack";

const secret = (name: string) => ({
  type: "string" as const,
  sensitive: false,
  default: `arn:aws:secretsmanager:us-east-1:123456789012:secret:${name}-AbCdEf`,
});

/**
 * Lambda with an existing PostgreSQL reached through Secrets Manager connection strings, one per
 * role (`.agents-docs/LTM/PER_ROLE_DB_USERS.md`). Every function holds, and may read, only its own
 * secret; the shared (schema owner) connection string reaches the bootstrap function alone, which
 * migrates and creates and grants the role users. The credentials live in Secrets Manager, never
 * in the function environment (only their ARNs do).
 */
export default defineStack({
  name: "aws-postgres-roles",
  providers: {
    aws: {
      source: "hashicorp/aws",
      version: ">= 6.32.1, < 7.0",
      region: "us-east-1",
      tags: { app: "errtraq" },
    },
  },
  variables: {
    POSTGRES_OWNER_SECRET_ARN: secret("postgres-owner"),
    POSTGRES_INGEST_SECRET_ARN: secret("postgres-ingest"),
    POSTGRES_API_SECRET_ARN: secret("postgres-api"),
    POSTGRES_CONSUMER_SECRET_ARN: secret("postgres-consumer"),
    POSTGRES_CRON_SECRET_ARN: secret("postgres-cron"),
  },
  recordMode: "direct",
  platform: awsLambda({
    roles: ["ingest", "api", "consumer", "cron", "bootstrap"],
    bootstrapSecretName: "errtraq/bootstrap/roles",
  }),
  store: postgres({
    mode: "secret",
    secret: variable("POSTGRES_OWNER_SECRET_ARN"),
    roleUsers: {
      ingest: variable("POSTGRES_INGEST_SECRET_ARN"),
      api: variable("POSTGRES_API_SECRET_ARN"),
      consumer: variable("POSTGRES_CONSUMER_SECRET_ARN"),
      cron: variable("POSTGRES_CRON_SECRET_ARN"),
    },
  }),
  queue: sqsQueue({ mode: "shared" }),
  blob: s3Blob(),
  kv: dynamoKv(),
  outputs: {
    ingest_url: output("platform", "ingest_url"),
    api_url: output("platform", "api_url"),
  },
});
