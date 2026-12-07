import { gcsBlob } from "@moriyoshi/errtraq-blob-gcs/stack";
import { defineStack, output, variable } from "@moriyoshi/errtraq-core";
import { firestoreKv } from "@moriyoshi/errtraq-kv-firestore/stack";
import { cloudRun } from "@moriyoshi/errtraq-platform-cloud-run/stack";
import { pubsubQueue } from "@moriyoshi/errtraq-queue-pubsub/stack";
import { firestoreStore } from "@moriyoshi/errtraq-store-firestore/stack";
import { IMAGE_VARIABLE, requiredEnv } from "./gcp-env.ts";

const projectId = requiredEnv("ERRTRAQ_GCP_PROJECT");
const region = requiredEnv("ERRTRAQ_GCP_REGION");
// Who may open the UI through Identity-Aware Proxy (an IAM member such as `user:you@example.com`).
const iapMember = requiredEnv("ERRTRAQ_GCP_OPERATOR_MEMBER");

/**
 * The Firestore stack with the web UI on a web front of its own (`<name>-web`), behind
 * Identity-Aware Proxy enabled directly on that service, while the API service stays public. People
 * sign in through IAP and the web front forwards `/api/0/*` with IAP's assertion; machines
 * (`sentry-cli`, CI, scripts) call the API service directly with an errtraq-signed JWT (`errtraq
 * token mint` with the private key whose public set is `ISSUER_JWKS`). `errtraq build` copies the
 * installed @moriyoshi/errtraq-ui into the image with the web front's bundle (in this repository,
 * `pnpm --filter @moriyoshi/errtraq-ui build` first).
 */
export default defineStack({
  name: "gcp-firestore-web",
  providers: {
    google: {
      source: "hashicorp/google",
      version: "~> 8.0",
      project: projectId,
      region,
      tags: { app: "errtraq" },
    },
  },
  variables: {
    [IMAGE_VARIABLE]: { type: "string", sensitive: false },
    // The DSN host shown in the key list; a custom domain in front of the ingest service, or its
    // run.app URL after the first apply (it cannot be derived from the service's own output).
    ingest_public_url: {
      type: "string",
      sensitive: false,
      default: "https://ingest.example.com",
    },
    // The public key set of the errtraq issuer (`errtraq keys public --key <private key file>`).
    ISSUER_JWKS: { type: "json", sensitive: false },
  },
  platform: cloudRun({
    projectId,
    region,
    image: variable(IMAGE_VARIABLE),
    // The installed @moriyoshi/errtraq-ui; the image carries the build copy, and Terraform renders
    // its shell from the stack.
    ui: { service: "web" },
    publicIngestUrl: variable("ingest_public_url"),
    issuers: [
      // Keys for machines: `errtraq token mint` signs with the private half.
      {
        preset: "errtraq",
        issuer: "errtraq:gcp-firestore-web",
        audience: "errtraq",
        jwks: variable("ISSUER_JWKS"),
      },
    ],
    // People: the audience defaults to the IAP audience of the web front.
    proxyAuth: {
      kind: "signed",
      preset: "google-iap",
      grants: [
        {
          claim: "email",
          value: iapMember.replace(/^[a-z]+:/, ""),
          org: "errtraq",
          scopes: ["event:read", "event:write"],
        },
      ],
    },
    iap: { members: [iapMember] },
  }),
  store: firestoreStore({ projectId, location: region }),
  queue: pubsubQueue({ projectId, region, mode: "shared" }),
  blob: gcsBlob({ location: region }),
  kv: firestoreKv({ projectId, location: region }),
  outputs: {
    ingest_url: output("platform", "ingest_url"),
    api_url: output("platform", "api_url"),
    web_url: output("platform", "web_url"),
  },
});
