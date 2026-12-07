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
 * The Firestore stack with the web UI served by the API service itself, behind Identity-Aware Proxy
 * enabled directly on that service (no load balancer, so nothing costs anything while idle).
 * `errtraq build` copies the installed @moriyoshi/errtraq-ui into the image (in this repository,
 * `pnpm --filter @moriyoshi/errtraq-ui build` first), and only the API service reads it. The ingest
 * service stays public for DSN clients.
 *
 * Without IAP, drop `iap` and `proxyAuth` and sign in with `issuers` (an IdP that issues JWTs, or errtraq-signed JWTs from `errtraq token mint`):
 * the UI and the API are one origin either way, so no CORS is needed.
 */
export default defineStack({
  name: "gcp-firestore-ui",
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
    // The origin people open the UI at (the API service's run.app URL or a custom domain).
    api_public_url: {
      type: "string",
      sensitive: false,
      default: "https://errtraq.example.com",
    },
  },
  platform: cloudRun({
    projectId,
    region,
    image: variable(IMAGE_VARIABLE),
    // The installed @moriyoshi/errtraq-ui; the image carries the build copy, and Terraform renders
    // its shell from the stack.
    ui: {},
    publicIngestUrl: variable("ingest_public_url"),
    publicApiUrl: variable("api_public_url"),
    // The audience defaults to the IAP audience of the API service.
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
  },
});
