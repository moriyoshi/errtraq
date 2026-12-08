import { AwsRequestError, awsRequest } from "@moriyoshi/errtraq-aws-signing";

const FUNCTION_NAME = /^[A-Za-z0-9_-]{1,64}$/;

/** Reads one deployed function's environment variables. */
export type LambdaEnvironmentReader = (
  functionName: string,
) => Promise<Record<string, string>>;

/**
 * `lambda:GetFunctionConfiguration` with the operator's credentials. Only the environment map is
 * kept; provider error text is never shown, only its code and status.
 */
export function lambdaEnvironmentReader(
  environment: Readonly<Record<string, string | undefined>>,
  fetcher?: typeof fetch,
): LambdaEnvironmentReader {
  return async (functionName) => {
    if (!FUNCTION_NAME.test(functionName))
      throw new Error("Invalid Lambda function name");
    const region = environment.AWS_REGION ?? environment.AWS_DEFAULT_REGION;
    if (!region || !/^[a-z]{2}(-[a-z0-9]+)+-[0-9]+$/.test(region))
      throw new Error("Missing or invalid AWS region");
    let response: Response;
    try {
      response = await awsRequest({
        service: "lambda",
        region,
        url: `https://lambda.${region}.${region.startsWith("cn-") ? "amazonaws.com.cn" : "amazonaws.com"}/2015-03-31/functions/${functionName}/configuration`,
        method: "GET",
        protocol: "json",
        credentials: () => ({
          accessKeyId: environment.AWS_ACCESS_KEY_ID ?? "",
          secretAccessKey: environment.AWS_SECRET_ACCESS_KEY ?? "",
          sessionToken: environment.AWS_SESSION_TOKEN,
        }),
        fetch: fetcher,
      });
    } catch (error) {
      throw new Error(
        error instanceof AwsRequestError
          ? `GetFunctionConfiguration on ${functionName} failed${error.status === undefined ? "" : ` (${error.status})`}${error.code ? `: ${error.code}` : ""}`
          : `GetFunctionConfiguration on ${functionName} failed`,
      );
    }
    const body = (await response.json().catch(() => null)) as {
      Environment?: { Variables?: unknown };
    } | null;
    const variables = body?.Environment?.Variables;
    if (!variables || typeof variables !== "object") return {};
    return Object.fromEntries(
      Object.entries(variables).filter(
        (entry): entry is [string, string] => typeof entry[1] === "string",
      ),
    );
  };
}

/**
 * Direct operator commands construct the deployed store and KV, which read their bindings (table
 * names, secret ARNs) from the environment. Terraform delivers the same values to the functions,
 * so the ones the operator did not export are read from the function that holds each (`<stack>-<id>`).
 * Exported values win; only the names asked for are taken; only names are reported.
 */
export async function fillLambdaBindings(
  stackName: string,
  environment: Readonly<Record<string, string | undefined>>,
  needed: ReadonlyMap<
    string,
    readonly { name: string; allowEmpty?: boolean }[]
  >,
  read: LambdaEnvironmentReader,
  report: (message: string) => void,
): Promise<Record<string, string | undefined>> {
  const filled: Record<string, string | undefined> = { ...environment };
  const absent = (name: string, allowEmpty?: boolean) =>
    filled[name] === undefined || (!allowEmpty && filled[name] === "");
  for (const [functionId, bindings] of needed) {
    const missing = bindings.filter((item) =>
      absent(item.name, item.allowEmpty),
    );
    if (!missing.length) continue;
    const functionName = `${stackName}-${functionId}`;
    let deployed: Record<string, string>;
    try {
      deployed = await read(functionName);
    } catch (error) {
      throw new Error(
        `Missing deployed binding ${missing.map((item) => item.name).join(", ")}: export it, or allow lambda:GetFunctionConfiguration on ${functionName} to read it from the deployment (${error instanceof Error ? error.message : "failed"})`,
      );
    }
    const found = missing.filter((item) => deployed[item.name] !== undefined);
    for (const item of found) filled[item.name] = deployed[item.name];
    if (found.length)
      report(
        `Read ${found.map((item) => item.name).join(", ")} from the configuration of ${functionName}`,
      );
  }
  return filled;
}
