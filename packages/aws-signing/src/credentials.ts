import type { AwsCredentials } from "./index.js";

/** Seconds before expiry at which cached temporary credentials are replaced. */
export const CREDENTIAL_REFRESH_MARGIN_SEC = 300;
const REQUEST_TIMEOUT_MS = 10_000;

/** What a provider hands out: the signing credentials, and when they stop working (temporary ones only). */
export interface ProvidedCredentials extends AwsCredentials {
  expiration?: Date;
}

export interface CredentialSources {
  environment: Readonly<Record<string, string | undefined>>;
  /** Reads a small text file (the projected token); injected so this module stays free of `node:*`. */
  readFile: (path: string) => Promise<string>;
  fetch?: typeof fetch;
  /** Milliseconds since the epoch. */
  now?: () => number;
  /** `RoleSessionName` of the web identity exchange (visible in CloudTrail); default `errtraq`. */
  roleSessionName?: string;
}

/**
 * The credential chain a pod can have without the AWS SDK: static keys, EKS Pod Identity (a local
 * agent reached through `AWS_CONTAINER_CREDENTIALS_FULL_URI`, authorized by the projected token in
 * `AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE`), and IRSA (`AssumeRoleWithWebIdentity` with the token in
 * `AWS_WEB_IDENTITY_TOKEN_FILE` and the role in `AWS_ROLE_ARN`). EKS injects those variables and
 * the token volume itself, so the pod's ServiceAccount token need not be mounted. Temporary
 * credentials are cached until five minutes before they expire. No message contains a credential
 * or a token.
 */
export function credentialProvider(
  sources: CredentialSources,
  region: string,
): () => Promise<ProvidedCredentials> {
  const { environment: env } = sources;
  const now = sources.now ?? Date.now;
  let cached: { value: ProvidedCredentials; expiresAt: number } | undefined;
  const fresh = () =>
    cached !== undefined &&
    now() < cached.expiresAt - CREDENTIAL_REFRESH_MARGIN_SEC * 1000;
  async function load(): Promise<{
    value: ProvidedCredentials;
    expiresAt: number;
  }> {
    if (env.AWS_CONTAINER_CREDENTIALS_FULL_URI)
      return containerCredentials(
        sources,
        env.AWS_CONTAINER_CREDENTIALS_FULL_URI,
      );
    if (env.AWS_WEB_IDENTITY_TOKEN_FILE && env.AWS_ROLE_ARN)
      return webIdentityCredentials(
        sources,
        region,
        env.AWS_ROLE_ARN,
        env.AWS_WEB_IDENTITY_TOKEN_FILE,
      );
    throw new Error(
      "No AWS credentials: set AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY, or run the pod with EKS Pod Identity or an IRSA-annotated ServiceAccount",
    );
  }
  let pending: Promise<void> | undefined;
  return async () => {
    if (env.AWS_ACCESS_KEY_ID && env.AWS_SECRET_ACCESS_KEY)
      return {
        accessKeyId: env.AWS_ACCESS_KEY_ID,
        secretAccessKey: env.AWS_SECRET_ACCESS_KEY,
        ...(env.AWS_SESSION_TOKEN
          ? { sessionToken: env.AWS_SESSION_TOKEN }
          : {}),
      };
    if (!fresh()) {
      pending ??= load()
        .then((loaded) => {
          cached = loaded;
        })
        .finally(() => {
          pending = undefined;
        });
      await pending;
    }
    const current = cached as { value: ProvidedCredentials; expiresAt: number };
    return { ...current.value, expiration: new Date(current.expiresAt) };
  };
}

const LOCAL_CONTAINER_HOSTS = new Set([
  "169.254.170.2",
  "169.254.170.23",
  "[fd00:ec2::23]",
  "127.0.0.1",
  "localhost",
  "[::1]",
]);

function isString(value: unknown): value is string {
  return typeof value === "string" && value !== "";
}

async function containerCredentials(
  sources: CredentialSources,
  uri: string,
): Promise<{ value: ProvidedCredentials; expiresAt: number }> {
  let url: URL;
  try {
    url = new URL(uri);
  } catch {
    throw new Error("AWS_CONTAINER_CREDENTIALS_FULL_URI is not a URL");
  }
  if (
    url.username ||
    url.password ||
    !(
      url.protocol === "https:" ||
      LOCAL_CONTAINER_HOSTS.has(url.host.replace(/:\d+$/, ""))
    )
  )
    throw new Error(
      "AWS_CONTAINER_CREDENTIALS_FULL_URI must be HTTPS or a local credential agent address",
    );
  const headers: Record<string, string> = {};
  const tokenFile = sources.environment.AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE;
  const token = tokenFile
    ? (await sources.readFile(tokenFile)).trim()
    : sources.environment.AWS_CONTAINER_AUTHORIZATION_TOKEN;
  if (token) headers.authorization = token;
  const response = await (sources.fetch ?? fetch)(url, {
    headers,
    // Not "error": workerd throws a TypeError for it. A redirect is refused below as not ok.
    redirect: "manual",
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!response.ok)
    throw new Error(`The credential agent answered ${response.status}`);
  const body = (await response.json()) as Record<string, unknown>;
  if (
    !isString(body.AccessKeyId) ||
    !isString(body.SecretAccessKey) ||
    !isString(body.Token)
  )
    throw new Error("The credential agent returned no credentials");
  return {
    value: {
      accessKeyId: body.AccessKeyId,
      secretAccessKey: body.SecretAccessKey,
      sessionToken: body.Token,
    },
    expiresAt: isString(body.Expiration)
      ? Date.parse(body.Expiration)
      : (sources.now ?? Date.now)() + 15 * 60_000,
  };
}

async function webIdentityCredentials(
  sources: CredentialSources,
  region: string,
  roleArn: string,
  tokenFile: string,
): Promise<{ value: ProvidedCredentials; expiresAt: number }> {
  const token = (await sources.readFile(tokenFile)).trim();
  if (!token) throw new Error("The web identity token file is empty");
  const suffix = region.startsWith("cn-")
    ? "amazonaws.com.cn"
    : "amazonaws.com";
  const body = new URLSearchParams({
    Action: "AssumeRoleWithWebIdentity",
    Version: "2011-06-15",
    RoleArn: roleArn,
    RoleSessionName:
      sources.environment.AWS_ROLE_SESSION_NAME ||
      sources.roleSessionName ||
      "errtraq",
    WebIdentityToken: token,
  });
  const response = await (sources.fetch ?? fetch)(
    `https://sts.${region}.${suffix}/`,
    {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        accept: "application/json",
      },
      body,
      // Not "error": workerd throws a TypeError for it. A redirect is refused below as not ok.
      redirect: "manual",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    },
  );
  if (!response.ok)
    throw new Error(`STS refused the web identity token (${response.status})`);
  const parsed = (await response.json()) as {
    AssumeRoleWithWebIdentityResponse?: {
      AssumeRoleWithWebIdentityResult?: {
        Credentials?: Record<string, unknown>;
      };
    };
  };
  const credentials =
    parsed.AssumeRoleWithWebIdentityResponse?.AssumeRoleWithWebIdentityResult
      ?.Credentials;
  if (
    !credentials ||
    !isString(credentials.AccessKeyId) ||
    !isString(credentials.SecretAccessKey) ||
    !isString(credentials.SessionToken)
  )
    throw new Error("STS returned no credentials");
  const expiration = credentials.Expiration;
  return {
    value: {
      accessKeyId: credentials.AccessKeyId,
      secretAccessKey: credentials.SecretAccessKey,
      sessionToken: credentials.SessionToken,
    },
    // With `accept: application/json` STS writes the expiry as epoch seconds.
    expiresAt:
      typeof expiration === "number"
        ? expiration * 1000
        : (sources.now ?? Date.now)() + 60 * 60_000,
  };
}
