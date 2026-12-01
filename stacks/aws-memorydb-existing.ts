import { s3Blob } from "@moriyoshi/errtraq-blob-s3/stack";
import { defineStack, output, variable } from "@moriyoshi/errtraq-core";
import { memorydbKv } from "@moriyoshi/errtraq-kv-redis/memorydb/stack";
import { awsLambda } from "@moriyoshi/errtraq-platform-aws-lambda/stack";
import { sqsQueue } from "@moriyoshi/errtraq-queue-sqs/stack";
import { dynamoStore } from "@moriyoshi/errtraq-store-dynamodb/stack";

/**
 * Lambda with the KV in a MemoryDB (Valkey) cluster the operator already runs. The
 * stack creates only the `memorydb:Connect` policy on that cluster and user. The cluster must
 * already have an IAM-authenticated user (its id equals its name) in the cluster's ACL whose
 * access string allows GET, SET, DEL, EVAL, INCRBY and PEXPIRE (see the AWS docs page).
 *
 * Only the functions that hold the KV join the VPC. Warning: those lose internet egress, and errtraq
 * creates no NAT gateway (a NAT gateway costs money by the hour). Give the subnets a NAT gateway or VPC endpoints for the
 * AWS services the functions call, and keep the cluster reachable from the functions' security
 * groups on port 6379.
 */
export default defineStack({
  name: "aws-memorydb-existing",
  providers: {
    aws: {
      source: "hashicorp/aws",
      version: ">= 6.32.1, < 7.0",
      region: "us-east-1",
      tags: { app: "errtraq" },
    },
  },
  variables: {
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
  kv: memorydbKv({
    existing: {
      host: "clustercfg.kv.abc123.memorydb.us-east-1.amazonaws.com",
      clusterName: "kv",
      user: "errtraq",
      region: "us-east-1",
    },
  }),
  outputs: {
    ingest_url: output("platform", "ingest_url"),
    api_url: output("platform", "api_url"),
  },
});
