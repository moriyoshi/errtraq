import { existingS3Blob } from "@moriyoshi/errtraq-blob-s3/stack";
import { defineStack, variable } from "@moriyoshi/errtraq-core";
import { redisKv } from "@moriyoshi/errtraq-kv-redis/stack";
import { kubernetes } from "@moriyoshi/errtraq-platform-kubernetes/stack";
import { natsQueue } from "@moriyoshi/errtraq-queue-nats/stack";
import { postgres } from "@moriyoshi/errtraq-store-sql/postgres/stack";

/**
 * The small-install mode: `split` keeps only the bootstrap role out, so ingest, api, consumer and
 * cron share one `shared` Deployment (several replicas behind one Service per HTTP role). One
 * host serves both public surfaces, through the Gateway API.
 */
export default defineStack({
  name: "errtraq-k8s-shared",
  providers: {},
  variables: {
    ERRTRAQ_DATABASE_URL: { type: "string", sensitive: false },
    ERRTRAQ_REDIS_URL: { type: "string", sensitive: false },
    ERRTRAQ_NATS_CREDENTIALS: { type: "string", sensitive: false },
    ERRTRAQ_S3_ACCESS_KEY_ID: { type: "string", sensitive: false },
    ERRTRAQ_S3_SECRET_ACCESS_KEY: { type: "string", sensitive: false },
  },
  platform: kubernetes({
    image: "registry.example.com/errtraq/errtraq",
    imageDigest:
      "sha256:0000000000000000000000000000000000000000000000000000000000000000",
    split: ["bootstrap"],
    exposure: {
      kind: "gateway-api",
      host: "errtraq.example.com",
      tlsSecretName: "errtraq-tls",
      parentRefs: [{ name: "public", namespace: "gateway-system" }],
    },
  }),
  store: postgres(variable("ERRTRAQ_DATABASE_URL")),
  queue: natsQueue({
    servers: ["nats://nats:4222"],
    auth: "token",
    secret: variable("ERRTRAQ_NATS_CREDENTIALS"),
  }),
  blob: existingS3Blob({
    bucket: "errtraq-events",
    endpoint: "https://s3.example.com",
    region: "us-east-1",
    forcePathStyle: true,
    accessKeyId: variable("ERRTRAQ_S3_ACCESS_KEY_ID"),
    secretAccessKey: variable("ERRTRAQ_S3_SECRET_ACCESS_KEY"),
  }),
  kv: redisKv({ transport: "tcp", secret: variable("ERRTRAQ_REDIS_URL") }),
});
