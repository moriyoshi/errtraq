import { s3Blob } from "@moriyoshi/errtraq-blob-s3/stack";
import { defineStack, output, variable } from "@moriyoshi/errtraq-core";
import { dynamoKv } from "@moriyoshi/errtraq-kv-dynamodb/stack";
import { awsLambda } from "@moriyoshi/errtraq-platform-aws-lambda/stack";
import { sqsQueue } from "@moriyoshi/errtraq-queue-sqs/stack";
import { dynamoStore } from "@moriyoshi/errtraq-store-dynamodb/stack";

/**
 * The DynamoDB stack trusting an errtraq key for machines (`sentry-cli`, CI, scripts): they call the
 * API with a JWT from `errtraq token mint`, signed with the private key whose public set is the
 * `ISSUER_JWKS` variable (`errtraq keys public --key <private key file>`). The key set reaches the
 * functions through the auth config, so rotating it is a variable change and an apply.
 */
export default defineStack({
  name: "aws-dynamodb-jwt",
  providers: {
    aws: {
      source: "hashicorp/aws",
      version: ">= 6.32.1, < 7.0",
      region: "us-east-1",
      tags: { app: "errtraq" },
    },
  },
  platform: awsLambda({
    issuers: [
      {
        preset: "errtraq",
        issuer: "errtraq:aws-dynamodb-jwt",
        audience: "errtraq",
        jwks: variable("ISSUER_JWKS"),
      },
    ],
  }),
  store: dynamoStore(),
  queue: sqsQueue({ mode: "shared" }),
  blob: s3Blob(),
  kv: dynamoKv(),
  variables: {
    // The public key set of the errtraq issuer.
    ISSUER_JWKS: { type: "json", sensitive: false },
  },
  outputs: {
    ingest_url: output("platform", "ingest_url"),
    api_url: output("platform", "api_url"),
  },
});
