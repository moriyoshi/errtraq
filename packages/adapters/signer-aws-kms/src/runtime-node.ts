import { readFile } from "node:fs/promises";
import type {
  CreateContext,
  PublicKeyTokenSigner,
} from "@moriyoshi/errtraq-core";
import { credentialProvider } from "./credentials.js";
import { create as createSigner } from "./index.js";
import { SIGNER_KEY_BINDING, type StackConfig } from "./stack.js";

/**
 * The deployed form on a Node host that gives the pod cloud credentials without static keys (a
 * Kubernetes pod with EKS Pod Identity or IRSA). The key id arrives as the `ERRTRAQ_SIGNER_KEY_ID`
 * binding; the credentials come from static keys when set, else the container credential agent,
 * else a web identity token (see `credentialProvider`). Workers and function platforms keep
 * `./runtime`, which imports nothing from `node:*`.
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
  const arnRegion = /^arn:aws[a-z-]*:kms:([a-z0-9-]+):/.exec(keyId)?.[1];
  const region =
    arnRegion ??
    config.region ??
    environment.AWS_REGION ??
    environment.AWS_DEFAULT_REGION;
  if (!region) throw new Error("signer-aws-kms needs a key ARN or a region");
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
    {
      environment,
      credentials: credentialProvider(
        { environment, readFile: (path) => readFile(path, "utf8") },
        region,
      ),
    },
  );
}
