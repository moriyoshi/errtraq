import type {
  CreateContext,
  PublicKeyTokenSigner,
} from "@moriyoshi/errtraq-core";
import { create as createSigner } from "./index.js";
import { SIGNER_KEY_BINDING, type StackConfig } from "./stack.js";

/**
 * The deployed form: the key version's resource name arrives as the `ERRTRAQ_SIGNER_KEY_VERSION`
 * binding of the issuer service; the access token comes from the metadata server.
 */
export async function create({
  config,
  bindings,
}: CreateContext<
  StackConfig,
  Record<string, unknown>
>): Promise<PublicKeyTokenSigner> {
  const keyVersion = bindings[SIGNER_KEY_BINDING];
  if (typeof keyVersion !== "string" || !keyVersion)
    throw new Error("Missing the signing key binding");
  return createSigner({
    keyVersion,
    ...(config.endpoint === undefined ? {} : { endpoint: config.endpoint }),
    ...(config.requestTimeoutMs === undefined
      ? {}
      : { requestTimeoutMs: config.requestTimeoutMs }),
  });
}
