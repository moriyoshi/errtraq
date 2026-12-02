import { fsBlob } from "@moriyoshi/errtraq-blob-fs/stack";
import { defineStack, env } from "@moriyoshi/errtraq-core";
import { memoryKv } from "@moriyoshi/errtraq-kv-memory/stack";
import { standalone } from "@moriyoshi/errtraq-platform-standalone/stack";
import { memoryQueue } from "@moriyoshi/errtraq-queue-memory/stack";
import { sqlite } from "@moriyoshi/errtraq-store-sql/stack";

/**
 * `stacks/local.ts` plus one OIDC issuer for the Keycloak acceptance test (`pnpm e2e:keycloak`):
 * the realm `errtraq` of a Keycloak container at `ERRTRAQ_OIDC_ISSUER`. The `aud` claim carries
 * `errtraq` (Keycloak needs an audience mapper for that) and Keycloak's `groups` claim carries the
 * group names (the group-membership mapper with full paths off). `errtraq dev` adds its own
 * development issuer beside it.
 */
export default defineStack({
  name: "local-keycloak",
  providers: {},
  platform: standalone({
    host: env("ERRTRAQ_HOST", { defaultValue: "127.0.0.1" }),
    port: env("ERRTRAQ_PORT", { defaultValue: "8787", valueType: "number" }),
    tokenDirectory: env("ERRTRAQ_DATA_DIR", { defaultValue: ".errtraq" }),
    publicUrl: env("ERRTRAQ_PUBLIC_URL", {
      defaultValue: "http://127.0.0.1:8787",
    }),
    rateLimit: 10000,
    roles: ["ingest", "api", "consumer", "cron"],
    split: [],
    http: ["ingest", "api"],
    issuers: [
      {
        issuer: env("ERRTRAQ_OIDC_ISSUER"),
        audience: "errtraq",
        // Keeps expiry visible to the lane's expired-token case (the default tolerance is 60 s)
        // while leaving the other cases slack for clock drift between the Keycloak container
        // and the host (a VM's clock can lag after sleep). The case's wait uses the same 5 s.
        clockSkewSec: 5,
        grants: [
          {
            claim: "groups",
            value: "errtraq-admins",
            org: "default",
            scopes: ["event:read", "event:write"],
          },
        ],
      },
    ],
  }),
  store: sqlite({
    path: env("ERRTRAQ_DATA_DIR", {
      defaultValue: ".errtraq",
      suffix: "/events.sqlite",
    }),
  }),
  queue: memoryQueue(),
  blob: fsBlob({
    root: env("ERRTRAQ_DATA_DIR", {
      defaultValue: ".errtraq",
      suffix: "/blobs",
    }),
  }),
  kv: memoryKv(),
});
