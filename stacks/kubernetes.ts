import { existingS3Blob } from "@moriyoshi/errtraq-blob-s3/stack";
import { defineStack, variable } from "@moriyoshi/errtraq-core";
import { redisKv } from "@moriyoshi/errtraq-kv-redis/stack";
import { kubernetes } from "@moriyoshi/errtraq-platform-kubernetes/stack";
import { natsQueue } from "@moriyoshi/errtraq-queue-nats/stack";
import { postgres } from "@moriyoshi/errtraq-store-sql/postgres/stack";

/**
 * A role-split Kubernetes release: one workload per role, cron jobs as CronJobs, the bootstrap
 * hook Job, and the operator's existing Postgres, Valkey, NATS and S3-compatible store. Every
 * `variable(...)` names a key of the Secret the operator creates; no value is in this file. The
 * notifier is split with its own queue (`per-topic`), so it pulls `notifications` and nothing else.
 */
export default defineStack({
  name: "errtraq-k8s",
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
    roles: ["ingest", "api", "consumer", "cron", "notifier", "bootstrap"],
    split: ["ingest", "api", "consumer", "cron", "notifier", "bootstrap"],
    publicApiUrl: "https://errtraq.example.com",
    publicIngestUrl: "https://ingest.example.com",
    ui: { directory: "../packages/ui/dist" },
    exposure: {
      kind: "ingress",
      ingestHost: "ingest.example.com",
      apiHost: "errtraq.example.com",
      className: "nginx",
      tlsSecretName: "errtraq-tls",
    },
    settings: {
      ingest: {
        autoscaling: { minReplicas: 3, maxReplicas: 20 },
        resources: { requests: { cpu: "250m", memory: "256Mi" } },
      },
      consumer: { timeoutSec: 30 },
    },
  }),
  store: postgres(variable("ERRTRAQ_DATABASE_URL")),
  queue: natsQueue({
    servers: ["nats://nats.messaging.svc:4222"],
    mode: "per-topic",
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
  alerts: {
    channels: {
      ops: { type: "slack", urlRef: "ERRTRAQ_ALERTS_OPS_URL" },
    },
  },
});
