import {
  IMAGE_EXTENSION_DIRECTORY,
  IMAGE_MEMORY_LIMIT,
  icebergArchive,
} from "@moriyoshi/errtraq-archive-iceberg/stack";
import { existingS3Blob } from "@moriyoshi/errtraq-blob-s3/stack";
import { defineStack, variable } from "@moriyoshi/errtraq-core";
import { redisKv } from "@moriyoshi/errtraq-kv-redis/stack";
import { kubernetes } from "@moriyoshi/errtraq-platform-kubernetes/stack";
import { natsQueue } from "@moriyoshi/errtraq-queue-nats/stack";
import { postgres } from "@moriyoshi/errtraq-store-sql/postgres/stack";

/**
 * The role-split Kubernetes release with the archive tier (K-D6, `.agents-docs/KUBERNETES_DESIGN.md`):
 * the `archive` role is a Deployment (the `archive.project` worker) and CronJobs (the planner,
 * `retention` and `erasure-worker`) of its own, run from the archive image; the API reads the archive
 * for federated queries from the same image. The archive reaches Amazon S3 Tables and the bucket only
 * through the pod's workload identity (EKS IRSA or Pod Identity, or the chart's generic web identity
 * token): there is no access key for it anywhere. The blob selection withholds its key pair from the
 * `archive` role (`withholdKeysFrom`), so the other roles keep theirs and the archive pod holds none.
 * Every `variable(...)` names a key of the Secret the operator creates; no value is in this file.
 */
export default defineStack({
  name: "errtraq-k8s-archive",
  providers: {},
  variables: {
    ERRTRAQ_DATABASE_URL: { type: "string", sensitive: false },
    ERRTRAQ_DATABASE_URL_INGEST: { type: "string", sensitive: false },
    ERRTRAQ_DATABASE_URL_API: { type: "string", sensitive: false },
    ERRTRAQ_DATABASE_URL_CONSUMER: { type: "string", sensitive: false },
    ERRTRAQ_DATABASE_URL_CRON: { type: "string", sensitive: false },
    ERRTRAQ_DATABASE_URL_ARCHIVE: { type: "string", sensitive: false },
    ERRTRAQ_REDIS_URL: { type: "string", sensitive: false },
    ERRTRAQ_NATS_CREDENTIALS: { type: "string", sensitive: false },
    ERRTRAQ_S3_ACCESS_KEY_ID: { type: "string", sensitive: false },
    ERRTRAQ_S3_SECRET_ACCESS_KEY: { type: "string", sensitive: false },
  },
  platform: kubernetes({
    image: "registry.example.com/errtraq/errtraq",
    // Dockerfile.archive: the base image plus DuckDB and its baked extensions (archive and API only).
    archiveImage: "registry.example.com/errtraq/errtraq-archive",
    roles: ["ingest", "api", "consumer", "cron", "archive", "bootstrap"],
    split: ["ingest", "api", "consumer", "cron", "archive", "bootstrap"],
    publicApiUrl: "https://errtraq.example.com",
    publicIngestUrl: "https://ingest.example.com",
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
      archive: { memoryMb: 1024, timeoutSec: 300 },
    },
  }),
  store: postgres({
    mode: "secret",
    secret: variable("ERRTRAQ_DATABASE_URL"),
    roleUsers: {
      ingest: variable("ERRTRAQ_DATABASE_URL_INGEST"),
      api: variable("ERRTRAQ_DATABASE_URL_API"),
      consumer: variable("ERRTRAQ_DATABASE_URL_CONSUMER"),
      cron: variable("ERRTRAQ_DATABASE_URL_CRON"),
      archive: variable("ERRTRAQ_DATABASE_URL_ARCHIVE"),
    },
  }),
  // One physical queue per topic: the archive workload pulls `archive_project` and nothing else.
  queue: natsQueue({
    servers: ["nats://nats.messaging.svc:4222"],
    mode: "per-topic",
    auth: "token",
    secret: variable("ERRTRAQ_NATS_CREDENTIALS"),
  }),
  // The bucket is on AWS S3: the archive role reads it with its workload identity, so it never
  // receives the key pair the other roles use.
  blob: existingS3Blob({
    bucket: "errtraq-events",
    endpoint: "https://s3.us-east-1.amazonaws.com",
    region: "us-east-1",
    accessKeyId: variable("ERRTRAQ_S3_ACCESS_KEY_ID"),
    secretAccessKey: variable("ERRTRAQ_S3_SECRET_ACCESS_KEY"),
    withholdKeysFrom: ["archive"],
  }),
  kv: redisKv({ transport: "tcp", secret: variable("ERRTRAQ_REDIS_URL") }),
  // Amazon S3 Tables through its Iceberg REST endpoint, SigV4-signed with the pod's identity.
  archive: icebergArchive(
    {
      catalog: {
        uri: "https://s3tables.us-east-1.amazonaws.com/iceberg",
        warehouse:
          "arn:aws:s3tables:us-east-1:000000000000:bucket/errtraq-archive",
        auth: { type: "sigv4", region: "us-east-1" },
      },
      engine: {
        catalogType: "s3_tables",
        extensionMode: "preinstalled",
        extensionDirectory: IMAGE_EXTENSION_DIRECTORY,
        memoryLimit: IMAGE_MEMORY_LIMIT,
        threads: 2,
      },
    },
    // The grant on the table bucket is the operator's IAM role for the pod identity.
    { workloadIdentity: true },
  ),
});
