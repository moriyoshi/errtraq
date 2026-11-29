import {
  createJwkTokenSigner,
  type ErrtraqPublicJwk,
  type PublicKeyTokenSigner,
  parseErrtraqPrivateJwk,
  publicJwksOf,
  type SecretSource,
  type TokenSignerManifest,
  verifyEs256Signature,
} from "@moriyoshi/errtraq-core";
import { z } from "zod";

export const configSchema = z.strictObject({
  /**
   * The `SecretSource` identifier holding the ES256 private JWK (a Secrets Manager or Secret Manager
   * name, a Worker secret binding). Omit it when the key text is handed in as `bindings.jwk`
   * (a file the CLI or the standalone platform read).
   */
  secretId: z.string().min(1).optional(),
});
export type Config = z.input<typeof configSchema>;
export interface Bindings {
  secretSource?: Pick<SecretSource, "read">;
  /** The private JWK as JSON text, for a file source. Never logged. */
  jwk?: string;
}

// TODO(TI-c): export an `infra` descriptor once `signer` is a stack selection; this adapter has no
// infrastructure of its own (the Worker secret and the key file are delivered by the platform).
export const manifest: TokenSignerManifest<Config> = {
  id: "signer-secret",
  kind: "signer",
  configSchema,
  runtimes: ["node", "workers"],
};

/**
 * An ES256 signer over a private JWK held as a secret or a file. This is the weakest custody (the
 * key is readable by the process); KMS adapters are preferred where the platform has one. The
 * messages never contain key material.
 */
export async function create(
  config: Config,
  bindings: Bindings = {},
): Promise<PublicKeyTokenSigner> {
  const parsed = configSchema.parse(config);
  let text = bindings.jwk;
  if (text === undefined) {
    if (!parsed.secretId || !bindings.secretSource)
      throw new Error(
        "signer-secret needs a secretId with a secret source, or the key text as bindings.jwk",
      );
    text = await bindings.secretSource.read(parsed.secretId);
  } else if (parsed.secretId)
    throw new Error("signer-secret takes either secretId or bindings.jwk");
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error("The signing key is not valid JSON");
  }
  const privateJwk = parseErrtraqPrivateJwk(value);
  const publicJwk: ErrtraqPublicJwk = publicJwksOf(privateJwk).keys[0];
  const signer = await createJwkTokenSigner(privateJwk);
  // A JWK whose x and y do not belong to d would publish a key that cannot verify the tokens.
  const probe = new TextEncoder().encode("probe");
  if (!(await verifyEs256Signature(publicJwk, probe, await signer.sign(probe))))
    throw new Error("The signing key's public and private halves do not match");
  return {
    kid: signer.kid,
    alg: "ES256",
    sign: (i) => signer.sign(i),
    publicJwk,
  };
}
