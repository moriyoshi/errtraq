import {
  type AwsCredentials,
  AwsRequestError,
  awsRequest,
} from "@moriyoshi/errtraq-aws-signing";
import {
  base64ToBytes,
  bytesToBase64,
  derToJoseSignature,
  type ErrtraqPublicJwk,
  type PublicKeyTokenSigner,
  publicJwkFromSpki,
  type TokenSignerManifest,
  verifyEs256Signature,
} from "@moriyoshi/errtraq-core";
import { z } from "zod";

/** KMS accepts at most 4096 bytes in a RAW `Sign` message. */
export const KMS_MAX_RAW_MESSAGE_BYTES = 4096;
const KEY_ARN =
  /^arn:aws(?:-cn|-us-gov)?:kms:([a-z0-9-]+):[0-9]{12}:(?:key\/[0-9a-zA-Z-]{1,128}|alias\/[a-zA-Z0-9/_-]{1,256})$/;

export const configSchema = z.strictObject({
  /** The key ARN (or alias ARN); a bare key id or `alias/name` also needs `region`. */
  keyId: z.string().min(1).max(2048),
  region: z
    .string()
    .regex(/^[a-z]{2}(?:-[a-z]+)+-\d$/)
    .optional(),
  /** Emulator or VPC endpoint override. */
  endpoint: z.url().optional(),
  requestTimeoutMs: z.number().int().min(1).max(300000).optional(),
  overallTimeoutMs: z.number().int().min(1).max(300000).optional(),
});
export type Config = z.input<typeof configSchema>;
export interface Bindings {
  /** Defaults to the `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_SESSION_TOKEN` of `environment`. */
  credentials?: () => AwsCredentials | Promise<AwsCredentials>;
  environment?: Readonly<Record<string, string | undefined>>;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
  signal?: AbortSignal;
}

// TODO(TI-c): export an `infra` descriptor over infra/modules/aws/kms-signing-key once `signer` is a
// stack selection (grants: kms:Sign and kms:GetPublicKey on that one key, to the issuer function only).
export const manifest: TokenSignerManifest<Config> = {
  id: "signer-aws-kms",
  kind: "signer",
  configSchema,
  runtimes: ["node", "workers"],
};

function regionOf(
  config: z.output<typeof configSchema>,
  env: Bindings["environment"],
) {
  const arn = KEY_ARN.exec(config.keyId);
  const region =
    arn?.[1] ?? config.region ?? env?.AWS_REGION ?? env?.AWS_DEFAULT_REGION;
  if (!region)
    throw new Error(
      "signer-aws-kms needs a key ARN, or a region for a key id or alias",
    );
  if (arn && config.region && config.region !== arn[1])
    throw new Error("The configured region differs from the key ARN's region");
  return region;
}

/**
 * An ES256 signer over an AWS KMS asymmetric key (`ECC_NIST_P256`, `SIGN_VERIFY`). `Sign` is called
 * with `MessageType=RAW` and `ECDSA_SHA_256`, so KMS hashes the JWS signing input itself; the DER
 * signature it returns is converted to the raw JOSE form. The public key comes from `GetPublicKey`
 * at creation, and every signature is checked against it before it is returned.
 */
export async function create(
  config: Config,
  bindings: Bindings = {},
): Promise<PublicKeyTokenSigner> {
  const parsed = configSchema.parse(config);
  const region = regionOf(parsed, bindings.environment);
  const endpoint = (
    parsed.endpoint ?? `https://kms.${region}.amazonaws.com`
  ).replace(/\/+$/, "");
  const credentials =
    bindings.credentials ??
    (() => ({
      accessKeyId: bindings.environment?.AWS_ACCESS_KEY_ID ?? "",
      secretAccessKey: bindings.environment?.AWS_SECRET_ACCESS_KEY ?? "",
      sessionToken: bindings.environment?.AWS_SESSION_TOKEN,
    }));
  async function call(
    action: "Sign" | "GetPublicKey",
    body: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const response = await awsRequest({
      service: "kms",
      region,
      url: `${endpoint}/`,
      method: "POST",
      body: JSON.stringify({ KeyId: parsed.keyId, ...body }),
      protocol: "json",
      headers: {
        "content-type": "application/x-amz-json-1.1",
        "x-amz-target": `TrentService.${action}`,
      },
      credentials,
      fetch: bindings.fetch,
      sleep: bindings.sleep,
      random: bindings.random,
      requestTimeoutMs: parsed.requestTimeoutMs,
      overallTimeoutMs: parsed.overallTimeoutMs,
      signal: bindings.signal,
    });
    return (await response.json()) as Record<string, unknown>;
  }

  const described = await call("GetPublicKey", {});
  if (
    described.KeySpec !== "ECC_NIST_P256" ||
    described.KeyUsage !== "SIGN_VERIFY" ||
    !Array.isArray(described.SigningAlgorithms) ||
    !described.SigningAlgorithms.includes("ECDSA_SHA_256") ||
    typeof described.PublicKey !== "string"
  )
    throw new Error(
      "The KMS key must be ECC_NIST_P256 with usage SIGN_VERIFY and ECDSA_SHA_256",
    );
  const publicJwk: ErrtraqPublicJwk = await publicJwkFromSpki(
    base64ToBytes(described.PublicKey),
  );
  return {
    kid: publicJwk.kid,
    alg: "ES256",
    publicJwk,
    async sign(signingInput) {
      if (signingInput.length > KMS_MAX_RAW_MESSAGE_BYTES)
        throw new Error("The signing input exceeds the KMS RAW message limit");
      const result = await call("Sign", {
        Message: bytesToBase64(signingInput),
        MessageType: "RAW",
        SigningAlgorithm: "ECDSA_SHA_256",
      });
      if (typeof result.Signature !== "string")
        throw new AwsRequestError("kms", "InvalidResponse", undefined, false);
      const signature = derToJoseSignature(base64ToBytes(result.Signature));
      if (!(await verifyEs256Signature(publicJwk, signingInput, signature)))
        throw new Error("KMS returned a signature that does not verify");
      return signature;
    },
  };
}
