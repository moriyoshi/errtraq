import { r2Blob } from "@moriyoshi/errtraq-blob-r2-binding/stack";
import { defineStack, output, variable } from "@moriyoshi/errtraq-core";
import { d1Kv } from "@moriyoshi/errtraq-kv-d1/stack";
import { cloudflare } from "@moriyoshi/errtraq-platform-cloudflare/stack";
import { cloudflareQueue } from "@moriyoshi/errtraq-queue-cf/stack";
import { mysql } from "@moriyoshi/errtraq-store-sql/mysql/stack";
import { ACCOUNT_ID, exposure } from "./cloudflare.ts";

/**
 * Cloudflare Workers with an existing, publicly reachable MySQL through Hyperdrive (the pooler;
 * query caching is off), the KV rate counters in D1, Queues and R2. The origin password is a
 * sensitive Terraform variable; the schema is migrated over a direct connection (the Hyperdrive
 * page of the documentation), and the bootstrap Worker only checks it.
 */
export default defineStack({
  name: "cloudflare-hyperdrive",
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
  variables: {
    public_ingest_url: { type: "string", sensitive: false },
    mysql_password: { type: "string", sensitive: true },
  },
  store: mysql({
    mode: "hyperdrive",
    accountId: ACCOUNT_ID,
    origin: {
      host: "mysql.example.com",
      database: "errtraq",
      user: "errtraq",
      password: variable("mysql_password"),
    },
  }),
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
