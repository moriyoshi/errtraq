import { AwsRequestError, awsRequest } from "@moriyoshi/errtraq-aws-signing";
import type { BootstrapVault } from "@moriyoshi/errtraq-core/runtime";
import { createSecretsManagerSource, SecretReadError } from "./secrets.js";

/**
 * Secrets Manager create-or-read for the bootstrap secret. The winner of CreateSecret writes the
 * DSN and first token; every other caller reads that value, so concurrent bootstraps converge.
 * Shared by the operator CLI and the deployed bootstrap function.
 *
 * `replace` is a true compare-and-swap on the secret's version id: the new value is put under a
 * private staging label, then `AWSCURRENT` is moved to it with `RemoveFromVersionId` set to the
 * version that held the expected value, which Secrets Manager refuses once another writer moved
 * the label. Needs `secretsmanager:PutSecretValue` and `secretsmanager:UpdateSecretVersionStage`.
 */
export function awsBootstrapVault(
  environment: Readonly<Record<string, string | undefined>>,
  fetcher?: typeof fetch,
): BootstrapVault {
  const region = environment.AWS_REGION ?? environment.AWS_DEFAULT_REGION;
  if (!region) throw new Error("Missing AWS region");
  const source = createSecretsManagerSource({
    environment,
    fetch: fetcher,
    ttlMs: 0,
  });
  const request = async (
    action: string,
    input: Record<string, unknown>,
  ): Promise<Record<string, unknown>> => {
    try {
      const response = await awsRequest({
        service: "secretsmanager",
        region,
        url: `https://secretsmanager.${region}.${region.startsWith("cn-") ? "amazonaws.com.cn" : "amazonaws.com"}/`,
        method: "POST",
        protocol: "json",
        headers: {
          "content-type": "application/x-amz-json-1.1",
          "x-amz-target": `secretsmanager.${action}`,
        },
        body: JSON.stringify(input),
        credentials: () => ({
          accessKeyId: environment.AWS_ACCESS_KEY_ID ?? "",
          secretAccessKey: environment.AWS_SECRET_ACCESS_KEY ?? "",
          sessionToken: environment.AWS_SESSION_TOKEN,
        }),
        fetch: fetcher,
      });
      const value: unknown = await response.json();
      if (!value || typeof value !== "object" || Array.isArray(value))
        throw new Error();
      return value as Record<string, unknown>;
    } catch (error) {
      if (
        error instanceof AwsRequestError &&
        (error.code === "ResourceExistsException" ||
          error.code === "ResourceNotFoundException" ||
          // A stage move whose precondition no longer holds (replace) answers with one of these.
          error.code === "InvalidParameterException" ||
          error.code === "InvalidRequestException")
      )
        throw error;
      throw new Error("Secrets Manager bootstrap operation failed");
    }
  };
  return {
    async claim(name, candidate) {
      try {
        const created = await request("CreateSecret", {
          Name: name,
          SecretString: candidate,
          ClientRequestToken: crypto.randomUUID(),
        });
        if (typeof created.ARN !== "string")
          throw new Error("Invalid secret ARN");
        return { identifier: created.ARN, value: candidate, created: true };
      } catch (error) {
        if (
          !(error instanceof AwsRequestError) ||
          error.code !== "ResourceExistsException"
        )
          throw new Error("Unable to create bootstrap secret");
      }
      for (let attempt = 0; attempt < 8; attempt++) {
        try {
          const description = await request("DescribeSecret", {
            SecretId: name,
          });
          if (typeof description.ARN !== "string")
            throw new Error("Invalid secret ARN");
          return {
            identifier: description.ARN,
            value: await source.read(description.ARN),
          };
        } catch (error) {
          const missing =
            error instanceof AwsRequestError
              ? error.code === "ResourceNotFoundException"
              : error instanceof SecretReadError &&
                error.providerCode === "ResourceNotFoundException";
          if (!missing || attempt === 7)
            throw new Error("Unable to read bootstrap secret");
          await new Promise((resolve) =>
            setTimeout(
              resolve,
              Math.random() * Math.min(500, 25 * 2 ** attempt),
            ),
          );
        }
      }
      throw new Error("Unable to read bootstrap secret");
    },
    async replace(name, expected, candidate) {
      const current = async () => {
        try {
          const got = await request("GetSecretValue", { SecretId: name });
          if (
            typeof got.ARN !== "string" ||
            typeof got.VersionId !== "string" ||
            typeof got.SecretString !== "string"
          )
            throw new Error();
          return {
            arn: got.ARN,
            versionId: got.VersionId,
            value: got.SecretString,
          };
        } catch {
          throw new Error("Unable to read bootstrap secret");
        }
      };
      const old = await current();
      if (old.value !== expected)
        return { identifier: old.arn, value: old.value, replaced: false };
      const stage = `errtraq-pending-${crypto.randomUUID()}`;
      let versionId: unknown;
      try {
        versionId = (
          await request("PutSecretValue", {
            SecretId: name,
            SecretString: candidate,
            ClientRequestToken: crypto.randomUUID(),
            VersionStages: [stage],
          })
        ).VersionId;
        if (typeof versionId !== "string") throw new Error();
      } catch {
        throw new Error("Unable to replace bootstrap secret");
      }
      const dropStage = async () => {
        try {
          await request("UpdateSecretVersionStage", {
            SecretId: name,
            VersionStage: stage,
            RemoveFromVersionId: versionId,
          });
        } catch {
          // An unreferenced staging label is harmless; the version is deprecated by AWS.
        }
      };
      try {
        await request("UpdateSecretVersionStage", {
          SecretId: name,
          VersionStage: "AWSCURRENT",
          MoveToVersionId: versionId,
          RemoveFromVersionId: old.versionId,
        });
      } catch (error) {
        await dropStage();
        // The precondition fails when another writer moved AWSCURRENT first: report its document.
        const now = await current();
        if (error instanceof AwsRequestError && now.versionId !== old.versionId)
          return { identifier: now.arn, value: now.value, replaced: false };
        throw new Error("Unable to replace bootstrap secret");
      }
      await dropStage();
      return { identifier: old.arn, value: candidate, replaced: true };
    },
  };
}
