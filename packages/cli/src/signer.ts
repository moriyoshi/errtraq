import type { PublicKeyTokenSigner } from "@moriyoshi/errtraq-core";
import { create as createAwsKmsSigner } from "@moriyoshi/errtraq-signer-aws-kms";
import { create as createGcpKmsSigner } from "@moriyoshi/errtraq-signer-gcp-kms";
import {
  type OperatorAwsOptions,
  resolveOperatorAwsEnvironment,
} from "./aws-credentials.js";
import {
  type OperatorGcpOptions,
  resolveOperatorGcpCredentials,
} from "./gcp-credentials.js";

export const SIGNER_USAGE =
  "--signer aws-kms:<key ARN> | gcp-kms:<key version name>";

export interface OpenSignerOptions {
  aws?: OperatorAwsOptions;
  gcp?: OperatorGcpOptions;
  /** Replaces the network, for tests. */
  fetch?: typeof fetch;
}

/**
 * Open the operator's KMS signer from a `--signer` value: `aws-kms:<key ARN>` or
 * `gcp-kms:projects/.../cryptoKeyVersions/<n>`. The calls are made with the operator's own cloud
 * credentials, resolved exactly as for the other operator commands (AWS profile chain and
 * `AWS_*`; Google application default credentials). The private key stays in the KMS.
 */
export async function openSigner(
  spec: string,
  environment: Readonly<Record<string, string | undefined>>,
  options: OpenSignerOptions = {},
): Promise<PublicKeyTokenSigner> {
  const colon = spec.indexOf(":");
  const kind = colon < 0 ? "" : spec.slice(0, colon);
  const key = colon < 0 ? "" : spec.slice(colon + 1);
  if (!key || (kind !== "aws-kms" && kind !== "gcp-kms"))
    throw new Error(`Invalid --signer value; use ${SIGNER_USAGE}`);
  if (kind === "aws-kms") {
    const resolved = await resolveOperatorAwsEnvironment(environment, {
      required: true,
      ...options.aws,
    });
    return createAwsKmsSigner(
      { keyId: key },
      { environment: resolved, fetch: options.fetch },
    );
  }
  const credentials = await resolveOperatorGcpCredentials(environment, {
    fetch: options.fetch,
    ...options.gcp,
  });
  return createGcpKmsSigner(
    { keyVersion: key },
    { tokens: credentials.tokens, fetch: options.fetch },
  );
}
