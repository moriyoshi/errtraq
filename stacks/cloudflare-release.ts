import { r2Blob } from "@moriyoshi/errtraq-blob-r2-binding/stack";
import { defineStack, output, variable } from "@moriyoshi/errtraq-core";
import { d1Kv } from "@moriyoshi/errtraq-kv-d1/stack";
import { cloudflare } from "@moriyoshi/errtraq-platform-cloudflare/stack";
import { cloudflareQueue } from "@moriyoshi/errtraq-queue-cf/stack";
import { d1Store } from "@moriyoshi/errtraq-store-sql/d1/stack";
import { ACCOUNT_ID, exposure, ZONE_ID } from "./cloudflare.ts";

/**
 * The base Cloudflare stack plus the `release` role (RELEASE_UPLOAD_PLAN.md, step 2): a Worker of
 * its own on its own hostname, outside any Cloudflare Access application (CI cannot pass Access;
 * sentry-cli sends a Bearer token). sentry-cli's `SENTRY_URL` is that origin (the `release_url`
 * output). The API Worker learns the origin from the module, derived from the same hostname, so
 * there is nothing to configure. A Worker's R2 binding is whole-resource: the API Worker keeps the
 * binding, so the split is about the host (and the store grants), not the R2 grant.
 */
export default defineStack({
  name: "cloudflare-release",
  providers: {
    cloudflare: {
      source: "cloudflare/cloudflare",
      version: "~> 5.29",
    },
  },
  platform: cloudflare({
    accountId: ACCOUNT_ID,
    roles: ["ingest", "api", "consumer", "cron", "release"],
    exposure: {
      ...exposure,
      release: { hostname: "release.example.com", zoneId: ZONE_ID },
    },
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
    release_url: output("platform", "release_url"),
  },
});
