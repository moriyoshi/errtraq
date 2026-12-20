/**
 * Settings and policy of the token issuer (TOKEN_ISSUER_DESIGN.md sections 5 and 6): the client
 * registry as stack data, the scope ceiling and the lifetime rules. Plain data and pure functions
 * (no I/O), so the same code validates a stack file, parses the resolved runtime settings and
 * decides each issuance.
 */
import {
  API_SCOPES,
  type ApiScope,
  checkHttpsUrl,
  ERRTRAQ_DEFAULT_AUDIENCE,
  ERRTRAQ_DEFAULT_MAX_LIFETIME_SEC,
  ERRTRAQ_ISSUER_PREFIX,
  ERRTRAQ_MAX_LIFETIME_SEC,
  type IssuerSettings,
  scopeSatisfied,
  withoutReferences,
} from "./auth-settings.js";
import { CLIENT_SECRET_HASH_PATTERN } from "./client-secret.js";
import { parseSigninSettings, type SigninSettings } from "./signin-settings.js";
import { isEnvRef, isVariableRef } from "./stack-model.js";

/** Lifetime of an issued token unless a client or the issuer says otherwise (decision D8: 12 hours, for SPAs). */
export const TOKEN_ISSUER_DEFAULT_LIFETIME_SEC = 12 * 3600;
/** Smallest lifetime anything may be configured with. */
export const TOKEN_ISSUER_MIN_LIFETIME_SEC = 60;
/** Default hard cap on an issued token's lifetime. */
export const TOKEN_ISSUER_DEFAULT_MAX_LIFETIME_SEC =
  ERRTRAQ_DEFAULT_MAX_LIFETIME_SEC;
const MAX_CLIENTS = 200;
const MAX_KEYS_PER_CLIENT = 5;
const CLIENT_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const ORG_SLUG = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

/** A client's public key set; a private key (`d`) is refused at validation. */
export interface ClientPublicJwk {
  kty: "EC";
  crv: "P-256";
  x: string;
  y: string;
  kid?: string;
  alg?: "ES256";
  use?: "sig";
}
export interface PrivateKeyJwtAuthSetting {
  method: "private_key_jwt";
  jwks: { keys: ClientPublicJwk[] };
}
/**
 * The AWS IAM bridge (design section 4.3, decision D10): the client proves an IAM identity with a
 * signed `sts:GetCallerIdentity` request. The match is on the account and the role name (or, only
 * when written out, an IAM user), never on a session-name wildcard; `sessionName` pins one exact name.
 */
export interface AwsIamAuthSetting {
  method: "aws-iam";
  /** The 12-digit account id of the caller. */
  account: string;
  /** Role name of `arn:aws:sts::<account>:assumed-role/<role>/<session>`. Exactly one of `role` and `user`. */
  role?: string;
  /** IAM user name (with its path, if any) of `arn:aws:iam::<account>:user/<user>`: only when configured. */
  user?: string;
  /** Exact role session name; absent means any session of the role. */
  sessionName?: string;
}
/**
 * The weakest method (design D13, section 4.2): a long-lived bearer secret sent on every request.
 * Only its SHA-256 is configured, never the secret; `errtraq token secret generate` makes both.
 */
export interface ClientSecretAuthSetting {
  method: "client_secret";
  /** `sha256:` and 64 lowercase hex digits. */
  secretHash: string;
}
/**
 * mTLS, PKI mode (RFC 8705, design section 4.4.1): the TLS layer validated the chain to a configured
 * CA; the client is the certificate with this subject DN (RFC 2253) or SAN. Opt-in per client.
 */
export interface TlsClientAuthSetting {
  method: "tls_client_auth";
  subjectDn?: string;
  sanDns?: string;
  sanUri?: string;
  sanEmail?: string;
  /** Pins the CA when several are trusted. */
  issuerDn?: string;
}
/** mTLS with self-signed certificates: the accepted certificates are pinned by SHA-256 thumbprint. */
export interface SelfSignedTlsClientAuthSetting {
  method: "self_signed_tls_client_auth";
  /** 64 lowercase hex digits each, at most 5 (a rotation overlap). */
  certificateSha256: string[];
}
export type ClientAuthSetting =
  | PrivateKeyJwtAuthSetting
  | AwsIamAuthSetting
  | ClientSecretAuthSetting
  | TlsClientAuthSetting
  | SelfSignedTlsClientAuthSetting;

/** The mTLS methods: a platform must be able to hand over a verified client certificate to offer them. */
export const MTLS_AUTH_METHODS = [
  "tls_client_auth",
  "self_signed_tls_client_auth",
] as const;

/** Where the issuer may send a client's signed request: the regional STS endpoints, as an explicit list. */
export interface AwsIamSettings {
  /** Regions whose `sts.<region>.amazonaws.com` endpoint the issuer forwards to (and no other URL). */
  stsRegions: string[];
}
const AWS_REGION = /^[a-z]{2}(?:-[a-z]+)+-\d{1,2}$/;
const AWS_ACCOUNT = /^\d{12}$/;
const AWS_ROLE_NAME = /^[\w+=,.@-]{1,64}$/;
const AWS_SESSION_NAME = /^[\w+=,.@-]{2,64}$/;
const AWS_USER_NAME = /^(?:[\w+=,.@-]{1,128}\/)*[\w+=,.@-]{1,64}$/;

export interface TokenIssuerClientSetting {
  /** `client_id`; unique, never starting with `errtraq:`. */
  id: string;
  /** The one organization every token of this client acts in. */
  org: string;
  /** The ceiling: explicit, never implied. `erasure:*` and `alerts:*` only when named here. */
  scopes: ApiScope[];
  /** Lifetime of this client's tokens; defaults to the issuer's. */
  lifetimeSec?: number;
  /** Per-client cap, at most the issuer's. */
  maxLifetimeSec?: number;
  auth: ClientAuthSetting;
}

/** Resolved settings: defaults applied, nothing optional that policy needs. */
export interface TokenIssuerSettings {
  /** The issuer's own origin: the base of the token endpoint, which is the assertion audience. */
  publicUrl: string;
  /** Default lifetime of issued tokens. */
  lifetimeSec: number;
  /** Hard cap on every issued token's lifetime. */
  maxLifetimeSec: number;
  clients: TokenIssuerClientSetting[];
  /** Present when a client uses the `aws-iam` method. */
  awsIam?: AwsIamSettings;
  /** The web UI's GitHub sign-in (GITHUB_SIGNIN_PLAN.md); absent unless configured. */
  signin?: SigninSettings;
}

function fail(message: string): never {
  throw new Error(message);
}
function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}
function exactKeys(
  value: Record<string, unknown>,
  allowed: readonly string[],
  at: string,
) {
  for (const key of Object.keys(value))
    if (!allowed.includes(key)) fail(`${at}: unknown setting ${key}`);
}
function seconds(value: unknown, at: string, max: number): number | undefined {
  if (value === undefined) return undefined;
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < TOKEN_ISSUER_MIN_LIFETIME_SEC ||
    value > max
  )
    fail(
      `${at} must be an integer number of seconds from ${TOKEN_ISSUER_MIN_LIFETIME_SEC} to ${max}`,
    );
  return value;
}

function publicJwk(value: unknown, at: string): ClientPublicJwk {
  if (!isRecord(value)) return fail(`${at} must be an object`);
  if ("d" in value)
    fail(
      `${at} carries private key material (d); register the public key only`,
    );
  if (
    value.kty !== "EC" ||
    value.crv !== "P-256" ||
    typeof value.x !== "string" ||
    typeof value.y !== "string" ||
    !value.x ||
    !value.y
  )
    fail(`${at} must be an ES256 public JWK (kty EC, crv P-256, x, y)`);
  if (value.alg !== undefined && value.alg !== "ES256")
    fail(`${at}.alg must be ES256`);
  if (value.use !== undefined && value.use !== "sig")
    fail(`${at}.use must be sig`);
  if (
    value.kid !== undefined &&
    (typeof value.kid !== "string" || !value.kid || value.kid.length > 256)
  )
    fail(`${at}.kid must be a non-empty string`);
  return {
    kty: "EC",
    crv: "P-256",
    x: value.x,
    y: value.y,
    ...(value.kid === undefined ? {} : { kid: value.kid }),
    ...(value.alg === undefined ? {} : { alg: "ES256" as const }),
    ...(value.use === undefined ? {} : { use: "sig" as const }),
  };
}

function awsIamAuthSetting(
  value: Record<string, unknown>,
  at: string,
): AwsIamAuthSetting {
  exactKeys(value, ["method", "account", "role", "user", "sessionName"], at);
  if (typeof value.account !== "string" || !AWS_ACCOUNT.test(value.account))
    fail(`${at}.account must be a 12-digit AWS account id`);
  if ((value.role === undefined) === (value.user === undefined))
    fail(`${at} needs exactly one of role and user`);
  if (value.role !== undefined) {
    if (typeof value.role !== "string" || !AWS_ROLE_NAME.test(value.role))
      fail(
        `${at}.role must be a role name (not an ARN, no path): letters, digits and +=,.@_-`,
      );
  }
  if (value.user !== undefined) {
    if (typeof value.user !== "string" || !AWS_USER_NAME.test(value.user))
      fail(`${at}.user must be an IAM user name, with its path if it has one`);
    if (value.sessionName !== undefined)
      fail(`${at}.sessionName applies to roles only`);
  }
  if (
    value.sessionName !== undefined &&
    (typeof value.sessionName !== "string" ||
      !AWS_SESSION_NAME.test(value.sessionName))
  )
    fail(
      `${at}.sessionName must be one exact session name (no wildcards): 2 to 64 characters of letters, digits and +=,.@_-`,
    );
  return {
    method: "aws-iam",
    account: value.account as string,
    ...(value.role === undefined ? {} : { role: value.role as string }),
    ...(value.user === undefined ? {} : { user: value.user as string }),
    ...(value.sessionName === undefined
      ? {}
      : { sessionName: value.sessionName as string }),
  };
}

function awsIamSettings(value: unknown, at: string): AwsIamSettings {
  if (!isRecord(value)) return fail(`${at} must be an object`);
  exactKeys(value, ["stsRegions"], at);
  const regions = value.stsRegions;
  if (
    !Array.isArray(regions) ||
    regions.length === 0 ||
    regions.length > 40 ||
    !regions.every((r) => typeof r === "string" && AWS_REGION.test(r))
  )
    fail(
      `${at}.stsRegions must list regions such as "eu-west-1": the only STS endpoints the issuer will call`,
    );
  return { stsRegions: [...new Set(regions as string[])] };
}

const THUMBPRINT = /^[0-9a-f]{64}$/;
function dnText(value: unknown, at: string): string {
  if (
    typeof value !== "string" ||
    !value.includes("=") ||
    value.length > 1024 ||
    [...value].some((ch) => ch.charCodeAt(0) < 0x20)
  )
    fail(`${at} must be an RFC 2253 distinguished name such as "CN=ci,O=Acme"`);
  return value as string;
}
function sanText(value: unknown, at: string): string {
  if (typeof value !== "string" || !value || value.length > 512)
    fail(`${at} must be a non-empty string`);
  return value as string;
}
function mtlsAuthSetting(
  value: Record<string, unknown>,
  at: string,
): TlsClientAuthSetting | SelfSignedTlsClientAuthSetting {
  if (value.method === "self_signed_tls_client_auth") {
    exactKeys(value, ["method", "certificateSha256"], at);
    const list = value.certificateSha256;
    if (
      !Array.isArray(list) ||
      list.length === 0 ||
      list.length > MAX_KEYS_PER_CLIENT ||
      !list.every((item) => typeof item === "string" && THUMBPRINT.test(item))
    )
      fail(
        `${at}.certificateSha256 must list 1 to ${MAX_KEYS_PER_CLIENT} certificate SHA-256 thumbprints (64 lowercase hex digits)`,
      );
    return {
      method: "self_signed_tls_client_auth",
      certificateSha256: [...new Set(list as string[])],
    };
  }
  exactKeys(
    value,
    ["method", "subjectDn", "sanDns", "sanUri", "sanEmail", "issuerDn"],
    at,
  );
  const identity = ["subjectDn", "sanDns", "sanUri", "sanEmail"].filter(
    (key) => value[key] !== undefined,
  );
  if (identity.length === 0)
    fail(
      `${at} needs one of subjectDn, sanDns, sanUri or sanEmail: a certificate chain alone identifies nobody`,
    );
  return {
    method: "tls_client_auth",
    ...(value.subjectDn === undefined
      ? {}
      : { subjectDn: dnText(value.subjectDn, `${at}.subjectDn`) }),
    ...(value.sanDns === undefined
      ? {}
      : { sanDns: sanText(value.sanDns, `${at}.sanDns`) }),
    ...(value.sanUri === undefined
      ? {}
      : { sanUri: sanText(value.sanUri, `${at}.sanUri`) }),
    ...(value.sanEmail === undefined
      ? {}
      : { sanEmail: sanText(value.sanEmail, `${at}.sanEmail`) }),
    ...(value.issuerDn === undefined
      ? {}
      : { issuerDn: dnText(value.issuerDn, `${at}.issuerDn`) }),
  };
}

function authSetting(value: unknown, at: string): ClientAuthSetting {
  if (!isRecord(value)) return fail(`${at} must be an object`);
  if (
    value.method === "tls_client_auth" ||
    value.method === "self_signed_tls_client_auth"
  )
    return mtlsAuthSetting(value, at);
  if (value.method === "aws-iam") return awsIamAuthSetting(value, at);
  if (value.method === "client_secret") {
    exactKeys(value, ["method", "secretHash"], at);
    // The value is never echoed: a mistaken plain secret must not land in an error message or a log.
    if (
      typeof value.secretHash !== "string" ||
      !CLIENT_SECRET_HASH_PATTERN.test(value.secretHash)
    )
      fail(
        `${at}.secretHash must be "sha256:" and 64 lowercase hex digits (the hash of the secret, never the secret; run errtraq token secret generate)`,
      );
    return { method: "client_secret", secretHash: value.secretHash };
  }
  if (value.method !== "private_key_jwt")
    fail(
      `${at}.method must be "private_key_jwt", "aws-iam", "client_secret", "tls_client_auth" or "self_signed_tls_client_auth"`,
    );
  exactKeys(value, ["method", "jwks"], at);
  const jwks = value.jwks;
  if (
    !isRecord(jwks) ||
    !Array.isArray(jwks.keys) ||
    jwks.keys.length === 0 ||
    Object.keys(jwks).some((key) => key !== "keys")
  )
    fail(`${at}.jwks must be { keys: [...] } with at least one public key`);
  if (jwks.keys.length > MAX_KEYS_PER_CLIENT)
    fail(`${at}.jwks has more than ${MAX_KEYS_PER_CLIENT} keys`);
  const keys = jwks.keys.map((key, i) =>
    publicJwk(key, `${at}.jwks.keys[${i}]`),
  );
  if (keys.length > 1) {
    const kids = keys.map((key) => key.kid);
    if (kids.some((kid) => kid === undefined))
      fail(`${at}.jwks: every key needs a kid when there are several`);
    if (new Set(kids).size !== kids.length)
      fail(`${at}.jwks: kid values must be distinct`);
  }
  return { method: "private_key_jwt", jwks: { keys } };
}

function clientSetting(
  value: unknown,
  at: string,
  cap: number,
): TokenIssuerClientSetting {
  if (!isRecord(value)) return fail(`${at} must be an object`);
  exactKeys(
    value,
    ["id", "org", "scopes", "lifetimeSec", "maxLifetimeSec", "auth"],
    at,
  );
  if (typeof value.id !== "string" || !value.id)
    fail(`${at}.id must be a non-empty string`);
  if (value.id.toLowerCase().startsWith(ERRTRAQ_ISSUER_PREFIX))
    fail(
      `${at}.id must not start with ${ERRTRAQ_ISSUER_PREFIX} (it would impersonate the stack's token issuer)`,
    );
  if (!CLIENT_ID.test(value.id))
    fail(`${at}.id may contain letters, digits, ".", "_" and "-" (max 100)`);
  if (typeof value.org !== "string" || !ORG_SLUG.test(value.org))
    fail(`${at}.org must be one organization slug`);
  if (
    !Array.isArray(value.scopes) ||
    value.scopes.length === 0 ||
    !value.scopes.every((s) => (API_SCOPES as readonly unknown[]).includes(s))
  )
    fail(
      `${at}.scopes must name at least one of ${API_SCOPES.join(", ")} (scopes are never implied)`,
    );
  const lifetimeSec = seconds(value.lifetimeSec, `${at}.lifetimeSec`, cap);
  const maxLifetimeSec = seconds(
    value.maxLifetimeSec,
    `${at}.maxLifetimeSec`,
    cap,
  );
  if (
    lifetimeSec !== undefined &&
    maxLifetimeSec !== undefined &&
    lifetimeSec > maxLifetimeSec
  )
    fail(`${at}.lifetimeSec must not exceed ${at}.maxLifetimeSec`);
  return {
    id: value.id,
    org: value.org,
    scopes: [...new Set(value.scopes as ApiScope[])],
    ...(lifetimeSec === undefined ? {} : { lifetimeSec }),
    ...(maxLifetimeSec === undefined ? {} : { maxLifetimeSec }),
    auth: authSetting(value.auth, `${at}.auth`),
  };
}

export interface TokenIssuerParseOptions {
  /**
   * The API's own `maxLifetimeSec` for the `errtraq` issuer, when known: no issued token may outlive
   * what the API accepts, so the issuer's cap must not exceed it.
   */
  apiMaxLifetimeSec?: number;
}

/**
 * Validate the issuer settings (the `signer` is the platform's business and is not part of them) and
 * apply the defaults: lifetime 12 hours (never above the cap), cap 24 hours (never above the API's).
 */
export function parseTokenIssuerSettings(
  raw: unknown,
  options: TokenIssuerParseOptions = {},
): TokenIssuerSettings {
  const at = "tokenIssuer";
  if (!isRecord(raw)) return fail(`${at} must be an object`);
  exactKeys(
    raw,
    [
      "publicUrl",
      "lifetimeSec",
      "maxLifetimeSec",
      "clients",
      "awsIam",
      "signin",
    ],
    at,
  );
  if (typeof raw.publicUrl !== "string" || !raw.publicUrl)
    fail(`${at}.publicUrl is required: the issuer's own origin`);
  checkHttpsUrl(raw.publicUrl, `${at}.publicUrl`, false);
  const publicUrl = new URL(raw.publicUrl);
  if (publicUrl.search || raw.publicUrl.endsWith("?"))
    fail(`${at}.publicUrl must not carry a query`);
  const apiCap = options.apiMaxLifetimeSec;
  const hardMax = Math.min(ERRTRAQ_MAX_LIFETIME_SEC, apiCap ?? Infinity);
  const maxLifetimeSec =
    seconds(
      raw.maxLifetimeSec,
      `${at}.maxLifetimeSec`,
      ERRTRAQ_MAX_LIFETIME_SEC,
    ) ?? Math.min(TOKEN_ISSUER_DEFAULT_MAX_LIFETIME_SEC, hardMax);
  if (apiCap !== undefined && maxLifetimeSec > apiCap)
    fail(
      `${at}.maxLifetimeSec (${maxLifetimeSec}) exceeds the errtraq issuer's maxLifetimeSec (${apiCap}): the API would reject the longer tokens`,
    );
  const lifetimeSec =
    seconds(raw.lifetimeSec, `${at}.lifetimeSec`, maxLifetimeSec) ??
    Math.min(TOKEN_ISSUER_DEFAULT_LIFETIME_SEC, maxLifetimeSec);
  // A sign-in-only issuer has no machine clients.
  const rawClients =
    raw.clients === undefined && raw.signin !== undefined ? [] : raw.clients;
  if (
    !Array.isArray(rawClients) ||
    (rawClients.length === 0 && raw.signin === undefined)
  )
    fail(`${at}.clients must be a non-empty list`);
  if (rawClients.length > MAX_CLIENTS)
    fail(`${at}.clients has more than ${MAX_CLIENTS} entries`);
  const clients = rawClients.map((client, i) =>
    clientSetting(client, `${at}.clients[${i}]`, maxLifetimeSec),
  );
  const seen = new Set<string>();
  for (const { id } of clients) {
    if (seen.has(id)) fail(`${at}.clients: id ${id} appears twice`);
    seen.add(id);
  }
  // One IAM identity maps to one client. A role may have one role-wide client and, beside it,
  // clients pinned to distinct exact session names (the pinned one wins for its session).
  const sessions = new Map<string, (string | undefined)[]>();
  for (const { id, auth } of clients) {
    if (auth.method !== "aws-iam") continue;
    const key = `${auth.account}/${auth.role ? `role:${auth.role}` : `user:${auth.user}`}`;
    const names = sessions.get(key) ?? [];
    if (names.includes(auth.sessionName))
      fail(
        `${at}.clients: ${id} repeats another client's AWS identity (same account, ${auth.role ? "role" : "user"} and session name)`,
      );
    sessions.set(key, [...names, auth.sessionName]);
  }
  if (raw.awsIam !== undefined && sessions.size === 0)
    fail(`${at}.awsIam is only for stacks with an aws-iam client`);
  if (sessions.size > 0 && raw.awsIam === undefined)
    fail(
      `${at}.awsIam.stsRegions is required with an aws-iam client: list the STS regions the issuer may call (explicit, never implied)`,
    );
  return {
    publicUrl: publicUrl.origin,
    lifetimeSec,
    maxLifetimeSec,
    clients,
    ...(raw.awsIam === undefined
      ? {}
      : { awsIam: awsIamSettings(raw.awsIam, `${at}.awsIam`) }),
    ...(raw.signin === undefined
      ? {}
      : {
          signin: parseSigninSettings(
            raw.signin,
            `${at}.signin`,
            maxLifetimeSec,
          ),
        }),
  };
}

/** The errtraq-preset issuer among a platform's `issuers`, when it is written out. */
export function errtraqIssuerOf(issuers: unknown): IssuerSettings | undefined {
  if (!Array.isArray(issuers)) return undefined;
  return issuers.find(
    (item): item is IssuerSettings =>
      isRecord(item) && item.preset === "errtraq",
  );
}

/**
 * Message for the first problem in a platform's `tokenIssuer` settings, or undefined. The platform's
 * `issuers` must carry the `errtraq` preset (otherwise the API would reject every issued token);
 * its `maxLifetimeSec` bounds the issuer's. In a stack file, references stand in for their values.
 */
export function tokenIssuerProblem(
  config: { tokenIssuer?: unknown; issuers?: unknown },
  options: { resolved?: boolean; mtls?: boolean } = {},
): string | undefined {
  if (config.tokenIssuer === undefined) return undefined;
  try {
    const errtraq = errtraqIssuerOf(config.issuers);
    if (!errtraq)
      fail(
        'tokenIssuer needs an issuers entry with preset "errtraq": the API trusts the tokens it issues through that entry',
      );
    const value = options.resolved
      ? config.tokenIssuer
      : withoutReferences(config.tokenIssuer).value;
    const cap = errtraq.maxLifetimeSec;
    const parsed = parseTokenIssuerSettings(value, {
      apiMaxLifetimeSec:
        typeof cap === "number" ? cap : ERRTRAQ_DEFAULT_MAX_LIFETIME_SEC,
    });
    // Only a platform that verifies client certificates itself (or reads the edge's verdict) may offer mTLS.
    const mtls = parsed.clients.find((client) =>
      (MTLS_AUTH_METHODS as readonly string[]).includes(client.auth.method),
    );
    if (!options.resolved && isRecord(config.tokenIssuer))
      signinSecretsAreReferences(config.tokenIssuer.signin);
    if (mtls && !options.mtls)
      fail(
        `tokenIssuer client ${mtls.id}: ${mtls.auth.method} is not available on this platform (no verified client certificate source; a forwarded certificate header is never trusted). See .agents-docs/LTM/token-issuer.md (Opt-in mTLS)`,
      );
    return undefined;
  } catch (error) {
    return error instanceof Error ? error.message : "invalid tokenIssuer";
  }
}

/** The sign-in's two secrets must be config references in a stack file, never literals. */
function signinSecretsAreReferences(signin: unknown): void {
  if (!isRecord(signin)) return;
  const checks: (readonly [unknown, string])[] = [];
  for (const provider of ["github", "google"] as const)
    if (isRecord(signin[provider]))
      checks.push([
        signin[provider].clientSecret,
        `tokenIssuer.signin.${provider}.clientSecret`,
      ]);
  // Neither provider named: the parser reports it; the missing secret must not hide that.
  if (checks.length === 0)
    checks.push([undefined, "tokenIssuer.signin.github.clientSecret"]);
  checks.push([signin.sealingKey, "tokenIssuer.signin.sealingKey"]);
  for (const [value, at] of checks)
    if (!isEnvRef(value) && !isVariableRef(value))
      fail(`${at} must be a config reference (env or variable), not a literal`);
}

/** Space separated `scope` parameter to a list; undefined when the parameter is absent. */
export function parseScopeParameter(
  value: string | null | undefined,
): string[] | undefined {
  if (value === null || value === undefined) return undefined;
  return [...new Set(value.split(" ").filter(Boolean))];
}

export type TokenGrant =
  | {
      ok: true;
      org: string;
      scopes: ApiScope[];
      lifetimeSec: number;
    }
  | { ok: false; error: "invalid_scope"; description: string };

/**
 * From a verified client to what the token carries. The ceiling comes from the client's
 * configuration only; a request naming anything outside it is refused (no silent narrowing), a
 * scope the ceiling implies (`SCOPE_IMPLICATIONS`) is inside it, and an absent `scope` means the
 * whole ceiling. The lifetime is the client's (or the issuer's)
 * default, held under the client's cap and the issuer's.
 */
export function resolveTokenGrant(
  settings: Pick<TokenIssuerSettings, "lifetimeSec" | "maxLifetimeSec">,
  client: TokenIssuerClientSetting,
  requested: readonly string[] | undefined,
): TokenGrant {
  let scopes: ApiScope[] = [...client.scopes];
  if (requested !== undefined) {
    if (requested.length === 0)
      return {
        ok: false,
        error: "invalid_scope",
        description: "The scope parameter is empty",
      };
    // A scope the ceiling implies (`event:read` covers `org:read`) is inside it: asking for it
    // alone narrows the token.
    const inside = (scope: string): scope is ApiScope =>
      (API_SCOPES as readonly string[]).includes(scope) &&
      scopeSatisfied(client.scopes, scope as ApiScope);
    if (!requested.every(inside))
      return {
        ok: false,
        error: "invalid_scope",
        description: "A requested scope is outside what the client may obtain",
      };
    scopes = [
      ...client.scopes.filter((scope) => requested.includes(scope)),
      ...API_SCOPES.filter(
        (scope) => requested.includes(scope) && !client.scopes.includes(scope),
      ),
    ];
  }
  const cap = Math.min(
    settings.maxLifetimeSec,
    client.maxLifetimeSec ?? settings.maxLifetimeSec,
  );
  const lifetimeSec = Math.min(cap, client.lifetimeSec ?? settings.lifetimeSec);
  return { ok: true, org: client.org, scopes, lifetimeSec };
}

/** Environment variable that carries the issuer role's settings (JSON) on a function platform. */
export const ISSUER_CONFIG_ENV = "ERRTRAQ_ISSUER_CONFIG";
/** The serialized issuer settings stay well under the 4 KB Lambda environment limit. */
export const MAX_ISSUER_CONFIG_BYTES = 3072;

/**
 * What the issuer role needs besides its signer: the `iss` and `aud` of the tokens it signs (the
 * API's `errtraq` issuer entry, so the two always agree), the API's lifetime cap and the policy
 * (`publicUrl`, lifetimes, the client registry). Delivered as one JSON environment value; it holds
 * public keys and ids only, never a secret.
 */
export interface DeliveredIssuerConfig {
  issuer: string;
  audience: string;
  apiMaxLifetimeSec: number;
  tokenIssuer: Record<string, unknown>;
  /**
   * The `kid`s of the API's `errtraq` issuer entry, when its `jwks` is written out in the stack
   * (a literal key set, as on Kubernetes and Workers). The issuer refuses to start when its signer
   * is not among them. Omitted when the key set is a module output (KMS modules), which is
   * computed from the signing key itself and cannot drift.
   */
  apiKeyIds?: string[];
}

/**
 * The delivered value for a platform config (stack time): the `errtraq` issuer entry names `iss`
 * and `aud`, and its `maxLifetimeSec` bounds the issuer. References stay in place, so the platform
 * module renders them; call `tokenIssuerProblem` first.
 */
export function deliveredIssuerConfig(config: {
  tokenIssuer?: unknown;
  issuers?: unknown;
}): DeliveredIssuerConfig {
  const errtraq = errtraqIssuerOf(config.issuers);
  if (!errtraq || !isRecord(config.tokenIssuer))
    throw new Error(
      'The issuer role needs tokenIssuer settings and an issuers entry with preset "errtraq"',
    );
  const cap = errtraq.maxLifetimeSec;
  const apiKeyIds = literalKeyIds(errtraq.jwks);
  return {
    issuer: errtraq.issuer,
    audience: errtraq.audience || ERRTRAQ_DEFAULT_AUDIENCE,
    apiMaxLifetimeSec:
      typeof cap === "number" ? cap : ERRTRAQ_DEFAULT_MAX_LIFETIME_SEC,
    tokenIssuer: config.tokenIssuer,
    ...(apiKeyIds ? { apiKeyIds } : {}),
  };
}

/** The `kid`s of a literal key set; undefined when it is a reference or not a plain `{ keys }` object. */
function literalKeyIds(jwks: unknown): string[] | undefined {
  if (!isRecord(jwks) || !Array.isArray(jwks.keys) || jwks.keys.length === 0)
    return undefined;
  const ids: string[] = [];
  for (const key of jwks.keys) {
    if (!isRecord(key) || typeof key.kid !== "string" || !key.kid)
      return undefined;
    ids.push(key.kid);
  }
  return ids;
}

/**
 * Start-up check of the issuer: the API verifies tokens against the key set in its `errtraq` issuer
 * entry only, so a signer whose `kid` is not listed there would have every issued token refused.
 * Fails at initialization rather than at the first client. A no-op when the key set was not known
 * at stack time (`apiKeyIds` absent).
 */
export function assertSignerListed(
  signer: { kid: string },
  apiKeyIds: readonly string[] | undefined,
): void {
  if (apiKeyIds !== undefined && !apiKeyIds.includes(signer.kid))
    throw new Error(
      `The signer's key id ${signer.kid} is not listed in the jwks of the API's errtraq issuer entry (it lists ${apiKeyIds.join(", ")}): the API would refuse every token this issuer signs`,
    );
}

/** JSON size of the delivered value with each reference counted as a 256-byte placeholder. */
export function deliveredIssuerConfigBytes(
  value: DeliveredIssuerConfig,
): number {
  return new TextEncoder().encode(
    JSON.stringify(withoutReferences(value).value),
  ).length;
}

/** Parse what the function platform delivered: the resolved settings and the token identity. */
export function parseDeliveredIssuerConfig(text: string | undefined): {
  issuer: string;
  audience: string;
  settings: TokenIssuerSettings;
  apiKeyIds?: string[];
} {
  if (text === undefined || text === "")
    throw new Error(`${ISSUER_CONFIG_ENV} is not set`);
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Error(`${ISSUER_CONFIG_ENV} is not valid JSON`);
  }
  if (!isRecord(raw)) throw new Error(`${ISSUER_CONFIG_ENV} must be an object`);
  exactKeys(
    raw,
    ["issuer", "audience", "apiMaxLifetimeSec", "tokenIssuer", "apiKeyIds"],
    ISSUER_CONFIG_ENV,
  );
  if (
    typeof raw.issuer !== "string" ||
    !raw.issuer.startsWith(ERRTRAQ_ISSUER_PREFIX)
  )
    throw new Error(`${ISSUER_CONFIG_ENV}.issuer must be an errtraq issuer`);
  if (typeof raw.audience !== "string" || !raw.audience)
    throw new Error(`${ISSUER_CONFIG_ENV}.audience is required`);
  const settings = parseTokenIssuerSettings(raw.tokenIssuer, {
    apiMaxLifetimeSec:
      typeof raw.apiMaxLifetimeSec === "number"
        ? raw.apiMaxLifetimeSec
        : ERRTRAQ_DEFAULT_MAX_LIFETIME_SEC,
  });
  let apiKeyIds: string[] | undefined;
  if (raw.apiKeyIds !== undefined) {
    if (
      !Array.isArray(raw.apiKeyIds) ||
      raw.apiKeyIds.length === 0 ||
      !raw.apiKeyIds.every((item) => typeof item === "string" && item)
    )
      throw new Error(
        `${ISSUER_CONFIG_ENV}.apiKeyIds must be a non-empty list of key ids`,
      );
    apiKeyIds = raw.apiKeyIds as string[];
  }
  return {
    issuer: raw.issuer,
    audience: raw.audience,
    settings,
    ...(apiKeyIds ? { apiKeyIds } : {}),
  };
}
