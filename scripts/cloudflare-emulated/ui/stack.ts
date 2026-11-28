import { r2Blob } from "@moriyoshi/errtraq-blob-r2-binding/stack";
import { defineStack } from "@moriyoshi/errtraq-core";
import { d1Kv } from "@moriyoshi/errtraq-kv-d1/stack";
import { cloudflare } from "@moriyoshi/errtraq-platform-cloudflare/stack";
import { cloudflareQueue } from "@moriyoshi/errtraq-queue-cf/stack";
import { d1Store } from "@moriyoshi/errtraq-store-sql/d1/stack";

// This stack exists only for local emulation (`pnpm emulate:cf-ui`); the runner supplies its inputs.
const { ERRTRAQ_UI_CF_JWKS: jwks, ERRTRAQ_UI_CF_DIRECTORY: directory } =
  process.env;
if (!jwks || !directory)
  throw new Error("Cloudflare UI emulator inputs are missing");
const access = process.env.ERRTRAQ_UI_CF_ACCESS === "1";
const accessJwks = process.env.ERRTRAQ_UI_CF_ACCESS_JWKS;
const accessAudience = process.env.ERRTRAQ_UI_CF_ACCESS_AUDIENCE;
if (access && (!accessJwks || !accessAudience))
  throw new Error("Access emulator inputs are missing");
const accountId = "0123456789abcdef0123456789abcdef";
const zoneId = "fedcba9876543210fedcba9876543210";
export default defineStack({
  name: "cf-ui-emulated",
  providers: {
    cloudflare: { source: "cloudflare/cloudflare", version: "~> 5.29" },
  },
  platform: cloudflare({
    accountId,
    roles: ["ingest", "api", "consumer", "cron", "bootstrap"],
    exposure: {
      ingest: { hostname: "ingest.example.test", zoneId },
      api: { hostname: "app.example.test", zoneId },
      bootstrap: { hostname: "bootstrap.example.test", zoneId },
    },
    ui: { directory },
    rateLimit: null,
    // No public URLs: the platform accepts HTTPS origins only, and the local ones are plain HTTP.
    issuers: [
      {
        preset: "errtraq",
        issuer: "errtraq:cf-ui-emulated",
        jwks: JSON.parse(jwks),
      },
    ],
    ...(access
      ? {
          // Inline keys are supported by the unchanged cloudflare-access preset.
          proxyAuth: {
            kind: "signed",
            preset: "cloudflare-access",
            team: "emulated",
            audience: accessAudience as string,
            jwks: JSON.parse(accessJwks as string),
            grants: [
              {
                claim: "email",
                value: "proxy@example.test",
                org: "default",
                scopes: ["event:read", "event:write"],
              },
            ],
          },
        }
      : {}),
  }),
  store: d1Store({ accountId }),
  queue: cloudflareQueue({ accountId, maxBatchWaitSec: 0 }),
  blob: r2Blob({ accountId }),
  kv: d1Kv({ accountId }),
});
