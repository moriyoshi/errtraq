import { s3Blob } from "@moriyoshi/errtraq-blob-s3/stack";
import { defineStack, output, variable } from "@moriyoshi/errtraq-core";
import { dynamoKv } from "@moriyoshi/errtraq-kv-dynamodb/stack";
import { awsLambda } from "@moriyoshi/errtraq-platform-aws-lambda/stack";
import { sqsQueue } from "@moriyoshi/errtraq-queue-sqs/stack";
import { mysql } from "@moriyoshi/errtraq-store-sql/mysql/stack";

const secret = (name: string) => ({
  type: "string" as const,
  sensitive: false,
  default: `arn:aws:secretsmanager:us-east-1:123456789012:secret:${name}-AbCdEf`,
});

/**
 * Lambda with an existing MySQL reached through Secrets Manager connection URIs
 * (`mysql://user:password@host/db`), one per role (`.agents-docs/LTM/PER_ROLE_DB_USERS.md`). Every
 * function holds, and may read, only its own secret; the shared (schema owner) URI reaches the
 * bootstrap function alone, which migrates and creates and grants the role users. The credentials
 * live in Secrets Manager, never in the function environment (only their ARNs do).
 */
export default defineStack({
  name: "aws-mysql-roles",
  providers: {
    aws: {
      source: "hashicorp/aws",
      version: ">= 6.32.1, < 7.0",
      region: "us-east-1",
      tags: { app: "errtraq" },
    },
  },
  variables: {
    MYSQL_OWNER_SECRET_ARN: secret("mysql-owner"),
    MYSQL_INGEST_SECRET_ARN: secret("mysql-ingest"),
    MYSQL_API_SECRET_ARN: secret("mysql-api"),
    MYSQL_CONSUMER_SECRET_ARN: secret("mysql-consumer"),
    MYSQL_CRON_SECRET_ARN: secret("mysql-cron"),
    SUBNETS: {
      type: "string[]",
      sensitive: false,
      default: ["subnet-12345678"],
    },
    SECURITY_GROUPS: {
      type: "string[]",
      sensitive: false,
      default: ["sg-12345678"],
    },
  },
  recordMode: "direct",
  platform: awsLambda({
    roles: ["ingest", "api", "consumer", "cron", "bootstrap"],
    bootstrapSecretName: "errtraq/bootstrap/mysql-roles",
    vpcSubnetIds: variable("SUBNETS"),
    vpcSecurityGroupIds: variable("SECURITY_GROUPS"),
  }),
  store: mysql({
    mode: "secret",
    secret: variable("MYSQL_OWNER_SECRET_ARN"),
    roleUsers: {
      ingest: variable("MYSQL_INGEST_SECRET_ARN"),
      api: variable("MYSQL_API_SECRET_ARN"),
      consumer: variable("MYSQL_CONSUMER_SECRET_ARN"),
      cron: variable("MYSQL_CRON_SECRET_ARN"),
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
