import { fsBlob } from "@moriyoshi/errtraq-blob-fs/stack";
import { defineStack, env } from "@moriyoshi/errtraq-core";
import { memoryKv } from "@moriyoshi/errtraq-kv-memory/stack";
import { standalone } from "@moriyoshi/errtraq-platform-standalone/stack";
import { memoryQueue } from "@moriyoshi/errtraq-queue-memory/stack";
import { sqlite } from "@moriyoshi/errtraq-store-sql/stack";

/**
 * `stacks/local.ts` plus the token issuer with the GitHub sign-in, the Google sign-in or both, for
 * `pnpm dev:signin` (scripts/dev-signin): a developer opens the web UI in a browser and signs in
 * through a fake provider. Offline; never use it anywhere but a developer machine.
 *
 * `ERRTRAQ_DEV_SIGNIN_PROVIDER` is `github`, `google` or `both` (unset: no token issuer, the plain
 * local stack). The runner sets the rest: the fake provider's origin (`..._FAKE_URL`, or
 * `..._GITHUB_URL` and `..._GOOGLE_URL` for both), the token issuer's address, signer key file and
 * public JWKS, and the origin of the UI dev server.
 */
const provider = process.env.ERRTRAQ_DEV_SIGNIN_PROVIDER || undefined;
if (
  provider !== undefined &&
  provider !== "github" &&
  provider !== "google" &&
  provider !== "both"
)
  throw new Error("ERRTRAQ_DEV_SIGNIN_PROVIDER must be github, google or both");
const withGitHub = provider === "github" || provider === "both";
const withGoogle = provider === "google" || provider === "both";
const fake = process.env.ERRTRAQ_DEV_SIGNIN_FAKE_URL ?? "";
const githubUrl = process.env.ERRTRAQ_DEV_SIGNIN_GITHUB_URL ?? fake;
const googleUrl = process.env.ERRTRAQ_DEV_SIGNIN_GOOGLE_URL ?? fake;
const uiOrigin =
  process.env.ERRTRAQ_DEV_SIGNIN_UI_ORIGIN ?? "http://127.0.0.1:5173";
// The dev server answers on both loopback spellings, and a browser treats them as different
// origins: register both, or a UI opened at localhost cannot reach the issuer (CORS) or come back.
const uiOrigins = [
  ...new Set([
    uiOrigin,
    uiOrigin.replace("//127.0.0.1:", "//localhost:"),
    uiOrigin.replace("//localhost:", "//127.0.0.1:"),
  ]),
];
const scopes = ["event:read", "event:write"] as const;

const signin = provider
  ? {
      issuers: [
        {
          preset: "errtraq" as const,
          issuer: "errtraq:local-signin",
          audience: "errtraq",
          jwks: JSON.parse(process.env.ERRTRAQ_DEV_SIGNIN_ISSUER_JWKS ?? "{}"),
          algorithms: ["ES256" as const],
        },
      ],
      tokenIssuer: {
        publicUrl: process.env.ERRTRAQ_DEV_SIGNIN_ISSUER_URL ?? "",
        port: Number(process.env.ERRTRAQ_DEV_SIGNIN_ISSUER_PORT),
        signer: {
          keyFile: process.env.ERRTRAQ_DEV_SIGNIN_ISSUER_KEY_FILE ?? "",
        },
        signin: {
          clientId: "errtraq-ui",
          uiOrigins,
          ...(withGitHub
            ? {
                github: {
                  clientId: "Iv1.fake-local-dev",
                  clientSecret: env("ERRTRAQ_DEV_SIGNIN_CLIENT_SECRET"),
                  baseUrl: githubUrl,
                  apiUrl: githubUrl,
                },
              }
            : {}),
          ...(withGoogle
            ? {
                google: {
                  clientId: "fake-local-dev.apps.googleusercontent.com",
                  clientSecret: env("ERRTRAQ_DEV_SIGNIN_CLIENT_SECRET"),
                  issuer: googleUrl,
                },
              }
            : {}),
          sealingKey: env("ERRTRAQ_DEV_SIGNIN_SEALING_KEY"),
          rules: [
            ...(withGitHub
              ? [{ githubOrg: "acme", org: "default", scopes: [...scopes] }]
              : []),
            ...(withGoogle
              ? [{ domain: "example.com", org: "default", scopes: [...scopes] }]
              : []),
          ],
        },
      },
    }
  : undefined;

export default defineStack({
  name: "local-signin",
  providers: {},
  platform: standalone({
    host: env("ERRTRAQ_HOST", { defaultValue: "127.0.0.1" }),
    port: env("ERRTRAQ_PORT", { defaultValue: "8787", valueType: "number" }),
    tokenDirectory: env("ERRTRAQ_DATA_DIR", { defaultValue: ".errtraq" }),
    // DSNs are built from this origin.
    publicUrl: env("ERRTRAQ_PUBLIC_URL", {
      defaultValue: "http://127.0.0.1:8787",
    }),
    // The Vite dev server's origin.
    apiCorsOrigins: uiOrigins,
    rateLimit: 10000,
    roles: ["ingest", "api", "consumer", "cron"],
    split: [],
    http: ["ingest", "api"],
    ...(signin
      ? { issuers: signin.issuers, tokenIssuer: signin.tokenIssuer }
      : {}),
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
