import {
  type AdapterSelection,
  env,
  type InfraDescriptor,
  out,
  stackValue,
  type TokenSignerManifest,
} from "@moriyoshi/errtraq-core";
import { z } from "zod";

/** The environment binding that carries the key version's resource name to the issuer service. */
export const SIGNER_KEY_BINDING = "ERRTRAQ_SIGNER_KEY_VERSION";

/**
 * Stack-level settings. The key is provisioned by the module and reaches the issuer service as a
 * binding, so there is no `keyVersion` here (the `create(config, bindings)` form takes one).
 */
export const stackConfigSchema = z.strictObject({
  /** The project that owns the key ring. Required and never defaulted. */
  projectId: z.string().regex(/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/),
  /** Key ring location: a region or multi-region. Required and never defaulted. */
  location: z.string().regex(/^[a-z]+(-[a-z]+[0-9]+)?$/),
  protectionLevel: z.enum(["SOFTWARE", "HSM"]).optional(),
  /** Seconds with an `s` suffix, at least 86400s; fixed when the key is created. */
  destroyScheduledDuration: z
    .string()
    .regex(/^[0-9]+s$/)
    .optional(),
  endpoint: z.url().optional(),
  requestTimeoutMs: z.number().int().min(1).max(300000).optional(),
});
export type StackConfig = z.input<typeof stackConfigSchema>;

export const manifest: TokenSignerManifest<StackConfig> = {
  id: "signer-gcp-kms",
  kind: "signer",
  configSchema: stackConfigSchema,
  capabilities: {},
  runtimes: ["node", "workers"],
  requires: ["ambient-credentials"],
};

/**
 * HCL module contract (`infra/modules/google/kms-signing-key`): a key ring and one
 * `EC_SIGN_P256_SHA256` key. The `sign` binding is `roles/cloudkms.signerVerifier` on that one key
 * and is bound to the issuer service account only (a `cryptoKeys` resource form that
 * `cloud-run-app` applies); `public_jwks` is the key set for the API's `errtraq` issuer entry.
 */
export const infra: InfraDescriptor<StackConfig> = {
  module: {
    provider: "google",
    component: "kms-signing-key",
    outputs: {
      key_version: "string",
      public_key: "string",
      public_jwks: "json",
      policies: { map: { map: "json-document" } },
    },
  },
  inputs: (config) => ({
    project_id: config.projectId,
    location: config.location,
    name: stackValue("name"),
    labels: stackValue("tags"),
    ...(config.protectionLevel === undefined
      ? {}
      : { protection_level: config.protectionLevel }),
    ...(config.destroyScheduledDuration === undefined
      ? {}
      : { destroy_scheduled_duration: config.destroyScheduledDuration }),
  }),
  resources: { primary: out("key_version") },
  capabilities: { sign: { primary: out("policies", "sign", "primary") } },
  bindings: [
    {
      name: SIGNER_KEY_BINDING,
      kind: "env",
      purpose: "primary",
      value: out("key_version"),
    },
  ],
};

/** The signer selection of a GCP stack: a Cloud KMS key created by the stack, used by the issuer role only. */
export function gcpKmsSigner(
  config: StackConfig,
): AdapterSelection<StackConfig> {
  return {
    manifest,
    infra,
    config,
    runtimeModule: "@moriyoshi/errtraq-signer-gcp-kms/runtime",
  };
}

/** Settings of a key that already exists: nothing is provisioned, so no module input is configurable. */
export const existingConfigSchema = z.strictObject({
  endpoint: stackConfigSchema.shape.endpoint,
  requestTimeoutMs: stackConfigSchema.shape.requestTimeoutMs,
});
export type ExistingConfig = z.input<typeof existingConfigSchema>;

/**
 * No Terraform module: the key version (`EC_SIGN_P256_SHA256`) exists already and the operator
 * grants `roles/cloudkms.signerVerifier` on that key to the issuer's identity (GKE Workload
 * Identity: the Kubernetes ServiceAccount, or the Google service account it impersonates) outside
 * this stack. The API's `jwks` is the operator's to supply
 * (`errtraq keys public --signer gcp-kms:<key version>`).
 */
export const existingInfra: InfraDescriptor<ExistingConfig> = {
  module: {
    provider: "local",
    component: "signer-gcp-kms-existing",
    outputs: {},
  },
  inputs: () => ({}),
  resources: { primary: "external" },
  capabilities: { sign: { primary: null } },
  bindings: [],
};

/**
 * The signer selection of a stack whose platform has no Terraform for the key (Kubernetes): an
 * existing Cloud KMS key version, signed with the access token the metadata server gives the pod
 * (GKE Workload Identity). The key version's name is not in the stack (it carries the project): it
 * is the key `ERRTRAQ_SIGNER_KEY_VERSION` of the Secret the operator creates, delivered to the
 * issuer pod only. It is declared as a secret binding because that is how a platform whose grants
 * are not IAM policy documents expresses "only this role holds it"; the value is not sensitive. A
 * pod without ambient credentials fails at start-up.
 */
export function existingGcpKmsSigner(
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
          "One KMS key version name, delivered to the issuer only; the grant on the key is the operator's (Workload Identity).",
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
    runtimeModule: "@moriyoshi/errtraq-signer-gcp-kms/runtime",
    existing: {},
  };
}
