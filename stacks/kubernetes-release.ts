import { existingS3Blob } from "@moriyoshi/errtraq-blob-s3/stack";
import { defineStack, variable } from "@moriyoshi/errtraq-core";
import { redisKv } from "@moriyoshi/errtraq-kv-redis/stack";
import { kubernetes } from "@moriyoshi/errtraq-platform-kubernetes/stack";
import { natsQueue } from "@moriyoshi/errtraq-queue-nats/stack";
import { postgres } from "@moriyoshi/errtraq-store-sql/postgres/stack";

/**
 * The role-split Kubernetes release plus the `release` role (RELEASE_UPLOAD_PLAN.md, step 2): the
 * workload `sentry-cli` uploads releases, source maps and debug files to, a Deployment and Service
 * of its own on its own host (`SENTRY_URL=https://releases.example.com`; sentry-cli refuses a base
 * URL with a path). The API answers a release-surface write with a 404 naming that origin, which it
 * learns from `exposure.releaseHost`. The release workload has a database user of its own. CI
 * authenticates with a Bearer token (`release:write` or `event:write`) from the `issuers` entry.
 */
export default defineStack({
  name: "errtraq-k8s-release",
  providers: {},
  variables: {
    ERRTRAQ_DATABASE_URL: { type: "string", sensitive: false },
    ERRTRAQ_DATABASE_URL_INGEST: { type: "string", sensitive: false },
    ERRTRAQ_DATABASE_URL_API: { type: "string", sensitive: false },
    ERRTRAQ_DATABASE_URL_CONSUMER: { type: "string", sensitive: false },
    ERRTRAQ_DATABASE_URL_CRON: { type: "string", sensitive: false },
    ERRTRAQ_DATABASE_URL_RELEASE: { type: "string", sensitive: false },
    ERRTRAQ_REDIS_URL: { type: "string", sensitive: false },
    ERRTRAQ_NATS_CREDENTIALS: { type: "string", sensitive: false },
    ERRTRAQ_S3_ACCESS_KEY_ID: { type: "string", sensitive: false },
    ERRTRAQ_S3_SECRET_ACCESS_KEY: { type: "string", sensitive: false },
  },
  platform: kubernetes({
    image: "registry.example.com/errtraq/errtraq",
    roles: ["ingest", "api", "consumer", "cron", "release", "bootstrap"],
    split: ["ingest", "api", "consumer", "cron", "release", "bootstrap"],
    publicIngestUrl: "https://ingest.example.com",
    publicApiUrl: "https://errtraq.example.com",
    exposure: {
      kind: "ingress",
      ingestHost: "ingest.example.com",
      apiHost: "errtraq.example.com",
      releaseHost: "releases.example.com",
      className: "nginx",
      tlsSecretName: "errtraq-tls",
    },
    settings: {
      release: { autoscaling: { minReplicas: 2, maxReplicas: 4 } },
    },
    issuers: [
      {
        preset: "errtraq",
        issuer: "errtraq:errtraq-k8s-release",
        audience: "errtraq",
        jwks: {
          keys: [
            {
              kty: "EC",
              crv: "P-256",
              x: "D_TcO5-2V2f1U7BM25-T6xH8pOAmYpFJEzAOl5NpwC4",
              y: "3Hk0pJMFt2WnbvLtcQdQZ8yVMOx-4EA17z74awCNWUM",
              kid: "tqQzbAh6IiaLA2K-",
              alg: "ES256",
              use: "sig",
            },
          ],
        },
      },
    ],
  }),
  store: postgres({
    mode: "secret",
    secret: variable("ERRTRAQ_DATABASE_URL"),
    roleUsers: {
      ingest: variable("ERRTRAQ_DATABASE_URL_INGEST"),
      api: variable("ERRTRAQ_DATABASE_URL_API"),
      consumer: variable("ERRTRAQ_DATABASE_URL_CONSUMER"),
      cron: variable("ERRTRAQ_DATABASE_URL_CRON"),
      release: variable("ERRTRAQ_DATABASE_URL_RELEASE"),
    },
  }),
  queue: natsQueue({
    servers: ["nats://nats.messaging.svc:4222"],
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
