import { fsBlob } from "@moriyoshi/errtraq-blob-fs/stack";
import { defineStack, env } from "@moriyoshi/errtraq-core";
import { memoryKv } from "@moriyoshi/errtraq-kv-memory/stack";
import { standalone } from "@moriyoshi/errtraq-platform-standalone/stack";
import { memoryQueue } from "@moriyoshi/errtraq-queue-memory/stack";
import { sqlite } from "@moriyoshi/errtraq-store-sql/stack";

/**
 * `stacks/local.ts` plus alert channels, OIDC Bearer sign-in and a signed proxy assertion, for the UI end-to-end test: its fake identity
 * provider is at `ERRTRAQ_OIDC_ISSUER`. `errtraq dev` adds its own development issuer and errtraq-signed JWT beside it.
 *
 * With `ERRTRAQ_E2E_GITHUB_URL` set (a fake GitHub), the token issuer also runs, with the GitHub sign-in for the UI
 * served from `ERRTRAQ_E2E_GITHUB_UI_ORIGIN`; the e2e setup writes the signer key and passes its public JWKS.
 */
const github = process.env.ERRTRAQ_E2E_GITHUB_URL;
const githubSignin = github
  ? {
      issuers: [
        {
          preset: "errtraq" as const,
          issuer: "errtraq:local-oidc",
          audience: "errtraq",
          jwks: JSON.parse(process.env.ERRTRAQ_E2E_ISSUER_JWKS ?? "{}"),
          algorithms: ["ES256" as const],
        },
      ],
      tokenIssuer: {
        publicUrl: process.env.ERRTRAQ_E2E_ISSUER_URL ?? "",
        port: Number(process.env.ERRTRAQ_E2E_ISSUER_PORT),
        signer: { keyFile: process.env.ERRTRAQ_E2E_ISSUER_KEY_FILE ?? "" },
        signin: {
          clientId: "errtraq-ui",
          uiOrigins: [process.env.ERRTRAQ_E2E_GITHUB_UI_ORIGIN ?? ""],
          github: {
            clientId: "Iv1.e2e",
            clientSecret: env("ERRTRAQ_E2E_GITHUB_SECRET"),
            baseUrl: github,
            apiUrl: github,
          },
          sealingKey: env("ERRTRAQ_E2E_SEALING_KEY"),
          rules: [
            {
              githubOrg: "acme",
              org: "default",
              scopes: ["event:read", "event:write"],
            },
          ],
        },
      },
    }
  : undefined;
export default defineStack({
  name: "local-oidc",
  providers: {},
  platform: standalone({
    host: env("ERRTRAQ_HOST", { defaultValue: "127.0.0.1" }),
    port: env("ERRTRAQ_PORT", { defaultValue: "8787", valueType: "number" }),
    tokenDirectory: env("ERRTRAQ_DATA_DIR", { defaultValue: ".errtraq" }),
    // The origin DSNs are built from (the API key list shows `dsn` only when this is set).
    publicUrl: env("ERRTRAQ_PUBLIC_URL", {
      defaultValue: "http://127.0.0.1:8787",
    }),
    // Register the independently allocated Vite development origin with the dev issuer.
    apiCorsOrigins: [
      process.env.ERRTRAQ_DEV_UI_ORIGIN ?? "http://127.0.0.1:5173",
    ],
    rateLimit: 10000,
    roles: ["ingest", "api", "consumer", "cron"],
    split: [],
    http: ["ingest", "api"],
    // A signing proxy in front of the server (the e2e test plays one): any header, the same keys.
    proxyAuth: {
      kind: "signed",
      preset: "generic",
      header: "x-e2e-assertion",
      issuer: env("ERRTRAQ_OIDC_ISSUER"),
      audience: "errtraq-proxy",
      jwksUri: env("ERRTRAQ_OIDC_ISSUER", { suffix: "/jwks" }),
      grants: [
        {
          claim: "groups",
          value: "errtraq-admins",
          org: "default",
          scopes: ["event:read", "event:write", "alerts:read", "alerts:write"],
        },
      ],
    },
    issuers: [
      {
        issuer: env("ERRTRAQ_OIDC_ISSUER"),
        audience: "errtraq",
        grants: [
          {
            claim: "groups",
            value: "errtraq-admins",
            org: "default",
            scopes: [
              "event:read",
              "event:write",
              "alerts:read",
              "alerts:write",
            ],
          },
        ],
      },
      ...(githubSignin?.issuers ?? []),
    ],
    ...(githubSignin ? { tokenIssuer: githubSignin.tokenIssuer } : {}),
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
  // The UI end-to-end test edits alert rules. Nothing fires an alert, so the destination is
  // never read: the reference needs no value.
  alerts: {
    channels: {
      ops: { type: "slack", urlRef: "ERRTRAQ_E2E_ALERT_URL" },
      hook: {
        type: "webhook",
        urlRef: "ERRTRAQ_E2E_ALERT_URL",
        signingSecretRef: "ERRTRAQ_E2E_ALERT_SECRET",
      },
    },
  },
});
