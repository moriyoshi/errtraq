import { s3Blob } from "@moriyoshi/errtraq-blob-s3/stack";
import { defineStack, output, variable } from "@moriyoshi/errtraq-core";
import { elasticacheKv } from "@moriyoshi/errtraq-kv-redis/elasticache/stack";
import { awsLambda } from "@moriyoshi/errtraq-platform-aws-lambda/stack";
import { sqsQueue } from "@moriyoshi/errtraq-queue-sqs/stack";
import { dynamoStore } from "@moriyoshi/errtraq-store-dynamodb/stack";

/**
 * Lambda with the KV in an ElastiCache Serverless (Valkey) cache that the stack creates in the
 * operator's VPC, authenticated by IAM (no password). The platform and the cache take the same
 * VPC through stack variables, as the Postgres IAM stacks do.
 *
 * Only the functions that hold the KV join the VPC (the others keep their internet egress). Warning:
 * a function in the VPC loses internet egress, and errtraq creates no NAT gateway here (a NAT
 * gateway costs money by the hour). Without a NAT gateway or VPC endpoints those functions cannot
 * reach SQS, S3, DynamoDB or Secrets Manager, and the api role cannot fetch an OIDC issuer's JWKS.
 * Give the subnets a route (a NAT gateway, or gateway endpoints for S3 and DynamoDB and interface
 * endpoints for SQS and Secrets Manager), or use `stacks/aws-elasticache-created-vpc.ts`, which
 * creates the network with the endpoints.
 */
export default defineStack({
  name: "aws-elasticache",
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
  outputs: {
    ingest_url: output("platform", "ingest_url"),
    api_url: output("platform", "api_url"),
  },
});
