import {
  type CredentialSources,
  credentialProvider as sharedCredentialProvider,
} from "@moriyoshi/errtraq-aws-signing";

export {
  CREDENTIAL_REFRESH_MARGIN_SEC,
  type CredentialSources,
} from "@moriyoshi/errtraq-aws-signing";

/**
 * The credential chain of a pod (static keys, EKS Pod Identity, IRSA), shared with the archive
 * adapter's host in `@moriyoshi/errtraq-aws-signing`; only the STS session name differs.
 */
export function credentialProvider(
  sources: CredentialSources,
  region: string,
): ReturnType<typeof sharedCredentialProvider> {
  return sharedCredentialProvider(
    { roleSessionName: "errtraq-token-issuer", ...sources },
    region,
  );
}
