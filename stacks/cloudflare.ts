import { r2Blob } from "@moriyoshi/errtraq-blob-r2-binding/stack";
import { defineStack, output, variable } from "@moriyoshi/errtraq-core";
import { d1Kv } from "@moriyoshi/errtraq-kv-d1/stack";
import { cloudflare } from "@moriyoshi/errtraq-platform-cloudflare/stack";
import { cloudflareQueue } from "@moriyoshi/errtraq-queue-cf/stack";
import { d1Store } from "@moriyoshi/errtraq-store-sql/d1/stack";

/** A placeholder account and zone; `errtraq validate` and the generated-root tests need no real ones. */
export const ACCOUNT_ID = "0123456789abcdef0123456789abcdef";
export const ZONE_ID = "fedcba9876543210fedcba9876543210";
export const exposure = {
  ingest: { hostname: "ingest.example.com", zoneId: ZONE_ID },
  api: { hostname: "api.example.com", zoneId: ZONE_ID },
};

/**
 * Cloudflare Workers, D1 (store and KV in two databases), Queues push delivery and R2 through
 * bindings. No archive tier (see `cloudflare-archive.ts` for the native archive of M6k5) and direct recording
 * only: Queues give no ordering.
 */
export default defineStack({
  name: "cloudflare",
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
  outputs: {
    ingest_url: output("platform", "ingest_url"),
    api_url: output("platform", "api_url"),
    script_names: output("platform", "script_names"),
    secret_names: output("platform", "secret_names"),
  },
});
