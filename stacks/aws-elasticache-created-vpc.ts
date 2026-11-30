import { s3Blob } from "@moriyoshi/errtraq-blob-s3/stack";
import { defineStack, output } from "@moriyoshi/errtraq-core";
import { elasticacheKv } from "@moriyoshi/errtraq-kv-redis/elasticache/stack";
import { awsLambda } from "@moriyoshi/errtraq-platform-aws-lambda/stack";
import { sqsQueue } from "@moriyoshi/errtraq-queue-sqs/stack";
import { dynamoStore } from "@moriyoshi/errtraq-store-dynamodb/stack";

/**
 * Lambda with the KV in an ElastiCache Serverless (Valkey) cache, in a VPC the stack creates
 * (`vpc: { created: {} }`; nothing of the operator's is needed). The cache module creates the
 * network (the `private-network` module: two private subnets, S3 and DynamoDB gateway endpoints,
 * SQS and Secrets Manager interface endpoints, a security group with no ingress) and the platform
 * takes the subnets and the security group from the cache module's outputs.
 *
 * Only the functions that hold the KV join the VPC. The `notifier` holds none, so it stays
 * outside, keeps its default internet egress and needs no NAT to call the alert channels.
 *
 * Warning: a function in the VPC has no internet egress, and this stack creates no NAT gateway
 * (`nat: true` adds one: about 33 USD a month plus 0.045 USD per GB, in one zone). The functions
 * reach AWS (SQS, S3, DynamoDB, Secrets Manager) through the endpoints, but the `api` role cannot
 * fetch an OIDC issuer's JWKS or call any other external host, and the `consumer` cannot call out.
 * Set `nat: true`, or keep those roles out of the picture, if you need that.
 */
export default defineStack({
  name: "aws-elasticache-created-vpc",
  providers: {
    aws: {
      source: "hashicorp/aws",
      version: ">= 6.32.1, < 7.0",
      region: "us-east-1",
      tags: { app: "errtraq" },
    },
  },
  platform: awsLambda({
    // Only the KV-holding functions join the VPC, so the notifier keeps internet egress. Safe here
    // because every other backend is an AWS API; keep the default `all` if a database is VPC-only.
    vpcAttach: "required",
    publicApiUrl: "https://errtraq.example.com",
    vpcSubnetIds: output("kv", "subnet_ids"),
    vpcSecurityGroupIds: output("kv", "client_security_group_ids"),
  }),
  store: dynamoStore(),
  queue: sqsQueue({ mode: "per-topic" }),
  blob: s3Blob(),
  kv: elasticacheKv({
    region: "us-east-1",
    vpc: { created: { nat: false } },
  }),
  alerts: {
    channels: {
      ops: {
        type: "slack",
        urlRef:
          "arn:aws:secretsmanager:us-east-1:123456789012:secret:errtraq/alerts-ops-AbCdEf",
      },
    },
  },
  outputs: {
    ingest_url: output("platform", "ingest_url"),
    api_url: output("platform", "api_url"),
  },
});
