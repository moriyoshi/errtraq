import {
  base64ToBytes,
  bytesToBase64,
  derToJoseSignature,
  type ErrtraqPublicJwk,
  type PublicKeyTokenSigner,
  pemToDer,
  publicJwkFromSpki,
  type TokenSignerManifest,
  verifyEs256Signature,
} from "@moriyoshi/errtraq-core";
import {
  createCredentials,
  GcpAuthError,
  type TokenSource,
} from "@moriyoshi/errtraq-gcp-auth";
import { z } from "zod";

export const DEFAULT_ENDPOINT = "https://cloudkms.googleapis.com";
const KEY_VERSION =
  /^projects\/[^/]+\/locations\/[a-z0-9-]+\/keyRings\/[a-zA-Z0-9_-]{1,63}\/cryptoKeys\/[a-zA-Z0-9_-]{1,63}\/cryptoKeyVersions\/[0-9]+$/;
const MAX_ATTEMPTS = 3;

export const configSchema = z.strictObject({
  /** `projects/<p>/locations/<l>/keyRings/<r>/cryptoKeys/<k>/cryptoKeyVersions/<n>`: a version, never a bare key. */
  keyVersion: z.string().regex(KEY_VERSION),
  /** Emulator or private endpoint override. */
  endpoint: z.url().optional(),
  requestTimeoutMs: z.number().int().min(1).max(300000).optional(),
});
export type Config = z.input<typeof configSchema>;
export interface Bindings {
  /** Defaults to the metadata server of the host (Cloud Run, GCE). */
  tokens?: TokenSource;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
}

// TODO(TI-c): export an `infra` descriptor over infra/modules/google/kms-signing-key once `signer` is a
// stack selection (grant: roles/cloudkms.signerVerifier on that one key, to the issuer service account only).
export const manifest: TokenSignerManifest<Config> = {
  id: "signer-gcp-kms",
  kind: "signer",
  configSchema,
  runtimes: ["node", "workers"],
};

/**
 * An ES256 signer over a Cloud KMS `EC_SIGN_P256_SHA256` key version. `asymmetricSign` takes the
 * SHA-256 digest of the JWS signing input, so the message never leaves the process; the DER
 * signature is converted to the raw JOSE form and checked against the public key (`getPublicKey`,
 * read at creation) before it is returned.
 */
export async function create(
  config: Config,
  bindings: Bindings = {},
): Promise<PublicKeyTokenSigner> {
  const parsed = configSchema.parse(config);
  const endpoint = (parsed.endpoint ?? DEFAULT_ENDPOINT).replace(/\/+$/, "");
  const fetcher = bindings.fetch ?? fetch;
  const sleep =
    bindings.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const tokens =
    bindings.tokens ??
    createCredentials({ mode: "metadata" }, { fetch: bindings.fetch }).tokens;
  async function call(
    method: "GET" | "POST",
    path: string,
    body?: unknown,
  ): Promise<Record<string, unknown>> {
    for (let attempt = 1; ; attempt++) {
      let response: Response;
      try {
        response = await fetcher(`${endpoint}/v1/${parsed.keyVersion}${path}`, {
          method,
          headers: {
            authorization: `Bearer ${await tokens.getAccessToken()}`,
            ...(body ? { "content-type": "application/json" } : {}),
          },
          ...(body ? { body: JSON.stringify(body) } : {}),
          redirect: "manual",
          signal: AbortSignal.timeout(parsed.requestTimeoutMs ?? 10_000),
        });
      } catch (error) {
        if (error instanceof GcpAuthError) throw error;
        if (attempt < MAX_ATTEMPTS) {
          await sleep(100 * 2 ** attempt);
          continue;
        }
        throw new GcpAuthError("Cloud KMS is unreachable", "unavailable");
      }
      if (response.ok) {
        const data = (await response.json().catch(() => null)) as unknown;
        if (!data || typeof data !== "object" || Array.isArray(data))
          throw new GcpAuthError(
            "Malformed Cloud KMS response",
            "bad_response",
          );
        return data as Record<string, unknown>;
      }
      await response.body?.cancel();
      const transient = [429, 500, 502, 503, 504].includes(response.status);
      if (transient && attempt < MAX_ATTEMPTS) {
        await sleep(100 * 2 ** attempt);
        continue;
      }
      throw new GcpAuthError(
        `Cloud KMS request failed (${response.status})`,
        transient ? "unavailable" : "denied",
        response.status,
      );
    }
  }

  const described = await call("GET", "/publicKey");
  if (
    described.algorithm !== "EC_SIGN_P256_SHA256" ||
    typeof described.pem !== "string"
  )
    throw new Error("The Cloud KMS key version must be EC_SIGN_P256_SHA256");
  const publicJwk: ErrtraqPublicJwk = await publicJwkFromSpki(
    pemToDer(described.pem),
  );
  return {
    kid: publicJwk.kid,
    alg: "ES256",
    publicJwk,
    async sign(signingInput) {
      const digest = new Uint8Array(
        await crypto.subtle.digest("SHA-256", new Uint8Array(signingInput)),
      );
      const result = await call("POST", ":asymmetricSign", {
        digest: { sha256: bytesToBase64(digest) },
      });
      if (typeof result.signature !== "string")
        throw new GcpAuthError("Malformed Cloud KMS response", "bad_response");
      const signature = derToJoseSignature(base64ToBytes(result.signature));
      if (!(await verifyEs256Signature(publicJwk, signingInput, signature)))
        throw new Error("Cloud KMS returned a signature that does not verify");
      return signature;
    },
  };
}
