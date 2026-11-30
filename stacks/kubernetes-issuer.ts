import { existingS3Blob } from "@moriyoshi/errtraq-blob-s3/stack";
import { defineStack, variable } from "@moriyoshi/errtraq-core";
import { redisKv } from "@moriyoshi/errtraq-kv-redis/stack";
import { kubernetes } from "@moriyoshi/errtraq-platform-kubernetes/stack";
import { natsQueue } from "@moriyoshi/errtraq-queue-nats/stack";
import { secretSigner } from "@moriyoshi/errtraq-signer-secret/stack";
import { postgres } from "@moriyoshi/errtraq-store-sql/postgres/stack";

/**
 * The role-split Kubernetes release plus the token issuer (TOKEN_ISSUER_DESIGN.md): the `issuer`
 * role is a Deployment of its own on its own host. Its signer is `signer-secret`: the ES256 private
 * JWK is a key of the Secret the operator creates (`ERRTRAQ_ISSUER_SIGNING_KEY`), delivered to the
 * issuer pod only. The API trusts the key through the `errtraq` issuer entry, whose literal `jwks`
 * is the public set (`errtraq keys public --key <private.jwk>`); the issuer refuses to start when
 * its key is not listed. With a cloud KMS key (EKS Pod Identity or IRSA, GKE Workload Identity)
 * swap the signer for `existingAwsKmsSigner` or `existingGcpKmsSigner`.
 */
export default defineStack({
  name: "errtraq-k8s-issuer",
  providers: {},
  variables: {
    ERRTRAQ_DATABASE_URL: { type: "string", sensitive: false },
    ERRTRAQ_REDIS_URL: { type: "string", sensitive: false },
    ERRTRAQ_NATS_CREDENTIALS: { type: "string", sensitive: false },
    ERRTRAQ_S3_ACCESS_KEY_ID: { type: "string", sensitive: false },
    ERRTRAQ_S3_SECRET_ACCESS_KEY: { type: "string", sensitive: false },
    ERRTRAQ_ISSUER_SIGNING_KEY: { type: "string", sensitive: false },
  },
  platform: kubernetes({
    image: "registry.example.com/errtraq/errtraq",
    roles: ["ingest", "api", "consumer", "cron", "issuer", "bootstrap"],
    split: ["ingest", "api", "consumer", "cron", "issuer", "bootstrap"],
    publicIngestUrl: "https://ingest.example.com",
    publicApiUrl: "https://errtraq.example.com",
    exposure: {
      kind: "ingress",
      ingestHost: "ingest.example.com",
      apiHost: "errtraq.example.com",
      issuerHost: "tokens.example.com",
      className: "nginx",
      tlsSecretName: "errtraq-tls",
    },
    settings: {
      issuer: { autoscaling: { minReplicas: 2, maxReplicas: 4 } },
    },
    issuers: [
      {
        preset: "errtraq",
        issuer: "errtraq:errtraq-k8s-issuer",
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
    tokenIssuer: {
      publicUrl: "https://tokens.example.com",
      clients: [
        {
          id: "ci-uploader",
          org: "default",
          scopes: ["event:write"],
          auth: {
            method: "private_key_jwt",
            jwks: {
              keys: [
                {
                  kty: "EC",
                  crv: "P-256",
                  alg: "ES256",
                  use: "sig",
                  kid: "ci-uploader-1",
                  x: "BWHAv8dpQdINQqJD2e1hbvAoc_MemMWuXvNfrUzan5w",
                  y: "HxfpbYFofMf9J5hKC5WCIynqHw7CkbQTBSvWyJ3eyf8",
                },
              ],
            },
          },
        },
      ],
    },
  }),
  signer: secretSigner({ secret: variable("ERRTRAQ_ISSUER_SIGNING_KEY") }),
  store: postgres(variable("ERRTRAQ_DATABASE_URL")),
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
