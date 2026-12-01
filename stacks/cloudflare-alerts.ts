import { r2Blob } from "@moriyoshi/errtraq-blob-r2-binding/stack";
import { defineStack, output, variable } from "@moriyoshi/errtraq-core";
import { d1Kv } from "@moriyoshi/errtraq-kv-d1/stack";
import { cloudflare } from "@moriyoshi/errtraq-platform-cloudflare/stack";
import { cloudflareQueue } from "@moriyoshi/errtraq-queue-cf/stack";
import { d1Store } from "@moriyoshi/errtraq-store-sql/d1/stack";

import { ACCOUNT_ID, exposure } from "./cloudflare.ts";

/**
 * The per-topic Cloudflare stack with alerts (M7d). The channel references are Worker secret
 * names (secret_text bindings the operator sets outside Terraform, on the `notifier` Worker
 * only); a `notifications` queue has the notifier Worker as its consumer.
 */
export default defineStack({
  name: "cloudflare-alerts",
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
    // Delivered to the notifier too, so alerts carry issue links.
    publicApiUrl: "https://errtraq.example.com",
  }),
  variables: { public_ingest_url: { type: "string", sensitive: false } },
  store: d1Store({ accountId: ACCOUNT_ID }),
  queue: cloudflareQueue({ accountId: ACCOUNT_ID, mode: "per-topic" }),
  blob: r2Blob({ accountId: ACCOUNT_ID }),
  kv: d1Kv({ accountId: ACCOUNT_ID }),
  alerts: {
    channels: {
      ops: { type: "slack", urlRef: "ERRTRAQ_SECRET_ALERTS_OPS" },
      hook: {
        type: "webhook",
        urlRef: "ERRTRAQ_SECRET_ALERTS_HOOK",
        signingSecretRef: "ERRTRAQ_SECRET_ALERTS_HOOK_SIGNING",
      },
    },
  },
  outputs: {
    ingest_url: output("platform", "ingest_url"),
    api_url: output("platform", "api_url"),
    script_names: output("platform", "script_names"),
    secret_names: output("platform", "secret_names"),
  },
});
