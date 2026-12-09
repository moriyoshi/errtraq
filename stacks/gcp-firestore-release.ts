import { defineStack, output, variable } from "@moriyoshi/errtraq-core";
import { cloudRun } from "@moriyoshi/errtraq-platform-cloud-run/stack";
import { IMAGE_VARIABLE, requiredEnv } from "./gcp-env.ts";
import base from "./gcp-firestore.ts";

const projectId = requiredEnv("ERRTRAQ_GCP_PROJECT");
const region = requiredEnv("ERRTRAQ_GCP_REGION");
const iapMember = requiredEnv("ERRTRAQ_GCP_OPERATOR_MEMBER");

/**
 * The Firestore stack with the UI behind Identity-Aware Proxy plus the `release` role
 * (RELEASE_UPLOAD_PLAN.md, step 2): a Cloud Run service of its own on its own public URL, outside
 * IAP (CI sends a Bearer token, which IAP would refuse), and the only service holding the bundle
 * blob write grant. sentry-cli's `SENTRY_URL` is that origin (the `release_url` output, or a custom
 * domain in front of it). `RELEASE_URL` is the origin the API names when it refuses a
 * release-surface write: Terraform cannot hand the API the release service's URL (one resource
 * block, so it would reference itself), so set it to the custom domain, or to `release_url` after
 * the first apply.
 */
export default defineStack({
  ...(Object.fromEntries(Object.entries(base)) as typeof base),
  // Stack names are at most 20 characters (service account ids).
  name: "gcp-fs-release",
  recordMode: "direct",
  platform: cloudRun({
    projectId,
    region,
    image: variable(IMAGE_VARIABLE),
    roles: ["ingest", "api", "consumer", "cron", "release"],
    ui: {},
    releaseUrl: variable("RELEASE_URL"),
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
    // The release service is not guarded: only the API service sits behind IAP.
    iap: { members: [iapMember] },
  }),
  variables: {
    [IMAGE_VARIABLE]: { type: "string", sensitive: false },
    RELEASE_URL: {
      type: "string",
      sensitive: false,
      default: "https://release.example.test",
    },
  },
  outputs: {
    ingest_url: output("platform", "ingest_url"),
    api_url: output("platform", "api_url"),
    release_url: output("platform", "release_url"),
  },
});
