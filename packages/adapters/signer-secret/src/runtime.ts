import type {
  CreateContext,
  PublicKeyTokenSigner,
} from "@moriyoshi/errtraq-core";
import { create as createSigner } from "./index.js";
import { SIGNER_SECRET_BINDING, stackConfigSchema } from "./stack.js";

/**
 * The deployed form. The binding holds the key text itself (`secretDelivery: "value"`: a Workers
 * secret) or the identifier of the secret that does, read once through the platform's secret source.
 */
export async function create(
  context: CreateContext<unknown, Record<string, unknown>>,
): Promise<PublicKeyTokenSigner> {
  const config = stackConfigSchema.parse(context.config);
  const bound = context.bindings[SIGNER_SECRET_BINDING];
  if (typeof bound !== "string" || !bound)
    throw new Error("Missing the signing key binding");
  if (config.secretDelivery === "value")
    return createSigner({}, { jwk: bound });
  if (!context.secretSource)
    throw new Error("The signer needs a secret source");
  return createSigner(
    { secretId: bound },
    { secretSource: context.secretSource },
  );
}
