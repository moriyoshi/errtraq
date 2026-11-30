import {
  type AdapterSelection,
  env,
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

/** Settings of a key that already exists: nothing is provisioned, so no module input is configurable. */
export const existingConfigSchema = z.strictObject({
  region: stackConfigSchema.shape.region,
  endpoint: stackConfigSchema.shape.endpoint,
  requestTimeoutMs: stackConfigSchema.shape.requestTimeoutMs,
  overallTimeoutMs: stackConfigSchema.shape.overallTimeoutMs,
});
export type ExistingConfig = z.input<typeof existingConfigSchema>;

/**
 * No Terraform module: the key (`ECC_NIST_P256`, `SIGN_VERIFY`) exists already and the operator
 * grants `kms:Sign` and `kms:GetPublicKey` on it to the issuer's identity (an IRSA role, an EKS Pod
 * Identity association) outside this stack. The stack cannot derive that grant, and the API's
 * `jwks` is the operator's to supply (`errtraq keys public --signer aws-kms:<key ARN>`).
 */
export const existingInfra: InfraDescriptor<ExistingConfig> = {
  module: {
    provider: "local",
    component: "signer-aws-kms-existing",
    outputs: {},
  },
  inputs: () => ({}),
  resources: { primary: "external" },
  capabilities: { sign: { primary: null } },
  bindings: [],
};

/**
 * The signer selection of a stack whose platform has no Terraform for the key (Kubernetes): an
 * existing KMS key, signed with the pod's own credentials (static keys, EKS Pod Identity or IRSA,
 * through `./runtime-node`). The key's ARN is not in the stack (it is an account id): it is the
 * key `ERRTRAQ_SIGNER_KEY_ID` of the Secret the operator creates, delivered to the issuer pod only.
 * It is declared as a secret binding because that is how a platform whose grants are not IAM policy
 * documents expresses "only this role holds it"; the value itself is not sensitive. The platform
 * does not promise cloud credentials, so a pod without them fails at start-up.
 */
export function existingAwsKmsSigner(
  config: ExistingConfig = {},
): AdapterSelection<ExistingConfig> {
  return {
    manifest: {
      ...manifest,
      configSchema: existingConfigSchema,
      requires: [],
      adapterAuthorization: "secret-binding",
      capabilities: {
        authorizationScope:
          "One KMS key id, delivered to the issuer only; the grant on the key is the operator's (IRSA, Pod Identity).",
      },
    },
    infra: {
      ...existingInfra,
      bindings: [
        {
          name: SIGNER_KEY_BINDING,
          kind: "secret",
          purpose: "primary",
          value: env(SIGNER_KEY_BINDING),
          secretDelivery: "value",
        },
      ],
    },
    config: existingConfigSchema.parse(config),
    runtimeModule: "@moriyoshi/errtraq-signer-aws-kms/runtime-node",
    existing: {},
  };
}
