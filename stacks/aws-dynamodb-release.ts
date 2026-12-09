import { defineStack, output, variable } from "@moriyoshi/errtraq-core";
import { awsLambda } from "@moriyoshi/errtraq-platform-aws-lambda/stack";
import base from "./aws-dynamodb.ts";

/**
 * The DynamoDB stack plus the `release` role (RELEASE_UPLOAD_PLAN.md, step 2): a function of its
 * own on its own function URL, the only one holding the bundle blob write grant. sentry-cli's
 * `SENTRY_URL` is that origin (the `release_url` output, or a custom domain in front of it).
 * `RELEASE_URL` is the origin the API names when it refuses a release-surface write: set it to the
 * custom domain, or to `release_url` after the first apply.
 */
export default defineStack({
  ...(Object.fromEntries(Object.entries(base)) as typeof base),
  name: "aws-dynamodb-release",
  recordMode: "direct",
  platform: awsLambda({
    roles: ["ingest", "api", "consumer", "cron", "release"],
    releaseUrl: variable("RELEASE_URL"),
  }),
  variables: {
    RELEASE_URL: {
      type: "string",
      sensitive: false,
      default: "https://release.example.test",
    },
  },
  outputs: {
    ingest_url: output("platform", "ingest_url"),
    api_url: output("platform", "api_url"),
    release_url: output("platform", "release_url"),
  },
});
