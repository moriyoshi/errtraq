import {
  type AdapterSelection,
  type Binding,
  type EnvRef,
  type InfraDescriptor,
  isEnvRef,
  isVariableRef,
  type TokenSignerManifest,
  type VariableRef,
} from "@moriyoshi/errtraq-core";
import { z } from "zod";

/** The secret binding that carries the signing key (or the identifier of its secret) to the issuer. */
export const SIGNER_SECRET_BINDING = "ERRTRAQ_SIGNER_JWK";

/** Stack-level settings: how the binding is delivered (the selection factory sets it). */
export const stackConfigSchema = z.strictObject({
  secretDelivery: z.enum(["identifier", "value"]).default("identifier"),
});
export type StackConfig = z.input<typeof stackConfigSchema>;

export const manifest: TokenSignerManifest<StackConfig> = {
  id: "signer-secret",
  kind: "signer",
  configSchema: stackConfigSchema,
  capabilities: {},
  runtimes: ["node", "workers"],
  requires: [],
};

/**
 * No Terraform module: the key is an operator-supplied secret (a Worker secret, a Secrets Manager
 * or Secret Manager secret), so the selection carries `existing: {}` as `kv-redis` does, and the
 * one secret binding is delivered to the issuer function only (the requirement row of the `issuer`
 * role is the only one that names the `signer` kind). This is the weakest custody: the issuing
 * process can read the key, and a leak is permanent until the key is rotated.
 */
export const infra: InfraDescriptor<StackConfig> = {
  module: { provider: "local", component: "signer-secret", outputs: {} },
  inputs: () => ({}),
  resources: { primary: "external" },
  capabilities: { sign: { primary: null } },
  bindings: [],
};

/**
 * The signer selection of a stack on a platform without KMS (Cloudflare Workers), or of a stack
 * that keeps the key as a secret. `secret` is a variable reference (the identifier of a secret the
 * platform's secret source reads, granted to the issuer function only) or a runtime environment
 * reference (a platform that delivers values, like a Workers `secret_text` set outside Terraform).
 */
export function secretSigner(options: {
  secret: VariableRef | EnvRef;
}): AdapterSelection<StackConfig> {
  const { secret } = options;
  if (
    !isVariableRef(secret) &&
    !(isEnvRef(secret) && secret.phase === "runtime")
  )
    throw new Error(
      "The signer secret must be a variable or a runtime env reference",
    );
  const delivery = isEnvRef(secret) ? "value" : "identifier";
  const binding: Binding = {
    name: SIGNER_SECRET_BINDING,
    kind: "secret",
    purpose: "primary",
    value: secret,
    ...(delivery === "value" ? { secretDelivery: "value" as const } : {}),
  };
  return {
    manifest: {
      ...manifest,
      adapterAuthorization: "secret-binding",
      capabilities: {
        authorizationScope:
          "One secret holding the signing key; delivered to the issuer function only.",
      },
    },
    infra: { ...infra, bindings: [binding] },
    runtimeModule: "@moriyoshi/errtraq-signer-secret/runtime",
    config: { secretDelivery: delivery },
    existing: {},
  };
}
