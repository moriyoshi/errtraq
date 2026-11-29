import { s3Blob } from "@moriyoshi/errtraq-blob-s3/stack";
import { defineStack, output } from "@moriyoshi/errtraq-core";
import { dynamoKv } from "@moriyoshi/errtraq-kv-dynamodb/stack";
import { awsLambda } from "@moriyoshi/errtraq-platform-aws-lambda/stack";
import { sqsQueue } from "@moriyoshi/errtraq-queue-sqs/stack";
import { dynamoStore } from "@moriyoshi/errtraq-store-dynamodb/stack";

/**
 * The per-topic DynamoDB stack with alerts (M7d). The channel references are Secrets Manager
 * ARNs the operator creates (the URL of a webhook is a secret); only the `notifier` function is
 * granted to read them. The platform adds the `notifier` role, which is a function of its own
 * with a `notifications` queue trigger. The notifier calls out to the channel hosts, so a
 * function attached to a VPC (`vpcSubnetIds`) needs a NAT gateway for that egress.
 */
export default defineStack({
  name: "aws-dynamodb-alerts",
  providers: {
    aws: {
      source: "hashicorp/aws",
      version: ">= 6.32.1, < 7.0",
      region: "us-east-1",
      tags: { app: "errtraq" },
    },
  },
  // The public API origin also reaches the notifier, so alerts carry issue links.
  platform: awsLambda({ publicApiUrl: "https://errtraq.example.com" }),
  store: dynamoStore(),
  queue: sqsQueue({ mode: "per-topic" }),
  blob: s3Blob(),
  kv: dynamoKv(),
  alerts: {
    channels: {
      ops: {
        type: "slack",
        urlRef:
          "arn:aws:secretsmanager:us-east-1:123456789012:secret:errtraq/alerts-ops-AbCdEf",
      },
      hook: {
        type: "webhook",
        urlRef:
          "arn:aws:secretsmanager:us-east-1:123456789012:secret:errtraq/alerts-hook-AbCdEf",
        signingSecretRef:
          "arn:aws:secretsmanager:us-east-1:123456789012:secret:errtraq/alerts-hook-signing-AbCdEf",
      },
    },
  },
  outputs: {
    ingest_url: output("platform", "ingest_url"),
    api_url: output("platform", "api_url"),
  },
});
