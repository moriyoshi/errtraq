import { r2Blob } from "@moriyoshi/errtraq-blob-r2-binding/stack";
import { defineStack, output, variable } from "@moriyoshi/errtraq-core";
import { d1Kv } from "@moriyoshi/errtraq-kv-d1/stack";
import { cloudflare } from "@moriyoshi/errtraq-platform-cloudflare/stack";
import { cloudflareQueue } from "@moriyoshi/errtraq-queue-cf/stack";
import { d1Store } from "@moriyoshi/errtraq-store-sql/d1/stack";

import { ACCOUNT_ID, exposure } from "./cloudflare.ts";

/**
 * The base Cloudflare stack with erasure by subject: the suppression secret and the peppers are
 * Worker secret names (secret_text bindings the operator sets), the erasure worker runs on the cron
 * Worker and the subject index lives in the R2 bucket.
 */
export default defineStack({
  name: "cloudflare-erasure",
  providers: {
    cloudflare: {
      source: "cloudflare/cloudflare",
      version: "~> 5.29",
    },
  },
  platform: cloudflare({
    accountId: ACCOUNT_ID,
    exposure,
    publicIngestUrl: variable("public_ingest_url"),
  }),
  variables: { public_ingest_url: { type: "string", sensitive: false } },
  store: d1Store({ accountId: ACCOUNT_ID }),
  queue: cloudflareQueue({ accountId: ACCOUNT_ID, mode: "shared" }),
  blob: r2Blob({ accountId: ACCOUNT_ID }),
  kv: d1Kv({ accountId: ACCOUNT_ID }),
  subjectIndex: {
    suppressionSecretId: "ERRTRAQ_SECRET_ERASURE",
    peppers: [{ id: "p1", secretId: "ERRTRAQ_SECRET_PEPPER_1" }],
    writePepper: "p1",
  },
  outputs: {
    ingest_url: output("platform", "ingest_url"),
    api_url: output("platform", "api_url"),
    script_names: output("platform", "script_names"),
    secret_names: output("platform", "secret_names"),
  },
});
