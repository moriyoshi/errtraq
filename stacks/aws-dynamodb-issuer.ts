import {
  defineStack,
  output,
  signerPublicJwks,
  variable,
} from "@moriyoshi/errtraq-core";
import { awsLambda } from "@moriyoshi/errtraq-platform-aws-lambda/stack";
import { awsKmsSigner } from "@moriyoshi/errtraq-signer-aws-kms/stack";
import base from "./aws-dynamodb.ts";

/**
 * The DynamoDB stack plus the token issuer (TOKEN_ISSUER_DESIGN.md): the `issuer` role is a
 * function of its own on its own function URL, signing with a KMS key the stack creates (the
 * private half never leaves KMS). The API trusts exactly that key through the `errtraq` issuer
 * entry, whose `jwks` is the signer module's output; no store, queue, blob or KV access is
 * derived for the issuer role. `ISSUER_URL` is the issuer's own origin (the custom domain in
 * front of its function URL, or the function URL itself once known).
 */
export default defineStack({
  ...(Object.fromEntries(Object.entries(base)) as typeof base),
  name: "aws-dynamodb-issuer",
  recordMode: "direct",
  platform: awsLambda({
    roles: ["ingest", "api", "consumer", "cron", "issuer"],
    issuers: [
      {
        preset: "errtraq",
        issuer: "errtraq:aws-dynamodb-issuer",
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
  signer: awsKmsSigner(),
  variables: {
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
    signing_key_arn: output("signer", "key_arn"),
  },
});
