import { AwsRequestError, awsRequest } from "@moriyoshi/errtraq-aws-signing";
import {
  deriveDeployment,
  type ProjectRateLimits,
  REMOTE_BOOTSTRAP_VERSION,
  type RemoteBootstrapRequest,
  type RemoteBootstrapResponse,
  type StackConfig,
} from "@moriyoshi/errtraq-core";
import type { OperatorGcpCredentials } from "./gcp-credentials.js";
import { assertProjectLimitsAllowed } from "./project-limits.js";

const FUNCTION_NAME = /^[A-Za-z0-9_-]{1,64}$/;
/** Lambda never returns the secret, but also never trust provider text to be free of one. */
const SAFE_TYPE = /^[A-Za-z][A-Za-z0-9_.]{0,63}$/;

/**
 * The deployed bootstrap function: Terraform names each function `<stack>-<function id>` and
 * the bootstrap role always has its own function. `override` serves a renamed deployment.
 */
export function bootstrapFunctionName(
  stack: StackConfig,
  override?: string,
): string {
  if (stack.platform.manifest.id !== "aws-lambda")
    throw new Error("Remote bootstrap requires an AWS Lambda stack");
  const fn = deriveDeployment(stack).functions.find((item) =>
    item.roles.includes("bootstrap"),
  );
  if (!fn)
    throw new Error(
      'This stack does not deploy the bootstrap role; add "bootstrap" to the platform roles (and a bootstrapSecretName), redeploy, or bootstrap directly without --remote',
    );
  const name = override ?? `${stack.name}-${fn.id}`;
  if (!FUNCTION_NAME.test(name))
    throw new Error("Invalid bootstrap function name");
  return name;
}
function str(value: unknown): string | undefined {
  return typeof value === "string" && value.length <= 2048 ? value : undefined;
}
function flag(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}
function obj(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}
/** Re-build the response from validated fields only; anything unexpected is rejected. */
export function parseRemoteBootstrapResponse(
  value: unknown,
): RemoteBootstrapResponse {
  const body = obj(value);
  if (!body || body.version !== REMOTE_BOOTSTRAP_VERSION)
    throw new Error("Unexpected bootstrap function response");
  if (body.ok === false) {
    const error = obj(body.error);
    const code = str(error?.code);
    const message = str(error?.message);
    if (!code || !SAFE_TYPE.test(code) || message === undefined)
      throw new Error("Unexpected bootstrap function response");
    return {
      ok: false,
      version: REMOTE_BOOTSTRAP_VERSION,
      error: { code, message },
    };
  }
  const org = obj(body.org),
    project = obj(body.project),
    key = obj(body.key),
    secret = obj(body.secret);
  const retention = project?.retentionDays;
  if (
    body.ok !== true ||
    !str(org?.id) ||
    !str(org?.slug) ||
    flag(org?.created) === undefined ||
    !str(project?.id) ||
    !str(project?.slug) ||
    typeof retention !== "number" ||
    flag(project?.created) === undefined ||
    flag(key?.created) === undefined ||
    !str(secret?.arn) ||
    flag(secret?.created) === undefined
  )
    throw new Error("Unexpected bootstrap function response");
  return {
    ok: true,
    version: REMOTE_BOOTSTRAP_VERSION,
    org: {
      id: str(org?.id) as string,
      slug: str(org?.slug) as string,
      created: org?.created as boolean,
    },
    project: {
      id: str(project?.id) as string,
      slug: str(project?.slug) as string,
      retentionDays: retention,
      created: project?.created as boolean,
    },
    key: { created: key?.created as boolean },
    secret: {
      arn: str(secret?.arn) as string,
      created: secret?.created as boolean,
    },
  };
}
export interface RemoteBootstrapInput {
  orgSlug: string;
  projectSlug: string;
  ingestUrl: string;
  rateLimits?: ProjectRateLimits;
  functionName?: string;
}
/**
 * Invoke the deployed bootstrap function synchronously with the operator's AWS credentials
 * (`lambda:InvokeFunction` on that one function). The payload carries non-secret options only;
 * the DSN is written to the bootstrap secret by the function itself.
 */
export async function invokeRemoteBootstrap(
  stack: StackConfig,
  environment: Readonly<Record<string, string | undefined>>,
  input: RemoteBootstrapInput,
  fetcher?: typeof fetch,
): Promise<RemoteBootstrapResponse> {
  if (input.rateLimits) assertProjectLimitsAllowed(stack, input.rateLimits);
  const functionName = bootstrapFunctionName(stack, input.functionName);
  const region = environment.AWS_REGION ?? environment.AWS_DEFAULT_REGION;
  if (!region || !/^[a-z]{2}(-[a-z0-9]+)+-[0-9]+$/.test(region))
    throw new Error("Missing or invalid AWS region");
  const payload: RemoteBootstrapRequest = {
    version: REMOTE_BOOTSTRAP_VERSION,
    orgSlug: input.orgSlug,
    projectSlug: input.projectSlug,
    ingestUrl: input.ingestUrl,
    ...(input.rateLimits && Object.keys(input.rateLimits).length
      ? { rateLimits: input.rateLimits }
      : {}),
  };
  let response: Response;
  try {
    response = await awsRequest({
      service: "lambda",
      region,
      url: `https://lambda.${region}.${region.startsWith("cn-") ? "amazonaws.com.cn" : "amazonaws.com"}/2015-03-31/functions/${functionName}/invocations`,
      method: "POST",
      protocol: "json",
      headers: {
        "content-type": "application/json",
        "x-amz-invocation-type": "RequestResponse",
        "x-amz-log-type": "None",
      },
      body: JSON.stringify(payload),
      credentials: () => ({
        accessKeyId: environment.AWS_ACCESS_KEY_ID ?? "",
        secretAccessKey: environment.AWS_SECRET_ACCESS_KEY ?? "",
        sessionToken: environment.AWS_SESSION_TOKEN,
      }),
      // A cold VPC function runs migrations before it answers; the bound is the client's limit.
      requestTimeoutMs: 300_000,
      overallTimeoutMs: 300_000,
      fetch: fetcher,
    });
  } catch (error) {
    // Only the sanitized code and status: never the provider text.
    if (error instanceof AwsRequestError)
      throw new Error(
        `Lambda invocation failed${error.status === undefined ? "" : ` (${error.status})`}${error.code ? `: ${error.code}` : ""}`,
      );
    throw new Error("Lambda invocation failed");
  }
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    throw new Error("Unexpected bootstrap function response");
  }
  if (response.headers.get("x-amz-function-error")) {
    // An unhandled error or timeout: errorMessage can carry anything the code threw, so only
    // the error type is shown; the function's log group has the rest.
    const type = obj(body)?.errorType;
    throw new Error(
      `The bootstrap function failed${typeof type === "string" && SAFE_TYPE.test(type) ? ` (${type})` : ""}; see its CloudWatch log group`,
    );
  }
  return parseRemoteBootstrapResponse(body);
}
/**
 * The deployed bootstrap service (Cloud Run): `POST <service url>/_errtraq/bootstrap` with an ID
 * token of the operator for the stack's OIDC audience. The service is private, so Cloud Run IAM
 * (`roles/run.invoker`) decides who may call it; the function verifies the token again. The URL
 * is the `bootstrap_url` output of the generated Terraform (there is no name to derive it from).
 */
export async function invokeCloudRunBootstrap(
  stack: StackConfig,
  credentials: OperatorGcpCredentials,
  input: Omit<RemoteBootstrapInput, "functionName"> & { serviceUrl: string },
  fetcher: typeof fetch = fetch,
): Promise<RemoteBootstrapResponse> {
  if (stack.platform.manifest.id !== "cloud-run")
    throw new Error("Expected a Cloud Run stack");
  if (
    !deriveDeployment(stack).functions.some((fn) =>
      fn.roles.includes("bootstrap"),
    )
  )
    throw new Error(
      'This stack does not deploy the bootstrap role; add "bootstrap" to the platform roles (and a bootstrapSecretName), redeploy, or bootstrap directly without --remote',
    );
  if (input.rateLimits) assertProjectLimitsAllowed(stack, input.rateLimits);
  let origin: URL;
  try {
    origin = new URL(input.serviceUrl);
  } catch {
    throw new Error("Invalid --service-url");
  }
  if (
    origin.protocol !== "https:" ||
    origin.username ||
    origin.password ||
    origin.search ||
    origin.hash ||
    origin.pathname !== "/"
  )
    throw new Error("--service-url must be the bare https URL of the service");
  const audience = (stack.platform.config as { oidcAudience: string })
    .oidcAudience;
  const payload: RemoteBootstrapRequest = {
    version: REMOTE_BOOTSTRAP_VERSION,
    orgSlug: input.orgSlug,
    projectSlug: input.projectSlug,
    ingestUrl: input.ingestUrl,
    ...(input.rateLimits && Object.keys(input.rateLimits).length
      ? { rateLimits: input.rateLimits }
      : {}),
  };
  let response: Response;
  try {
    const token = await credentials.tokens.getIdToken(audience);
    response = await fetcher(`${origin.origin}/_errtraq/bootstrap`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(300_000),
    });
  } catch (error) {
    // A credential error says what to do (it never carries a token); a network error says nothing.
    if (error instanceof Error && error.name === "GcpAuthError")
      throw new Error(error.message);
    throw new Error("Bootstrap service invocation failed");
  }
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(
      response.status === 403
        ? "Bootstrap service invocation failed (403); check roles/run.invoker on the service and the ID token audience. A binding created in the last few minutes may not be in effect yet: retry before changing it"
        : `Bootstrap service invocation failed (${response.status}); check roles/run.invoker on the service and the ID token audience`,
    );
  }
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    throw new Error("Unexpected bootstrap function response");
  }
  return parseRemoteBootstrapResponse(body);
}
/** The environment variable that carries the operator's bearer token for the bootstrap Worker. */
export const WORKERS_BOOTSTRAP_TOKEN_ENV = "ERRTRAQ_BOOTSTRAP_TOKEN";
function workersOrigin(stack: StackConfig, serviceUrl: string): URL {
  if (stack.platform.manifest.id !== "cloudflare")
    throw new Error("Expected a Cloudflare stack");
  if (
    !deriveDeployment(stack).functions.some((fn) =>
      fn.roles.includes("bootstrap"),
    )
  )
    throw new Error(
      'This stack does not deploy the bootstrap role; add "bootstrap" to the platform roles (and an exposure.bootstrap entry), redeploy, and set the ERRTRAQ_BOOTSTRAP_TOKEN secret on the script',
    );
  let origin: URL;
  try {
    origin = new URL(serviceUrl);
  } catch {
    throw new Error("Invalid --service-url");
  }
  if (
    origin.protocol !== "https:" ||
    origin.username ||
    origin.password ||
    origin.search ||
    origin.hash ||
    origin.pathname !== "/"
  )
    throw new Error("--service-url must be the bare https URL of the Worker");
  return origin;
}
function workersToken(
  environment: Readonly<Record<string, string | undefined>>,
): string {
  const token = environment[WORKERS_BOOTSTRAP_TOKEN_ENV];
  if (!token)
    throw new Error(
      `Set ${WORKERS_BOOTSTRAP_TOKEN_ENV} to the bearer token set on the bootstrap Worker`,
    );
  return token;
}
/** Status and a short reason only: the Worker never returns provider text, and neither do we. */
function workersFailure(status: number): Error {
  return new Error(
    `Bootstrap Worker request failed (${status})${status === 401 ? "; the bearer token was refused" : status === 503 ? "; the Worker has no ERRTRAQ_BOOTSTRAP_TOKEN secret (or one shorter than 32 characters)" : ""}`,
  );
}
/**
 * The deployed bootstrap Worker: `POST <url>/_errtraq/bootstrap` with the operator's bearer token
 * (`ERRTRAQ_BOOTSTRAP_TOKEN`). The Worker migrates the store and KV, runs the idempotent
 * bootstrap and answers with the summary and the DSN (the project key is public by design). The URL
 * is the `bootstrap_url` output of the generated Terraform; the Worker has no route unless the
 * operator configured one.
 */
export async function invokeWorkersBootstrap(
  stack: StackConfig,
  environment: Readonly<Record<string, string | undefined>>,
  input: Omit<RemoteBootstrapInput, "functionName"> & { serviceUrl: string },
  fetcher: typeof fetch = fetch,
): Promise<{ response: RemoteBootstrapResponse; dsn?: string }> {
  const origin = workersOrigin(stack, input.serviceUrl);
  const token = workersToken(environment);
  if (input.rateLimits) assertProjectLimitsAllowed(stack, input.rateLimits);
  const payload: RemoteBootstrapRequest = {
    version: REMOTE_BOOTSTRAP_VERSION,
    orgSlug: input.orgSlug,
    projectSlug: input.projectSlug,
    ingestUrl: input.ingestUrl,
    ...(input.rateLimits && Object.keys(input.rateLimits).length
      ? { rateLimits: input.rateLimits }
      : {}),
  };
  let response: Response;
  try {
    response = await fetcher(`${origin.origin}/_errtraq/bootstrap`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(300_000),
    });
  } catch {
    throw new Error("Bootstrap Worker request failed");
  }
  if (!response.ok) {
    await response.body?.cancel();
    throw workersFailure(response.status);
  }
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    throw new Error("Unexpected bootstrap function response");
  }
  const dsn = obj(body)?.dsn;
  return {
    response: parseRemoteBootstrapResponse(body),
    ...(typeof dsn === "string" && dsn.length <= 2048 ? { dsn } : {}),
  };
}
/** Create or upgrade the store and KV schemas through the bootstrap Worker. */
export async function invokeWorkersMigrate(
  stack: StackConfig,
  environment: Readonly<Record<string, string | undefined>>,
  serviceUrl: string,
  fetcher: typeof fetch = fetch,
): Promise<void> {
  const origin = workersOrigin(stack, serviceUrl);
  const token = workersToken(environment);
  let response: Response;
  try {
    response = await fetcher(`${origin.origin}/_errtraq/migrate`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(300_000),
    });
  } catch {
    throw new Error("Bootstrap Worker request failed");
  }
  await response.body?.cancel();
  if (!response.ok) throw workersFailure(response.status);
}
/** Operator-facing summary: ids, slugs and what was created, never the DSN. */
export function formatRemoteBootstrap(
  result: Extract<RemoteBootstrapResponse, { ok: true }>,
  store = "Secrets Manager",
): string {
  const state = (created: boolean) => (created ? "created" : "already existed");
  return [
    `Organization ${result.org.slug} (${result.org.id}): ${state(result.org.created)}`,
    `Project ${result.project.slug} (${result.project.id}, retention ${result.project.retentionDays} days): ${state(result.project.created)}`,
    `Project key: ${state(result.key.created)}`,
    `Bootstrap secret: ${state(result.secret.created)}`,
    `Bootstrap complete; read the DSN from ${store}: ${result.secret.arn}`,
  ].join("\n");
}
