import {
  type AdapterSelection,
  type InfraDescriptor,
  out,
  stackValue,
  type TokenSignerManifest,
} from "@moriyoshi/errtraq-core";
import { z } from "zod";

/** The environment binding that carries the key's ARN from the module output to the issuer function. */
export const SIGNER_KEY_BINDING = "ERRTRAQ_SIGNER_KEY_ID";

/**
 * Stack-level settings. The key itself is provisioned by the module and reaches the issuer function
 * as a binding, so there is no `keyId` here (the `create(config, bindings)` form takes one).
 */
export const stackConfigSchema = z.strictObject({
  region: z
    .string()
    .regex(/^[a-z]{2}(?:-[a-z]+)+-\d$/)
    .optional(),
  endpoint: z.url().optional(),
  requestTimeoutMs: z.number().int().min(1).max(300000).optional(),
  overallTimeoutMs: z.number().int().min(1).max(300000).optional(),
  /** Days KMS waits before deleting a key scheduled for deletion (7 to 30). */
  deletionWindowDays: z.number().int().min(7).max(30).optional(),
});
export type StackConfig = z.input<typeof stackConfigSchema>;

export const manifest: TokenSignerManifest<StackConfig> = {
  id: "signer-aws-kms",
  kind: "signer",
  configSchema: stackConfigSchema,
  capabilities: {},
  runtimes: ["node", "workers"],
  requires: ["aws-credentials"],
};

/**
 * HCL module contract (`infra/modules/aws/kms-signing-key`): one `ECC_NIST_P256` signing key whose
 * private half never leaves KMS. The `sign` policy is `kms:Sign` and `kms:GetPublicKey` on that one
 * key and goes to the issuer function only; `public_jwks` is the key set for the API's `errtraq`
 * issuer entry (design 7.2), computed in Terraform from the key's public half.
 */
export const infra: InfraDescriptor<StackConfig> = {
  module: {
    provider: "aws",
    component: "kms-signing-key",
    outputs: {
      key_arn: "string",
      public_key: "string",
      public_jwks: "json",
      policies: { map: { map: "json-document" } },
    },
  },
  inputs: (config) => ({
    name: stackValue("name"),
    tags: stackValue("tags"),
    ...(config.deletionWindowDays === undefined
      ? {}
      : { deletion_window_in_days: config.deletionWindowDays }),
  }),
  resources: { primary: out("key_arn") },
  capabilities: { sign: { primary: out("policies", "sign", "primary") } },
  bindings: [
    {
      name: SIGNER_KEY_BINDING,
      kind: "env",
      purpose: "primary",
      value: out("key_arn"),
    },
  ],
};

/** The signer selection of an AWS stack: a KMS key created by the stack, used by the issuer role only. */
export function awsKmsSigner(
  config: StackConfig = {},
): AdapterSelection<StackConfig> {
  return {
    manifest,
    infra,
    config,
    runtimeModule: "@moriyoshi/errtraq-signer-aws-kms/runtime",
  };
}
