import type {
  AwsIamAuthSetting,
  AwsIamSettings,
  TokenIssuerClientSetting,
} from "@moriyoshi/errtraq-core/runtime";
import type { ClientAuthenticator, ClientAuthResult } from "./client-auth.js";

/** `client_assertion_type` of the AWS IAM bridge: a signed, unsent `sts:GetCallerIdentity` request. */
export const AWS_IAM_ASSERTION_TYPE =
  "urn:errtraq:params:client-assertion-type:aws-sigv4-get-caller-identity";
/** The signed header that binds a request to one issuer: its exact token endpoint URL. */
export const AWS_IAM_AUDIENCE_HEADER = "x-errtraq-issuer";
/** The only body the bridge forwards. */
export const GET_CALLER_IDENTITY_BODY =
  "Action=GetCallerIdentity&Version=2011-06-15";
/** A signed request older than this is refused (STS itself allows about five minutes). */
export const AWS_IAM_MAX_AGE_SEC = 60;
/** Clock skew tolerated into the future. */
export const AWS_IAM_FUTURE_SKEW_SEC = 30;
const MAX_ASSERTION_CHARS = 6000;
const MAX_HEADERS = 16;
const MAX_HEADER_VALUE = 4096;
const MAX_STS_RESPONSE_BYTES = 16 * 1024;
const STS_TIMEOUT_MS = 5000;
/** Signed headers the bridge accepts and forwards; anything else in a signature is refused. */
const FORWARDED_HEADERS = new Set([
  "host",
  "content-type",
  "x-amz-date",
  "x-amz-security-token",
  AWS_IAM_AUDIENCE_HEADER,
]);
const REQUIRED_SIGNED = ["host", "x-amz-date", AWS_IAM_AUDIENCE_HEADER];
const DEFAULT_CONTENT_TYPE = "application/x-www-form-urlencoded; charset=utf-8";

type Refusal = Extract<ClientAuthResult, { ok: false }>;
const refuse = (error: Refusal["error"], reason: string): Refusal => ({
  ok: false,
  error,
  reason,
});

const AUTHORIZATION =
  /^AWS4-HMAC-SHA256 Credential=([^/,\s]+)\/(\d{8})\/([a-z0-9-]+)\/sts\/aws4_request, ?SignedHeaders=([a-z0-9;-]+), ?Signature=[0-9a-f]{64}$/;
const AMZ_DATE = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/;
const ASSUMED_ROLE =
  /^arn:aws(?:-cn|-us-gov)?:sts::(\d{12}):assumed-role\/([\w+=,.@-]{1,64})\/([\w+=,.@-]{2,64})$/;
const IAM_USER =
  /^arn:aws(?:-cn|-us-gov)?:iam::(\d{12}):user\/((?:[\w+=,.@-]{1,128}\/)*[\w+=,.@-]{1,64})$/;

/** The STS endpoint URL of a region; the only form the bridge ever calls. */
export function stsEndpoint(region: string): string {
  return `https://sts.${region}.amazonaws.com${region.startsWith("cn-") ? ".cn" : ""}/`;
}

function decodeAssertion(value: string): unknown {
  const padded = value.replaceAll("-", "+").replaceAll("_", "/");
  const binary = atob(padded + "=".repeat((4 - (padded.length % 4)) % 4));
  const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
  return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
}

function amzEpoch(value: string): number | undefined {
  const m = AMZ_DATE.exec(value);
  if (!m) return undefined;
  const [, y, mo, d, h, mi, s] = m.map(Number) as number[];
  const ms = Date.UTC(y as number, (mo as number) - 1, d, h, mi, s);
  const back = new Date(ms);
  // Reject dates the calendar rolled over (month 13, day 40).
  if (back.getUTCMonth() !== (mo as number) - 1) return undefined;
  return Math.floor(ms / 1000);
}

/** Text of the first `<tag>` element in a flat STS response. */
function element(xml: string, tag: string): string | undefined {
  const match = new RegExp(`<${tag}>([^<]{1,2048})</${tag}>`).exec(xml);
  return match?.[1];
}

async function boundedResponseText(
  response: Response,
): Promise<string | undefined> {
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (bytes.length > MAX_STS_RESPONSE_BYTES) return undefined;
  return new TextDecoder("utf-8", { fatal: false }).decode(bytes);
}

export interface AwsIamAuthenticatorOptions {
  clients: readonly TokenIssuerClientSetting[];
  awsIam?: AwsIamSettings | undefined;
  /** Reaches STS; replaced in tests. Redirects are never followed. */
  fetch?: typeof fetch;
}

/**
 * `aws-iam` (design section 4.3, decision D10): the client sends a SigV4-signed `sts:GetCallerIdentity`
 * request it did not send to STS. The issuer checks that it is shaped exactly as expected, that it
 * was signed for this issuer (a signed `x-errtraq-issuer` header equal to the token endpoint) and
 * recently, then forwards it unchanged to a regional STS endpoint from its own list and reads the
 * caller's ARN from the answer. STS is the one that verifies the signature, so the issuer holds no
 * AWS credentials and the secret key never leaves the workload. The ARN maps to a client on the
 * account and the role (or, when configured, the IAM user), never on a session-name wildcard.
 *
 * Replay: inside the date window a captured request can be replayed against this issuer only (the
 * audience header). There is no per-request nonce cache (TI-f).
 */
export function awsIamAuthenticator(
  options: AwsIamAuthenticatorOptions,
): ClientAuthenticator {
  const endpoints = new Map(
    (options.awsIam?.stsRegions ?? []).map((region) => [
      stsEndpoint(region),
      region,
    ]),
  );
  // account/role-or-user, then the exact session names (undefined: any session).
  const byIdentity = new Map<
    string,
    { sessionName: string | undefined; id: string }[]
  >();
  for (const client of options.clients) {
    if (client.auth.method !== "aws-iam") continue;
    const auth: AwsIamAuthSetting = client.auth;
    const key = `${auth.account}/${auth.role ? `role:${auth.role}` : `user:${auth.user}`}`;
    byIdentity.set(key, [
      ...(byIdentity.get(key) ?? []),
      { sessionName: auth.sessionName, id: client.id },
    ]);
  }
  const send = options.fetch ?? ((...args) => fetch(...args));
  return {
    method: "aws-iam",
    applies: ({ params }) =>
      params.get("client_assertion_type") === AWS_IAM_ASSERTION_TYPE,
    async authenticate(request) {
      const { params } = request;
      const encoded = params.get("client_assertion");
      if (!encoded)
        return refuse("invalid_request", "missing client_assertion");
      if (encoded.length > MAX_ASSERTION_CHARS)
        return refuse("invalid_client", "assertion too large");
      let value: unknown;
      try {
        value = decodeAssertion(encoded);
      } catch {
        return refuse("invalid_request", "malformed assertion");
      }
      if (
        !value ||
        typeof value !== "object" ||
        Array.isArray(value) ||
        Object.keys(value).sort().join() !== "body,headers,method,url"
      )
        return refuse("invalid_request", "malformed assertion");
      const {
        method,
        url,
        headers: rawHeaders,
        body,
      } = value as Record<string, unknown>;
      if (
        typeof method !== "string" ||
        typeof url !== "string" ||
        typeof body !== "string" ||
        !rawHeaders ||
        typeof rawHeaders !== "object" ||
        Array.isArray(rawHeaders)
      )
        return refuse("invalid_request", "malformed assertion");
      if (method !== "POST") return refuse("invalid_client", "method");
      // Exact string match against the list: no parsing, no normalisation, no client-chosen host.
      const region = endpoints.get(url);
      if (region === undefined) return refuse("invalid_client", "endpoint");
      if (body !== GET_CALLER_IDENTITY_BODY)
        return refuse("invalid_client", "body");

      const entries = Object.entries(rawHeaders as Record<string, unknown>);
      if (entries.length === 0 || entries.length > MAX_HEADERS)
        return refuse("invalid_client", "header count");
      const headers = new Map<string, string>();
      for (const [name, v] of entries) {
        const lower = name.toLowerCase();
        if (
          typeof v !== "string" ||
          v.length > MAX_HEADER_VALUE ||
          /[\r\n\0]/.test(v) ||
          !/^[a-z0-9-]+$/.test(lower) ||
          headers.has(lower)
        )
          return refuse("invalid_client", "header");
        headers.set(lower, v);
      }
      const authorization = AUTHORIZATION.exec(
        headers.get("authorization") ?? "",
      );
      if (!authorization) return refuse("invalid_client", "authorization");
      const [, , scopeDate, scopeRegion, signedList] = authorization;
      const signed = (signedList as string).split(";");
      if (new Set(signed).size !== signed.length)
        return refuse("invalid_client", "signed headers");
      for (const name of signed)
        if (!FORWARDED_HEADERS.has(name))
          return refuse("invalid_client", "unexpected signed header");
      for (const name of REQUIRED_SIGNED)
        if (!signed.includes(name))
          return refuse(
            "invalid_client",
            name === AWS_IAM_AUDIENCE_HEADER
              ? "audience header not signed"
              : "required header not signed",
          );
      // Every header sent must be covered by the signature (plus the signature itself).
      for (const name of headers.keys())
        if (name !== "authorization" && !signed.includes(name))
          return refuse("invalid_client", "unsigned header");
      if (
        headers.has("x-amz-security-token") &&
        !signed.includes("x-amz-security-token")
      )
        return refuse("invalid_client", "session token not signed");
      if (headers.get("host") !== new URL(url).host)
        return refuse("invalid_client", "host");
      const contentType = headers.get("content-type");
      if (
        contentType !== undefined &&
        !/^application\/x-www-form-urlencoded(?:; ?charset=utf-8)?$/i.test(
          contentType,
        )
      )
        return refuse("invalid_client", "content type");
      if (headers.get(AWS_IAM_AUDIENCE_HEADER) !== request.tokenEndpoint)
        return refuse("invalid_client", "audience mismatch");
      if (scopeRegion !== region)
        return refuse("invalid_client", "scope region");
      const amzDate = headers.get("x-amz-date") ?? "";
      const signedAt = amzEpoch(amzDate);
      if (signedAt === undefined || amzDate.slice(0, 8) !== scopeDate)
        return refuse("invalid_client", "date");
      if (request.now - signedAt > AWS_IAM_MAX_AGE_SEC)
        return refuse("invalid_client", "signed request too old");
      if (signedAt - request.now > AWS_IAM_FUTURE_SKEW_SEC)
        return refuse("invalid_client", "signed in the future");

      // Forward exactly what was signed. `host` is derived from the URL by fetch.
      const forwarded = new Headers({ "content-type": DEFAULT_CONTENT_TYPE });
      for (const [name, v] of headers)
        if (name !== "host") forwarded.set(name, v);
      let response: Response;
      try {
        response = await send(url, {
          method: "POST",
          headers: forwarded,
          body,
          // Not "error": workerd throws a TypeError for it.
          redirect: "manual",
          signal: AbortSignal.timeout(STS_TIMEOUT_MS),
        });
      } catch {
        throw new Error("STS is not reachable");
      }
      // STS never redirects; an opaque redirect (status 0) or a 3xx is not an answer.
      if (
        response.status < 200 ||
        (response.status >= 300 && response.status < 400)
      )
        throw new Error(`STS answered ${response.status}`);
      const text = await boundedResponseText(response);
      if (text === undefined) throw new Error("STS answered too much");
      if (response.status >= 500)
        throw new Error(`STS answered ${response.status}`);
      if (!response.ok) {
        const code = element(text, "Code");
        return refuse(
          "invalid_client",
          `sts ${response.status}${code && /^[A-Za-z]{1,64}$/.test(code) ? ` ${code}` : ""}`,
        );
      }
      if (
        !/^\s*(?:<\?xml[^>]*\?>\s*)?<GetCallerIdentityResponse[\s>]/.test(text)
      )
        throw new Error("STS answered something else");
      const arn = element(text, "Arn");
      const account = element(text, "Account");
      if (!arn || !account) throw new Error("STS answered without an identity");

      const role = ASSUMED_ROLE.exec(arn);
      const user = IAM_USER.exec(arn);
      let candidates:
        | { sessionName: string | undefined; id: string }[]
        | undefined;
      let session: string | undefined;
      if (role) {
        if (role[1] !== account)
          return refuse("invalid_client", "account mismatch");
        candidates = byIdentity.get(`${role[1]}/role:${role[2]}`);
        session = role[3];
      } else if (user) {
        if (user[1] !== account)
          return refuse("invalid_client", "account mismatch");
        candidates = byIdentity.get(`${user[1]}/user:${user[2]}`);
      } else return refuse("invalid_client", "principal kind");
      // An exact session pin wins; otherwise the role-wide client, if there is one.
      const match =
        candidates?.find(
          (c) => c.sessionName !== undefined && c.sessionName === session,
        ) ?? candidates?.find((c) => c.sessionName === undefined);
      if (!match) return refuse("invalid_client", "unknown client");
      const hinted = params.get("client_id");
      if (hinted !== null && hinted !== match.id)
        return refuse("invalid_client", "client_id mismatch");
      return {
        ok: true,
        clientId: match.id,
        evidence: { method: "aws-iam", principal: arn },
      };
    },
  };
}
