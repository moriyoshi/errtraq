import { s3Blob } from "@moriyoshi/errtraq-blob-s3/stack";
import { defineStack, output, variable } from "@moriyoshi/errtraq-core";
import { dynamoKv } from "@moriyoshi/errtraq-kv-dynamodb/stack";
import { awsLambda } from "@moriyoshi/errtraq-platform-aws-lambda/stack";
import { sqsQueue } from "@moriyoshi/errtraq-queue-sqs/stack";
import { mysql } from "@moriyoshi/errtraq-store-sql/mysql/stack";

/**
 * Lambda with an existing RDS or Aurora MySQL and IAM database authentication, one IAM database user
 * per role (`.agents-docs/LTM/PER_ROLE_DB_USERS.md`). Each function's policy allows `rds-db:connect`
 * for its own user alone; the bootstrap function connects as `app_owner` (which owns the schema),
 * reads the administrator secret, and creates and grants the role users (`AWSAuthenticationPlugin`).
 */
export default defineStack({
  name: "aws-mysql-iam-roles",
  providers: {
    aws: {
      source: "hashicorp/aws",
      version: ">= 6.32.1, < 7.0",
      region: "us-east-1",
      tags: { app: "errtraq" },
    },
  },
  variables: {
    ADMIN_SECRET_ARN: {
      type: "string",
      sensitive: false,
      default:
        "arn:aws:secretsmanager:us-east-1:123456789012:secret:rds!db-ABC123-XYZ789",
    },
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
    bootstrapSecretName: "errtraq/bootstrap/mysql-iam-roles",
    vpcSubnetIds: variable("SUBNETS"),
    vpcSecurityGroupIds: variable("SECURITY_GROUPS"),
  }),
  store: mysql({
    mode: "iam",
    host: "db.example.rds.amazonaws.com",
    database: "errtraq",
    user: "app_owner",
    region: "us-east-1",
    resourceId: "db-ABC123",
    adminSecret: variable("ADMIN_SECRET_ARN"),
    roleUsers: {
      ingest: "errtraq_ingest",
      api: "errtraq_api",
      consumer: "errtraq_consumer",
      cron: "errtraq_cron",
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
