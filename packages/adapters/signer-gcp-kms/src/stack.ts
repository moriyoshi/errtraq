import {
  type AdapterSelection,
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
