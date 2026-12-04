import { s3Blob } from "@moriyoshi/errtraq-blob-s3/stack";
import { defineStack, output, variable } from "@moriyoshi/errtraq-core";
import { dynamoKv } from "@moriyoshi/errtraq-kv-dynamodb/stack";
import { elasticacheKv } from "@moriyoshi/errtraq-kv-redis/elasticache/stack";
import { awsLambda } from "@moriyoshi/errtraq-platform-aws-lambda/stack";
import { sqsQueue } from "@moriyoshi/errtraq-queue-sqs/stack";
import { dynamoStore } from "@moriyoshi/errtraq-store-dynamodb/stack";

/**
 * An explicit `durableKv` (KV_MANAGED_PLAN section 16). `kv` (rate-limit windows, alert
 * throttles) is an ElastiCache Serverless cache that the stack creates in the operator's VPC; the
 * durable group (the erasure suppression list and drain markers, the project id counter) is a
 * separate DynamoDB KV table under `durableKv`. Without `durableKv` the group is served by the
 * active store (here the DynamoDB store, so the explicit table is optional);
 * this stack keeps it to show the override. Erasure by subject (`subjectIndex`) is on. The two backends are different
 * adapters here; two `kv-redis` selections (ElastiCache plus MemoryDB) also work, the stack
 * delivers the `durableKv` bindings under `ERRTRAQ_DURABLE_KV_REDIS_*`.
 *
 * Only the functions that hold the cache join the VPC; a role with only durable rows (the cron
 * role hosting the erasure worker) keeps its internet egress. Warning: a function in the VPC loses
 * internet egress, and errtraq creates no NAT gateway here. See `stacks/aws-elasticache.ts`.
 */
export default defineStack({
  name: "aws-elasticache-durable",
  providers: {
    aws: {
      source: "hashicorp/aws",
      version: ">= 6.32.1, < 7.0",
      region: "us-east-1",
      tags: { app: "errtraq" },
    },
  },
  variables: {
    VPC_ID: {
      type: "string",
      sensitive: false,
      default: "vpc-12345678",
    },
    SUBNETS: {
      type: "string[]",
      sensitive: false,
      default: ["subnet-12345678", "subnet-87654321"],
    },
    SECURITY_GROUPS: {
      type: "string[]",
      sensitive: false,
      default: ["sg-12345678"],
    },
  },
  platform: awsLambda({
    // Only the KV-holding functions join the VPC, so the notifier keeps internet egress. Safe here
    // because every other backend is an AWS API; keep the default `all` if a database is VPC-only.
    vpcAttach: "required",
    vpcSubnetIds: variable("SUBNETS"),
    vpcSecurityGroupIds: variable("SECURITY_GROUPS"),
  }),
  store: dynamoStore(),
  queue: sqsQueue({ mode: "shared" }),
  blob: s3Blob(),
  kv: elasticacheKv({
    region: "us-east-1",
    vpc: {
      vpcId: variable("VPC_ID"),
      subnetIds: variable("SUBNETS"),
      securityGroupIds: variable("SECURITY_GROUPS"),
    },
  }),
  // Rate rejection windows live in `kv` (volatile), so the consumer holds both selections.
  rateRejection: { issueRateLimit: { events: 100, windowSec: 60 } },
  // The durable group: its own DynamoDB table, persistent, so no warning.
  durableKv: dynamoKv(),
  subjectIndex: {
    suppressionSecretId:
      "arn:aws:secretsmanager:us-east-1:123456789012:secret:errtraq/erasure-AbCdEf",
    peppers: [
      {
        id: "p1",
        secretId:
          "arn:aws:secretsmanager:us-east-1:123456789012:secret:errtraq/pepper-1-AbCdEf",
      },
    ],
    writePepper: "p1",
  },
  outputs: {
    ingest_url: output("platform", "ingest_url"),
    api_url: output("platform", "api_url"),
  },
});
