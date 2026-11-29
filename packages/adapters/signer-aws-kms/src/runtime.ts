import type {
  CreateContext,
  PublicKeyTokenSigner,
} from "@moriyoshi/errtraq-core";
import { create as createSigner } from "./index.js";
import { SIGNER_KEY_BINDING, type StackConfig } from "./stack.js";

/**
 * The deployed form: the key ARN arrives as the `ERRTRAQ_SIGNER_KEY_ID` binding of the issuer
 * function (the module output), the credentials from the function's environment.
 */
export async function create({
  config,
  bindings,
  environment = {},
}: CreateContext<
  StackConfig,
  Record<string, unknown>
>): Promise<PublicKeyTokenSigner> {
  const keyId = bindings[SIGNER_KEY_BINDING];
  if (typeof keyId !== "string" || !keyId)
    throw new Error("Missing the signing key binding");
  return createSigner(
    {
      keyId,
      ...(config.region === undefined ? {} : { region: config.region }),
      ...(config.endpoint === undefined ? {} : { endpoint: config.endpoint }),
      ...(config.requestTimeoutMs === undefined
        ? {}
        : { requestTimeoutMs: config.requestTimeoutMs }),
      ...(config.overallTimeoutMs === undefined
        ? {}
        : { overallTimeoutMs: config.overallTimeoutMs }),
    },
    { environment },
  );
}
