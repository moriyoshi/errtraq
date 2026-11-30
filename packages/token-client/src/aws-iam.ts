/**
 * The AWS IAM bridge, client side (token issuer design section 4.3, decision D10): prove which IAM
 * role or user the workload runs as, with no stored secret, by signing an `sts:GetCallerIdentity`
 * request with the workload's own credentials and handing it to the issuer instead of STS. The
 * issuer forwards it to STS and maps the ARN STS reports to a registered client.
 *
 * The request carries a signed `x-errtraq-issuer` header holding the exact token endpoint URL, so a
 * request signed for one issuer is no use at another. The secret key never leaves this process; the
 * session token travels only inside the signed headers, as STS requires. Web-standard APIs only
 * (fetch, WebCrypto) plus the shared SigV4 signer.
 */
import {
  type AwsCredentials,
  signAwsRequest,
} from "@moriyoshi/errtraq-aws-signing";
import {
  cachingTokenSource,
  checkTokenUrl,
  type IssuedToken,
  requestToken,
} from "./request.js";

/** `client_assertion_type` of this method. */
export const AWS_IAM_ASSERTION_TYPE =
  "urn:errtraq:params:client-assertion-type:aws-sigv4-get-caller-identity";
/** The signed header that names the issuer the request is for. */
export const AWS_IAM_AUDIENCE_HEADER = "x-errtraq-issuer";
const BODY = "Action=GetCallerIdentity&Version=2011-06-15";

export type { AwsCredentials };
export type AwsCredentialsSource =
  | AwsCredentials
  | (() => AwsCredentials | Promise<AwsCredentials>);

export interface AwsIamOptions {
  /** The issuer's token endpoint, for example `https://tokens.example.com/token`: what the signature binds to. */
  tokenUrl: string;
  /** The region of the STS endpoint to sign for (`eu-west-1`): it must be one the issuer lists. */
  region: string;
  /** The workload's credentials, or a function that returns them (call it fresh: they rotate). */
  credentials: AwsCredentialsSource;
  /** Scopes to request; omit for everything the client may obtain. */
  scope?: string | readonly string[];
  fetch?: typeof fetch;
  /** Milliseconds since the epoch; defaults to `Date.now`. */
  now?: () => number;
}

/**
 * The credentials of the standard environment variables (Lambda, ECS, CodeBuild and most other AWS
 * runtimes set them). Throws without spelling out any value. Container and instance metadata
 * credentials are not read here: resolve them with the AWS SDK and pass a function.
 */
export function awsCredentialsFromEnv(
  env: Readonly<Record<string, string | undefined>>,
): AwsCredentials {
  const accessKeyId = env.AWS_ACCESS_KEY_ID;
  const secretAccessKey = env.AWS_SECRET_ACCESS_KEY;
  if (!accessKeyId || !secretAccessKey)
    throw new Error(
      "AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY are not set; pass credentials from the AWS SDK instead",
    );
  return {
    accessKeyId,
    secretAccessKey,
    ...(env.AWS_SESSION_TOKEN ? { sessionToken: env.AWS_SESSION_TOKEN } : {}),
  };
}

/** `AWS_REGION` or `AWS_DEFAULT_REGION`. */
export function awsRegionFromEnv(
  env: Readonly<Record<string, string | undefined>>,
): string | undefined {
  return env.AWS_REGION || env.AWS_DEFAULT_REGION || undefined;
}

function base64Url(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary)
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
}

/** The STS endpoint of a region, the only URL the assertion names. */
export function stsEndpointOf(region: string): string {
  if (!/^[a-z]{2}(?:-[a-z]+)+-\d{1,2}$/.test(region))
    throw new TypeError("region must look like eu-west-1");
  return `https://sts.${region}.amazonaws.com${region.startsWith("cn-") ? ".cn" : ""}/`;
}

/**
 * The client assertion: the signed `GetCallerIdentity` request (method, URL, headers, body) as
 * base64url JSON. It is valid for about a minute at the issuer and works only there.
 */
export async function createAwsIamAssertion(
  options: Pick<AwsIamOptions, "tokenUrl" | "region" | "credentials" | "now">,
): Promise<string> {
  checkTokenUrl(options.tokenUrl);
  const url = stsEndpointOf(options.region);
  const credentials =
    typeof options.credentials === "function"
      ? await options.credentials()
      : options.credentials;
  const when = new Date((options.now ?? Date.now)());
  const datetime = when.toISOString().replace(/[-:]|\.\d{3}/g, "");
  const signed = await signAwsRequest({
    ...credentials,
    method: "POST",
    url,
    service: "sts",
    region: options.region,
    datetime,
    // Sign the content type as well as the audience header: nothing sent is left unsigned.
    allHeaders: true,
    headers: {
      "content-type": "application/x-www-form-urlencoded; charset=utf-8",
      [AWS_IAM_AUDIENCE_HEADER]: options.tokenUrl,
    },
    body: BODY,
  });
  const headers: Record<string, string> = { host: new URL(url).host };
  signed.headers.forEach((value, name) => {
    headers[name] = value;
  });
  return base64Url(
    JSON.stringify({ method: "POST", url, headers, body: BODY }),
  );
}

/** Ask the issuer for a token as the workload's IAM identity: one signed request, one POST. */
export async function fetchErrtraqTokenWithAwsIam(
  options: AwsIamOptions,
): Promise<IssuedToken> {
  const assertion = await createAwsIamAssertion(options);
  return requestToken(options, {
    client_assertion_type: AWS_IAM_ASSERTION_TYPE,
    client_assertion: assertion,
  });
}

/** Like `tokenSource`, for the AWS IAM method: cached, refreshed at 80 percent of the lifetime by default. */
export function awsIamTokenSource(
  options: AwsIamOptions & { refreshFraction?: number },
): () => Promise<string> {
  return cachingTokenSource(
    () => fetchErrtraqTokenWithAwsIam(options),
    options,
  );
}
