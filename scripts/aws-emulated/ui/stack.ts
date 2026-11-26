import { s3Blob } from "@moriyoshi/errtraq-blob-s3/stack";
import { defineStack } from "@moriyoshi/errtraq-core";
import { dynamoKv } from "@moriyoshi/errtraq-kv-dynamodb/stack";
import { awsLambda } from "@moriyoshi/errtraq-platform-aws-lambda/stack";
import { sqsQueue } from "@moriyoshi/errtraq-queue-sqs/stack";
import { dynamoStore } from "@moriyoshi/errtraq-store-dynamodb/stack";

const raw = process.env.ERRTRAQ_UI_EMULATOR_JWKS;
if (!raw) throw new Error("UI emulator JWKS is missing");
export default defineStack({
  name: "ui-emulated",
  providers: {
    aws: {
      source: "hashicorp/aws",
      version: ">= 6.73.0, < 7.0",
      region: "us-east-1",
    },
  },
  recordMode: "direct",
  platform: awsLambda({
    ui: {
      directory: "../../../packages/ui/dist",
      cdn: process.env.ERRTRAQ_UI_EMULATOR_CDN === "1",
    },
    issuers: [
      {
        preset: "errtraq",
        issuer: "errtraq:ui-emulated",
        jwks: JSON.parse(raw),
      },
    ],
    publicIngestUrl: process.env.ERRTRAQ_UI_EMULATOR_INGEST_URL,
    ...(process.env.ERRTRAQ_UI_EMULATOR_API_URL
      ? { publicApiUrl: process.env.ERRTRAQ_UI_EMULATOR_API_URL }
      : {}),
    rateLimit: null,
  }),
  store: dynamoStore(),
  queue: sqsQueue({ mode: "shared" }),
  blob: s3Blob({ forcePathStyle: true }),
  kv: dynamoKv(),
});
