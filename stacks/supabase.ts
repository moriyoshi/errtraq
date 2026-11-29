import { s3Blob } from "@moriyoshi/errtraq-blob-s3/stack";
import {
  defineStack,
  env,
  type InfraDescriptor,
  variable,
} from "@moriyoshi/errtraq-core";
import { memoryKv } from "@moriyoshi/errtraq-kv-memory/stack";
import { standalone } from "@moriyoshi/errtraq-platform-standalone/stack";
import { memoryQueue } from "@moriyoshi/errtraq-queue-memory/stack";
import { postgres } from "@moriyoshi/errtraq-store-sql/postgres/stack";

const PROJECT_REF = "abcdefghijklmnopqrst";

const storage = s3Blob({
  endpoint: `https://${PROJECT_REF}.storage.supabase.co/storage/v1/s3`,
  region: "us-east-1", // copy yours from the project's Storage S3 settings
  forcePathStyle: true,
});
// `s3Blob` provisions an AWS bucket; the Supabase bucket exists already, so the selection keeps
// the adapter and runtime but swaps in an external descriptor that only names the bucket. The S3
// access key pair is read from AWS_ACCESS_KEY_ID / AWS_SECRET_ACCESS_KEY in the process environment.
const external = { primary: null, "subject-index": null };
const storageInfra: InfraDescriptor<unknown> = {
  module: { provider: "local", component: "blob-s3-external", outputs: {} },
  inputs: () => ({}),
  resources: { primary: "external", "subject-index": "external" },
  capabilities: {
    read: external,
    write: external,
    delete: external,
    list: external,
  },
  bindings: [
    {
      name: "ERRTRAQ_BLOB_BUCKET",
      kind: "env",
      purpose: "primary",
      value: env("SUPABASE_STORAGE_BUCKET"),
    },
  ],
};

/**
 * A long-lived errtraq process (a VM, Fly.io, Cloud Run with an always-on instance) backed by
 * Supabase: Postgres through the session pooler or the direct connection (never the transaction
 * pooler on port 6543), Supabase Storage through its S3 endpoint (path style), and Supabase Auth
 * JWTs as an issuer. Nothing is provisioned: the Supabase project exists already.
 * See docs/content/docs/supabase for the settings, where to find each value, and the limits.
 */
export default defineStack({
  name: "supabase",
  providers: {},
  variables: {
    // The NAME of the secret holding the connection string (a standalone process reads it from
    // the environment variable of that name), never the string itself.
    SUPABASE_DATABASE_URL: { type: "string", sensitive: false },
  },
  platform: standalone({
    host: env("ERRTRAQ_HOST", { defaultValue: "0.0.0.0" }),
    port: env("ERRTRAQ_PORT", { defaultValue: "8787", valueType: "number" }),
    tokenDirectory: env("ERRTRAQ_DATA_DIR", { defaultValue: ".errtraq" }),
    publicUrl: env("ERRTRAQ_PUBLIC_URL", {
      defaultValue: "https://errtraq.example.com",
    }),
    rateLimit: 10000,
    roles: ["ingest", "api", "consumer", "cron"],
    split: [],
    http: ["ingest", "api"],
    issuers: [
      {
        preset: "supabase",
        projectRef: PROJECT_REF,
        // Required: Supabase does not document a fixed audience for user tokens (they are
        // commonly "authenticated"); check what your tokens carry and name it here.
        audience: "authenticated",
        grants: [
          {
            claim: "role",
            value: "authenticated",
            org: "default",
            scopes: ["event:read"],
          },
        ],
      },
    ],
  }),
  store: postgres(variable("SUPABASE_DATABASE_URL")),
  queue: memoryQueue(),
  blob: { ...storage, infra: storageInfra, existing: {} },
  kv: memoryKv(),
});
