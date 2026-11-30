import { existingS3Blob } from "@moriyoshi/errtraq-blob-s3/stack";
import { defineStack, variable } from "@moriyoshi/errtraq-core";
import { redisKv } from "@moriyoshi/errtraq-kv-redis/stack";
import { kubernetes } from "@moriyoshi/errtraq-platform-kubernetes/stack";
import { natsQueue } from "@moriyoshi/errtraq-queue-nats/stack";
import { secretSigner } from "@moriyoshi/errtraq-signer-secret/stack";
import { postgres } from "@moriyoshi/errtraq-store-sql/postgres/stack";

/**
 * The stack of the opt-in local-cluster lane (`pnpm test:k8s-emulated`, scripts/k8s-emulated): the
 * role-split release against the chart's quick-start Postgres, Valkey and NATS and an S3-compatible
 * store in the same namespace, with the release name `errtraq`. The lane generates a key pair per
 * run and passes the public half in `ERRTRAQ_K8S_LANE_JWKS`; the fallback below is only a throwaway
 * public key so that the stack also loads (and validates) without the lane. Not for production.
 */
const FALLBACK_JWKS = {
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
};
const jwks = process.env.ERRTRAQ_K8S_LANE_JWKS
  ? JSON.parse(process.env.ERRTRAQ_K8S_LANE_JWKS)
  : FALLBACK_JWKS;
// The public half of the client key the lane's issuer step signs its assertion with (a throwaway
// key outside the lane, for the same reason as above).
const clientJwks = process.env.ERRTRAQ_K8S_LANE_CLIENT_JWKS
  ? JSON.parse(process.env.ERRTRAQ_K8S_LANE_CLIENT_JWKS)
  : {
      keys: [
        {
          kty: "EC",
          crv: "P-256",
          alg: "ES256",
          use: "sig",
          kid: "lane-client-1",
          x: "BWHAv8dpQdINQqJD2e1hbvAoc_MemMWuXvNfrUzan5w",
          y: "HxfpbYFofMf9J5hKC5WCIynqHw7CkbQTBSvWyJ3eyf8",
        },
      ],
    };

export default defineStack({
  name: "errtraq-k8s-lane",
  providers: {},
  // Grouped recording through queue-nats: the consumer only normalizes and queues, the record role
  // (one consumer per partition of the record stream, one message in flight each) writes issues.
  recordMode: "grouped",
  variables: {
    ERRTRAQ_DATABASE_URL: { type: "string", sensitive: false },
    ERRTRAQ_DATABASE_URL_INGEST: { type: "string", sensitive: false },
    ERRTRAQ_DATABASE_URL_API: { type: "string", sensitive: false },
    ERRTRAQ_DATABASE_URL_CONSUMER: { type: "string", sensitive: false },
    ERRTRAQ_DATABASE_URL_CRON: { type: "string", sensitive: false },
    ERRTRAQ_DATABASE_URL_RECORD: { type: "string", sensitive: false },
    ERRTRAQ_REDIS_URL: { type: "string", sensitive: false },
    ERRTRAQ_NATS_CREDENTIALS: { type: "string", sensitive: false },
    ERRTRAQ_S3_ACCESS_KEY_ID: { type: "string", sensitive: false },
    ERRTRAQ_S3_SECRET_ACCESS_KEY: { type: "string", sensitive: false },
    ERRTRAQ_ISSUER_SIGNING_KEY: { type: "string", sensitive: false },
  },
  platform: kubernetes({
    // The lane overrides repository and tag at install time; no registry holds this image.
    image: "errtraq.invalid/lane/errtraq",
    roles: [
      "ingest",
      "api",
      "consumer",
      "record",
      "cron",
      "issuer",
      "bootstrap",
    ],
    split: [
      "ingest",
      "api",
      "consumer",
      "record",
      "cron",
      "issuer",
      "bootstrap",
    ],
    publicIngestUrl: "https://ingest.errtraq-lane.invalid",
    rateLimit: null,
    // One pod per role and no HorizontalPodAutoscaler: a local cluster has no metrics-server (the
    // HPAs would only report FailedGetResourceMetric), and the restart test kills the one consumer.
    settings: {
      ingest: { replicas: 1, autoscaling: { enabled: false } },
      api: { replicas: 1, autoscaling: { enabled: false } },
      consumer: { replicas: 1, autoscaling: { enabled: false } },
      record: { replicas: 1, autoscaling: { enabled: false } },
      issuer: { replicas: 1, autoscaling: { enabled: false } },
    },
    issuers: [
      {
        preset: "errtraq",
        issuer: "errtraq:errtraq-k8s-lane",
        audience: "errtraq",
        jwks,
      },
    ],
    // The issuer's own origin: the audience of the client assertion. The lane reaches the pod by
    // port-forward and rewrites the request's URL, so the name never resolves.
    tokenIssuer: {
      publicUrl: "https://issuer.errtraq-lane.invalid",
      clients: [
        {
          id: "lane-client",
          org: "default",
          scopes: ["event:read"],
          auth: { method: "private_key_jwt", jwks: clientJwks },
        },
        // mTLS: the issuer terminates TLS in its pod and verifies against the CA the lane mounts
        // (the lane generates the certificates; the subject is what it signs the client with).
        {
          id: "lane-mtls",
          org: "default",
          scopes: ["event:read"],
          auth: {
            method: "tls_client_auth",
            subjectDn: "CN=lane-mtls,O=errtraq-lane",
          },
        },
      ],
      tls: { clientCa: true },
    },
  }),
  // The same key the lane mints API tokens with (its public half is the API's `jwks` above): the
  // private JWK is a key of the lane's Secret, held by the issuer pod only.
  signer: secretSigner({ secret: variable("ERRTRAQ_ISSUER_SIGNING_KEY") }),
  // The ingest, API, consumer and cron pods connect as users of their own (the lane checks
  // that, and that those users are refused outside their privileges); the shared URL is the schema
  // owner's, held by the bootstrap Job alone (the issuer has no database).
  store: postgres({
    mode: "secret",
    secret: variable("ERRTRAQ_DATABASE_URL"),
    roleUsers: {
      ingest: variable("ERRTRAQ_DATABASE_URL_INGEST"),
      api: variable("ERRTRAQ_DATABASE_URL_API"),
      consumer: variable("ERRTRAQ_DATABASE_URL_CONSUMER"),
      cron: variable("ERRTRAQ_DATABASE_URL_CRON"),
      record: variable("ERRTRAQ_DATABASE_URL_RECORD"),
    },
  }),
  queue: natsQueue({
    servers: ["nats://errtraq-nats:4222"],
    auth: "token",
    secret: variable("ERRTRAQ_NATS_CREDENTIALS"),
  }),
  blob: existingS3Blob({
    bucket: "errtraq-events",
    endpoint: "http://errtraq-s3:7070",
    region: "us-east-1",
    forcePathStyle: true,
    accessKeyId: variable("ERRTRAQ_S3_ACCESS_KEY_ID"),
    secretAccessKey: variable("ERRTRAQ_S3_SECRET_ACCESS_KEY"),
  }),
  kv: redisKv({ transport: "tcp", secret: variable("ERRTRAQ_REDIS_URL") }),
});
