import { r2Blob } from "@moriyoshi/errtraq-blob-r2-binding/stack";
import { defineStack, output, variable } from "@moriyoshi/errtraq-core";
import { d1Kv } from "@moriyoshi/errtraq-kv-d1/stack";
import { cloudflare } from "@moriyoshi/errtraq-platform-cloudflare/stack";
import { cloudflareQueue } from "@moriyoshi/errtraq-queue-cf/stack";
import { d1Store } from "@moriyoshi/errtraq-store-sql/d1/stack";

import { ACCOUNT_ID, exposure, ZONE_ID } from "./cloudflare.ts";

/**
 * The web UI as Workers static assets of the API Worker (M6h), behind a Cloudflare Access
 * application the operator creates for the API hostname: Access signs `Cf-Access-Jwt-Assertion`,
 * and the Worker verifies it against the team's keys and the application audience. `errtraq build`
 * copies the installed @moriyoshi/errtraq-ui next to the bundles (in this repository, `pnpm
 * --filter @moriyoshi/errtraq-ui build` first), Terraform uploads exactly those files and renders
 * the shell in proxy mode. Without Access, drop `proxyAuth` and sign in with `issuers`.
 */
export default defineStack({
  name: "cloudflare-ui",
  providers: {
    cloudflare: {
      source: "cloudflare/cloudflare",
      version: "~> 5.29",
    },
  },
  platform: cloudflare({
    accountId: ACCOUNT_ID,
    exposure: {
      ingest: exposure.ingest,
      api: { hostname: "errtraq.example.com", zoneId: ZONE_ID },
    },
    // The installed @moriyoshi/errtraq-ui; errtraq build copies it, and Terraform uploads it and
    // renders its shell from the stack.
    ui: {},
    publicIngestUrl: variable("public_ingest_url"),
    publicApiUrl: variable("public_api_url"),
    apiCorsOrigins: ["https://ui.example.com"],
    proxyAuth: {
      kind: "signed",
      preset: "cloudflare-access",
      team: variable("access_team"),
      audience: variable("access_audience"),
      grants: [
        {
          claim: "email",
          value: "operator@example.com",
          org: "errtraq",
          scopes: ["event:read", "event:write"],
        },
      ],
    },
  }),
  variables: {
    public_ingest_url: { type: "string", sensitive: false },
    public_api_url: {
      type: "string",
      sensitive: false,
      default: "https://errtraq.example.com",
    },
    // The Zero Trust team name (<team>.cloudflareaccess.com) and the Access application's AUD tag.
    access_team: { type: "string", sensitive: false, default: "example" },
    access_audience: {
      type: "string",
      sensitive: false,
      default:
        "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
    },
  },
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
