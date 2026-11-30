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
 * Warning: functions attached to a VPC lose internet egress, and errtraq creates no NAT gateway
 * (a NAT gateway costs money by the hour). Without a NAT gateway or VPC endpoints the functions
 * cannot reach SQS, S3, DynamoDB or Secrets Manager, and the api role cannot fetch an OIDC
 * issuer's JWKS or send alert webhooks. Give the subnets a route (a NAT gateway, or gateway
 * endpoints for S3 and DynamoDB and interface endpoints for SQS and Secrets Manager).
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
