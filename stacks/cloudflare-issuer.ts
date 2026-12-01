import { r2Blob } from "@moriyoshi/errtraq-blob-r2-binding/stack";
import { defineStack, env, output, variable } from "@moriyoshi/errtraq-core";
import { d1Kv } from "@moriyoshi/errtraq-kv-d1/stack";
import { cloudflare } from "@moriyoshi/errtraq-platform-cloudflare/stack";
import { cloudflareQueue } from "@moriyoshi/errtraq-queue-cf/stack";
import { secretSigner } from "@moriyoshi/errtraq-signer-secret/stack";
import { d1Store } from "@moriyoshi/errtraq-store-sql/d1/stack";
import { ACCOUNT_ID, exposure, ZONE_ID } from "./cloudflare.ts";

/**
 * The base Cloudflare stack plus the token issuer (TOKEN_ISSUER_DESIGN.md): the `issuer` role is a
 * Worker of its own on its own hostname, with no D1, R2 or queue binding. Workers have no KMS, so
 * the signer is `signer-secret`: the ES256 private JWK is a Worker secret the operator sets on the
 * issuer script outside Terraform (never a variable of the API Worker). The API trusts the key
 * through the `errtraq` issuer entry, whose `jwks` is the public set (`errtraq keys public --key`)
 * held in the `ISSUER_JWKS` stack variable.
 */
export default defineStack({
  name: "cloudflare-issuer",
  providers: {
    cloudflare: {
      source: "cloudflare/cloudflare",
      version: "~> 5.29",
    },
  },
  platform: cloudflare({
    accountId: ACCOUNT_ID,
    roles: ["ingest", "api", "consumer", "cron", "issuer"],
    exposure: {
      ...exposure,
      issuer: { hostname: "tokens.example.com", zoneId: ZONE_ID },
    },
    publicIngestUrl: variable("public_ingest_url"),
    issuers: [
      {
        preset: "errtraq",
        issuer: "errtraq:cloudflare-issuer",
        audience: "errtraq",
        jwks: variable("ISSUER_JWKS"),
      },
    ],
    tokenIssuer: {
      publicUrl: "https://tokens.example.com",
      clients: [
        {
          id: "ci-uploader",
          org: "default",
          scopes: ["event:write"],
          auth: {
            method: "private_key_jwt",
            jwks: {
              keys: [
                {
                  kty: "EC",
                  crv: "P-256",
                  alg: "ES256",
                  use: "sig",
                  kid: "ci-uploader-1",
                  x: "BWHAv8dpQdINQqJD2e1hbvAoc_MemMWuXvNfrUzan5w",
                  y: "HxfpbYFofMf9J5hKC5WCIynqHw7CkbQTBSvWyJ3eyf8",
                },
              ],
            },
          },
        },
      ],
    },
  }),
  signer: secretSigner({ secret: env("ERRTRAQ_SIGNER_JWK") }),
  variables: {
    public_ingest_url: { type: "string", sensitive: false },
    ISSUER_JWKS: { type: "json", sensitive: false },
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
    issuer_url: output("platform", "issuer_url"),
  },
});
