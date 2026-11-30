import { s3Blob } from "@moriyoshi/errtraq-blob-s3/stack";
import { defineStack, output, variable } from "@moriyoshi/errtraq-core";
import { natsKv } from "@moriyoshi/errtraq-kv-nats/stack";
import { awsLambda } from "@moriyoshi/errtraq-platform-aws-lambda/stack";
import { sqsQueue } from "@moriyoshi/errtraq-queue-sqs/stack";
import { dynamoStore } from "@moriyoshi/errtraq-store-dynamodb/stack";

/**
 * Lambda with the KV in an operator-hosted NATS JetStream server (2.11 or later). There is no
 * managed NATS on AWS: `reachableFromFunctions` is the operator's declaration that the functions
 * can reach it (a server in the functions' VPC, or a public one such as a hosted NATS service),
 * and errtraq creates no network for it. The URL is a stack variable, and the credential a Secrets
 * Manager secret identifier.
 */
export default defineStack({
  name: "aws-nats-kv",
  providers: {
    aws: {
      source: "hashicorp/aws",
      version: ">= 6.32.1, < 7.0",
      region: "us-east-1",
      tags: { app: "errtraq" },
    },
  },
  variables: {
    nats_url: {
      type: "string",
      sensitive: false,
      default: "tls://nats.internal.example:4222",
    },
    nats_credentials: {
      type: "string",
      sensitive: false,
      default:
        "arn:aws:secretsmanager:us-east-1:123456789012:secret:errtraq-nats-AbCdEf",
    },
  },
  platform: awsLambda(),
  store: dynamoStore(),
  queue: sqsQueue({ mode: "shared" }),
  blob: s3Blob(),
  kv: natsKv({
    servers: [variable("nats_url")],
    auth: "token",
    secret: variable("nats_credentials"),
    reachableFromFunctions: true,
  }),
  outputs: {
    ingest_url: output("platform", "ingest_url"),
    api_url: output("platform", "api_url"),
  },
});
