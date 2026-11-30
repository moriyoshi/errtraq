import { readFile } from "node:fs/promises";
import {
  type CredentialSources,
  credentialProvider,
  type ProvidedCredentials,
} from "@moriyoshi/errtraq-aws-signing";
import type { DeployedPlan } from "@moriyoshi/errtraq-core/runtime";

type Environment = Readonly<Record<string, string | undefined>>;

/**
 * The AWS region the archive's calls are made in: the catalog's SigV4 region or the engine's S3
 * region from the plan, else the pod's `AWS_REGION`. A pod that has none cannot sign a request or
 * exchange a web identity token, so the absence is an error at start, not a guess.
 */
export function archiveRegion(
  plan: Pick<DeployedPlan, "selections">,
  environment: Environment,
): string {
  const config = plan.selections.find((item) => item.id === "archive-iceberg")
    ?.config as
    | {
        catalog?: { auth?: { type?: string; region?: string } };
        engine?: { s3?: { region?: string } };
      }
    | undefined;
  const region =
    (config?.catalog?.auth?.type === "sigv4"
      ? config.catalog.auth.region
      : undefined) ??
    config?.engine?.s3?.region ??
    environment.AWS_REGION ??
    environment.AWS_DEFAULT_REGION;
  if (!region)
    throw new Error(
      "The archive needs an AWS region: set it in the catalog's sigv4 auth or engine.s3.region, or workloadIdentity.<workload>.region in the chart values",
    );
  return region;
}

/**
 * The credentials of the archive workload (K-D6): the pod's workload identity and nothing else.
 * EKS Pod Identity (the credential agent) and IRSA or the chart's generic web identity token
 * (`AssumeRoleWithWebIdentity`) are followed; temporary credentials are renewed five minutes
 * before they expire and carry their expiry, so the DuckDB engine renews its S3 secret ahead of
 * it. Static keys in the environment are refused instead of used: a pod that has them was
 * misconfigured, and silently preferring them would defeat the point of K-D6.
 */
export function createArchiveCredentials(options: {
  plan: Pick<DeployedPlan, "selections">;
  environment: Environment;
  sources?: Partial<CredentialSources>;
}): () => Promise<ProvidedCredentials> {
  const { environment } = options;
  const region = archiveRegion(options.plan, environment);
  const provider = credentialProvider(
    {
      environment: {
        ...environment,
        // Never read: the static branch of the chain is closed below.
        AWS_ACCESS_KEY_ID: undefined,
        AWS_SECRET_ACCESS_KEY: undefined,
        AWS_SESSION_TOKEN: undefined,
      },
      readFile: (path) => readFile(path, "utf8"),
      roleSessionName: "errtraq-archive",
      ...options.sources,
    },
    region,
  );
  return async () => {
    if (environment.AWS_ACCESS_KEY_ID || environment.AWS_SECRET_ACCESS_KEY)
      throw new Error(
        "The archive workload has static AWS credentials in its environment; Kubernetes archive workloads use a workload identity only (K-D6)",
      );
    return provider();
  };
}
