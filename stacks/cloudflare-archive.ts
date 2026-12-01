import { r2CatalogArchive } from "@moriyoshi/errtraq-archive-iceberg/stack";
import { r2Blob } from "@moriyoshi/errtraq-blob-r2-binding/stack";
import { defineStack, output, variable } from "@moriyoshi/errtraq-core";
import { d1Kv } from "@moriyoshi/errtraq-kv-d1/stack";
import { cloudflare } from "@moriyoshi/errtraq-platform-cloudflare/stack";
import { cloudflareQueue } from "@moriyoshi/errtraq-queue-cf/stack";
import { d1Store } from "@moriyoshi/errtraq-store-sql/d1/stack";

import { ACCOUNT_ID, exposure } from "./cloudflare.ts";

/**
 * The Cloudflare stack with the native archive (M6k5): the `archive` Worker (added by validation)
 * consumes `archive.project` from its own queue, runs the planner and housekeeping on cron and
 * writes an Iceberg table into an R2 bucket with an R2 Data Catalog on it; the `api` Worker reads
 * it for federated queries. After the first apply the operator sets the `ERRTRAQ_ARCHIVE_CATALOG_TOKEN`
 * secret on the `archive` Worker (a token that can write the catalog) and on the `api` Worker (a
 * read-only one). Hot events older than a project's `retentionDays` move to the archive;
 * `archiveRetentionDays` bounds their total life.
 */
export default defineStack({
  name: "cloudflare-archive",
  providers: {
    cloudflare: {
      source: "cloudflare/cloudflare",
      version: "~> 5.29",
    },
  },
  archiveRetentionDays: 730,
  platform: cloudflare({
    accountId: ACCOUNT_ID,
    exposure,
    publicIngestUrl: variable("public_ingest_url"),
  }),
  variables: { public_ingest_url: { type: "string", sensitive: false } },
  store: d1Store({ accountId: ACCOUNT_ID }),
  // archive.project needs its own queue: a physical queue has one consumer, and it is the archive Worker.
  queue: cloudflareQueue({ accountId: ACCOUNT_ID, mode: "per-topic" }),
  blob: r2Blob({ accountId: ACCOUNT_ID }),
  archive: r2CatalogArchive({ accountId: ACCOUNT_ID }),
  kv: d1Kv({ accountId: ACCOUNT_ID }),
  outputs: {
    ingest_url: output("platform", "ingest_url"),
    api_url: output("platform", "api_url"),
    script_names: output("platform", "script_names"),
    secret_names: output("platform", "secret_names"),
  },
});
