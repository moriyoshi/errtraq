import { s3Blob } from "@moriyoshi/errtraq-blob-s3/stack";
import { defineStack, output, variable } from "@moriyoshi/errtraq-core";
import { elasticacheKv } from "@moriyoshi/errtraq-kv-redis/elasticache/stack";
import { awsLambda } from "@moriyoshi/errtraq-platform-aws-lambda/stack";
import { sqsQueue } from "@moriyoshi/errtraq-queue-sqs/stack";
import { dynamoStore } from "@moriyoshi/errtraq-store-dynamodb/stack";

/**
 * `stacks/aws-elasticache.ts` with one ElastiCache user per role (KV slice 6). `roleUsers` names
 * the capabilities each role holds on the cache, and the module creates an IAM user with an ACL
 * limited to the commands those capabilities need: `ingest` (rate-limit windows) reads and writes,
 * `consumer` (rate rejection, alert throttles) reads and writes, `api` reads the dropped counts and
 * nothing more. A function that hosts exactly one of those roles connects as its own user and its
 * policy names that user alone; the bootstrap function and any function that hosts several roles
 * keep the shared user. List what the role's code does: a missing command fails with NOPERM.
 *
 * The network is the one of `stacks/aws-elasticache.ts`; read its warning about internet egress.
 */
export default defineStack({
  name: "aws-elasticache-role-users",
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
    roles: ["ingest", "api", "consumer", "cron", "bootstrap"],
    bootstrapSecretName: "errtraq/bootstrap/elasticache-roles",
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
    roleUsers: {
      ingest: ["read", "write"],
      consumer: ["read", "write"],
      api: ["read"],
    },
  }),
  rateRejection: { issueRateLimit: { events: 100, windowSec: 60 } },
  outputs: {
    ingest_url: output("platform", "ingest_url"),
    api_url: output("platform", "api_url"),
  },
});
