import {
  defineStack,
  output,
  signerPublicJwks,
  variable,
} from "@moriyoshi/errtraq-core";
import { cloudRun } from "@moriyoshi/errtraq-platform-cloud-run/stack";
import { gcpKmsSigner } from "@moriyoshi/errtraq-signer-gcp-kms/stack";
import { IMAGE_VARIABLE, requiredEnv } from "./gcp-env.ts";
import base from "./gcp-firestore.ts";

const projectId = requiredEnv("ERRTRAQ_GCP_PROJECT");
const region = requiredEnv("ERRTRAQ_GCP_REGION");

/**
 * The Firestore stack plus the token issuer (TOKEN_ISSUER_DESIGN.md): the `issuer` role is a
 * Cloud Run service of its own on its own URL, signing with a Cloud KMS key the stack creates (the
 * private half never leaves Cloud KMS). `roles/cloudkms.signerVerifier` is bound on that one key to
 * the issuer service account only, and the API trusts the key through the `errtraq` issuer entry
 * whose `jwks` is the signer module's output. `ISSUER_URL` is the issuer's own origin.
 */
export default defineStack({
  ...(Object.fromEntries(Object.entries(base)) as typeof base),
  // Stack names are at most 20 characters (service account ids).
  name: "gcp-fs-issuer",
  recordMode: "direct",
  platform: cloudRun({
    projectId,
    region,
    image: variable(IMAGE_VARIABLE),
    roles: ["ingest", "api", "consumer", "cron", "issuer"],
    issuers: [
      {
        preset: "errtraq",
        issuer: "errtraq:gcp-fs-issuer",
        audience: "errtraq",
        jwks: signerPublicJwks(),
      },
    ],
    tokenIssuer: {
      publicUrl: variable("ISSUER_URL"),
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
  signer: gcpKmsSigner({ projectId, location: region }),
  variables: {
    [IMAGE_VARIABLE]: { type: "string", sensitive: false },
    ISSUER_URL: {
      type: "string",
      sensitive: false,
      default: "https://tokens.example.test",
    },
  },
  outputs: {
    ingest_url: output("platform", "ingest_url"),
    api_url: output("platform", "api_url"),
    issuer_url: output("platform", "issuer_url"),
    signing_key_version: output("signer", "key_version"),
  },
});
