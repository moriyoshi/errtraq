import { gcsBlob } from "@moriyoshi/errtraq-blob-gcs/stack";
import { defineStack } from "@moriyoshi/errtraq-core";
import { firestoreKv } from "@moriyoshi/errtraq-kv-firestore/stack";
import { cloudRun } from "@moriyoshi/errtraq-platform-cloud-run/stack";
import { pubsubQueue } from "@moriyoshi/errtraq-queue-pubsub/stack";
import { firestoreStore } from "@moriyoshi/errtraq-store-firestore/stack";

// This stack exists only for local emulation. The queue adapter rejects pushAuth:none on Cloud Run.
const {
  ERRTRAQ_UI_GCP_JWKS: jwks,
  ERRTRAQ_UI_GCP_DIRECTORY: directory,
  ERRTRAQ_UI_GCP_GCS: endpoint,
  ERRTRAQ_UI_GCP_INGEST: ingest,
} = process.env;
if (!jwks || !directory || !endpoint || !ingest)
  throw new Error("GCP UI emulator inputs are missing");
const iap = process.env.ERRTRAQ_UI_GCP_IAP === "1";
const iapJwks = process.env.ERRTRAQ_UI_GCP_IAP_JWKS;
if (iap && !iapJwks) throw new Error("IAP emulator JWKS is missing");
const projectId = "errtraq-test";
const region = "europe-west1";
export default defineStack({
  name: "gcp-ui-emulated",
  providers: {
    google: {
      source: "hashicorp/google",
      version: "~> 8.0",
      project: projectId,
      region,
    },
  },
  recordMode: "direct",
  platform: cloudRun({
    projectId,
    region,
    image: `registry.example/errtraq/app@sha256:${"a".repeat(64)}`,
    ui: { directory },
    publicIngestUrl: ingest,
    rateLimit: null,
    issuers: [
      {
        preset: "errtraq",
        issuer: "errtraq:gcp-ui-emulated",
        jwks: JSON.parse(jwks),
      },
    ],
    ...(process.env.ERRTRAQ_UI_GCP_PUBLIC_API
      ? { publicApiUrl: process.env.ERRTRAQ_UI_GCP_PUBLIC_API }
      : {}),
    ...(iap
      ? {
          iap: { members: ["user:proxy@example.test"] },
          // Inline keys are supported by the existing preset. No production preset is changed.
          proxyAuth: {
            kind: "signed",
            preset: "google-iap",
            jwks: JSON.parse(iapJwks as string),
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
  store: firestoreStore({ projectId, location: region }),
  kv: firestoreKv({ projectId, location: region }),
  queue: pubsubQueue({ projectId, region, mode: "shared", pushAuth: "none" }),
  blob: gcsBlob({ location: region, auth: { mode: "none" }, endpoint }),
});
