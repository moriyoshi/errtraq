import type { EnvRef, OutputRef, VariableRef } from "./stack-model.js";
import { isEnvRef, isOutputRef, isVariableRef } from "./stack-model.js";

/** Algorithms the JWT verifier in `http` implements. */
export const JWT_ALGORITHMS = ["RS256", "ES256", "PS256"] as const;
export type JwtAlgorithm = (typeof JWT_ALGORITHMS)[number];
const MAX_LIFETIME_SEC = 30 * 24 * 3600;
/**
 * Upper bound of an issuer's `clockSkewSec`. The same number as `MAX_CLOCK_SKEW_SEC` in
 * `packages/http/src/jwt.ts`, which cannot be imported here (`core` does not depend on `http`);
 * the verifier enforces it again.
 */
export const MAX_ISSUER_CLOCK_SKEW_SEC = 300;
const MAX_ISSUERS = 20;
/** Plain HTTP is accepted for loopback hosts only (local development and tests). */
function isLoopbackHttp(url: URL): boolean {
  return (
    url.protocol === "http:" &&
    ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)
  );
}

/** Scopes the API actually checks. Grants naming anything else are rejected. */
export const API_SCOPES = [
  "event:read",
  "event:write",
  "org:read",
  "project:read",
  "erasure:read",
  "erasure:write",
  "alerts:read",
  "alerts:write",
  "release:write",
  "project:admin",
] as const;
export type ApiScope = (typeof API_SCOPES)[number];
/**
 * The one implication table: a scope on the left also satisfies each scope on the right.
 * `event:read` keeps granting the organization and project metadata reads it always did, so
 * every existing grant and token works unchanged; a token may carry `org:read` and/or
 * `project:read` alone and then reaches only those endpoints. `event:write` keeps covering release
 * and source map uploads through `release:write`, which a CI token may carry alone to reach the
 * release surface only. The erasure, alerts and `project:admin` scopes are never implied (they appear on neither side).
 */
export const SCOPE_IMPLICATIONS: Readonly<
  Partial<Record<ApiScope, readonly ApiScope[]>>
> = {
  "event:read": ["org:read", "project:read"],
  "event:write": ["release:write"],
};
/** True when `held` contains `needed` itself or a scope that implies it. */
export function scopeSatisfied(
  held: readonly string[],
  needed: ApiScope,
): boolean {
  return held.some(
    (scope) =>
      scope === needed ||
      (SCOPE_IMPLICATIONS[scope as ApiScope] ?? []).includes(needed),
  );
}
/**
 * What a minted token carries unless it asks for more. The erasure and alerts scopes are never
 * implied: a request erases data for good, and its ledger names subjects until it is done; an
 * alert rule decides what leaves the server and where (M7c, D6).
 */
export const DEFAULT_API_SCOPES = ["event:read", "event:write"] as const;

/** A value that may be a config reference where the stack file is written. */
export type Refable<T> = T extends OutputRef | EnvRef | VariableRef
  ? T
  : T extends string
    ? T | EnvRef | VariableRef
    : T extends readonly (infer U)[]
      ? Refable<U>[]
      : T extends object
        ? { [K in keyof T]: Refable<T[K]> }
        : T;

/**
 * A claim to read. A plain string is one top-level claim, matched by its exact key (so
 * `kubernetes.io` is the single key of that name, never a path). A non-empty array is a path
 * into nested objects: `["kubernetes.io", "namespace"]`. There is no dotted or escaped syntax.
 */
export type ClaimPath = string | string[];
/** A value a claim can be compared with. The comparison is type-strict: "true" is not true. */
export type ClaimValue = string | number | boolean;
export interface ClaimMatch {
  claim: ClaimPath;
  /** Matches when the claim equals it or is an array containing it. No wildcards. */
  value: ClaimValue;
}
export interface GrantSetting {
  /** The claim to read (see `ClaimPath`). With `value`; both or neither. */
  claim?: ClaimPath;
  /** Matches when the claim equals it or is an array containing it. No wildcards. */
  value?: ClaimValue;
  /** More conditions; the grant matches only when its own claim/value (if any) and all of these match. */
  all?: ClaimMatch[];
  /** Organization slug, resolved at request time. */
  org: string;
  scopes: ApiScope[];
}
export interface TokenUseSetting {
  claim: string;
  value: string;
}
/** Issuer presets: defaults and rules for a family of issuers. */
export const ISSUER_PRESETS = [
  "github-actions",
  "gitlab",
  "errtraq",
  "supabase",
] as const;
export type IssuerPreset = (typeof ISSUER_PRESETS)[number];
/** Issuer of GitHub Actions OIDC tokens (GitHub Enterprise Server uses `https://<host>/_services/token`). */
export const GITHUB_ACTIONS_ISSUER =
  "https://token.actions.githubusercontent.com";
/** Shape of a Supabase project reference (the subdomain of `<ref>.supabase.co`). */
const SUPABASE_PROJECT_REF = /^[a-z0-9]{1,63}$/;
/** Issuer of a Supabase project's Auth (GoTrue) tokens: `https://<ref>.supabase.co/auth/v1`. */
export function supabaseIssuer(projectRef: string): string {
  return `https://${projectRef}.supabase.co/auth/v1`;
}
/** Key set URL of a Supabase project; only projects on asymmetric signing keys publish keys. */
export function supabaseJwksUri(projectRef: string): string {
  return `${supabaseIssuer(projectRef)}/.well-known/jwks.json`;
}
/** Default audience of errtraq-signed JWTs. */
export const ERRTRAQ_DEFAULT_AUDIENCE = "errtraq";
/** Prefix of the fixed issuer string of errtraq-signed JWTs (`errtraq:<stack name>`). */
export const ERRTRAQ_ISSUER_PREFIX = "errtraq:";
/** Longest lifetime an errtraq-signed JWT may be given (a static secret without revocation). */
export const ERRTRAQ_MAX_LIFETIME_SEC = 90 * 24 * 3600;
/** Default cap on an errtraq-signed JWT's lifetime. */
export const ERRTRAQ_DEFAULT_MAX_LIFETIME_SEC = 24 * 3600;
/**
 * One trusted JWT issuer: a Bearer JWT is verified against exactly the issuer whose `issuer`
 * equals the token's `iss`, with that issuer's keys and rules and no other's. External OIDC
 * issuers, CI presets, errtraq-signed JWTs and the development issuer are all this shape.
 */
export interface IssuerSettings {
  preset?: IssuerPreset;
  /**
   * Supabase preset only: the project reference (`abcdefghijklmnopqrst`), from which the issuer
   * and key set URL derive. Consumed during parsing: a resolved issuer does not carry it.
   */
  projectRef?: string;
  /** Exact `iss`; HTTPS (plain HTTP only for loopback). `errtraq:<stack>` for the errtraq preset. */
  issuer: string;
  /** Required value of the audience claim. */
  audience: string;
  /** Claim holding it; `aud` by default (Cognito access tokens: `client_id`). */
  audienceClaim?: string;
  /** Explicit key set URL; absent means OpenID discovery from the issuer. */
  jwksUri?: string;
  /** Inline key set, for functions without egress to the IdP. Required by the errtraq preset. */
  jwks?: { keys: Record<string, unknown>[] };
  algorithms?: JwtAlgorithm[];
  /** Insist on a token kind, e.g. `{ claim: "token_use", value: "access" }`. */
  tokenUse?: TokenUseSetting;
  /** Accepted `typ` header values, e.g. `["at+jwt"]`. */
  typ?: string[];
  maxLifetimeSec?: number;
  /**
   * Tolerated clock difference for `exp`, `nbf` and `iat`, in whole seconds from 0 to 300.
   * Absent means 60. Lower values refuse an expired token sooner and tolerate less drift.
   */
  clockSkewSec?: number;
  /** Seconds since the epoch: tokens issued (`iat`) before it are rejected. */
  notBefore?: number;
  /** Claim-to-grant rules. Absent for the errtraq preset, whose grants come from the token. */
  grants?: GrantSetting[];
}
/** The single-issuer setting of earlier releases (`oidc`): an issuer without a preset. */
export type OidcSettings = IssuerSettings;
export const SIGNED_PROXY_PRESETS = [
  "google-iap",
  "cloudflare-access",
  "aws-alb",
  "pomerium",
  "generic",
] as const;
export type SignedProxyPreset = (typeof SIGNED_PROXY_PRESETS)[number];
/** Identity asserted by a proxy as a signed JWT in a named header. */
export interface SignedProxySettings {
  kind: "signed";
  preset?: SignedProxyPreset;
  header?: string;
  issuer?: string;
  audience?: string;
  /** AWS ALB ARN the `signer` header field must equal. */
  signer?: string;
  /** Cloudflare Access team name (`<team>.cloudflareaccess.com`). */
  team?: string;
  jwksUri?: string;
  jwks?: { keys: Record<string, unknown>[] };
  /** Per-`kid` PEM endpoint with a `{kid}` placeholder (AWS ALB). */
  keyUrl?: string;
  algorithms?: JwtAlgorithm[];
  tokenUse?: TokenUseSetting;
  typ?: string[];
  maxLifetimeSec?: number;
  /** Treat the proxy-asserted `email` as verified (the proxy only asserts verified accounts). */
  assumeEmailVerified?: boolean;
  grants: GrantSetting[];
}
export interface HeaderMapping {
  header: string;
  claim: string;
  /** Comma separated list (groups). */
  list?: boolean;
}
export const UNSIGNED_PROXY_PRESETS = [
  "oauth2-proxy",
  "azure-app-service",
  "custom",
] as const;
export type UnsignedProxyPreset = (typeof UNSIGNED_PROXY_PRESETS)[number];
/**
 * Plain identity headers. Forgeable by anyone who reaches the origin, so they need
 * `trustUnsignedHeaders: true` and a shared secret header the proxy injects.
 */
export interface UnsignedProxySettings {
  kind: "unsigned";
  trustUnsignedHeaders: true;
  preset?: UnsignedProxyPreset;
  /** Header the proxy sets to the shared secret on every request. */
  secretHeader: string;
  /** The secret itself; a config reference in the stack file, never a literal. */
  secret: string;
  mapping?: HeaderMapping[];
  /** Treat `email` as verified. */
  emailVerified?: boolean;
  grants: GrantSetting[];
}
export type ProxySettings = SignedProxySettings | UnsignedProxySettings;
/** The runtime sign-in settings. `oidc` of earlier releases is folded into `issuers`. */
export interface AuthSettings {
  issuers: IssuerSettings[];
  proxy?: ProxySettings;
}
/** What a stack file or `ERRTRAQ_AUTH_CONFIG` may hold: `oidc` is the deprecated one-issuer form. */
export type IssuerSettingsInput = Omit<IssuerSettings, "issuer" | "jwks"> & {
  /** Optional for presets that derive it (`github-actions`, `supabase` with `projectRef`). */
  issuer?: string;
  /**
   * Inline key set. The errtraq preset of a stack with a KMS signer takes the signer module's
   * output (`signerPublicJwks()`), which only the platforms that run the issuer role render.
   */
  jwks?: IssuerSettings["jwks"] | OutputRef | VariableRef;
};
export interface AuthSettingsRaw {
  issuers?: IssuerSettingsInput[];
  /** @deprecated Use `issuers`; accepted as a one-element list. */
  oidc?: IssuerSettingsInput;
  proxy?: ProxySettings;
}
export type AuthSettingsInput = Refable<AuthSettingsRaw>;

const HEADER_NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;
const SLUG = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const MAX_GRANTS = 50;
/** Bounds of a grant's `all` list and of a nested claim path. */
export const MAX_GRANT_CONDITIONS = 10;
export const MAX_CLAIM_PATH_DEPTH = 5;
const MIN_SECRET_LENGTH = 16;
/** Stands in for a config reference while validating a stack file. */
export const REFERENCE_PLACEHOLDER = "https://reference.invalid";

function fail(message: string): never {
  throw new Error(message);
}
function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}
function exactKeys(
  value: Record<string, unknown>,
  allowed: string[],
  at: string,
) {
  for (const key of Object.keys(value))
    if (!allowed.includes(key)) fail(`${at}: unknown setting ${key}`);
}
function str(value: unknown, at: string, max = 2048): string {
  if (typeof value !== "string" || !value || value.length > max)
    fail(`${at} must be a non-empty string`);
  return value;
}
function optionalStr(value: unknown, at: string): string | undefined {
  return value === undefined ? undefined : str(value, at);
}
/** Exact issuer / URL: HTTPS, or HTTP on a loopback host, no credentials, query or fragment. */
export function checkHttpsUrl(
  value: string,
  at: string,
  keepPath = true,
): void {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`${at} must be a URL`);
  }
  if (url.protocol !== "https:" && !isLoopbackHttp(url))
    fail(`${at} must be an HTTPS URL`);
  if (url.username || url.password || url.hash || value.endsWith("#"))
    fail(`${at} must not carry credentials or a fragment`);
  if (!keepPath && url.pathname !== "/") fail(`${at} must not have a path`);
}
function checkIssuer(value: string, at: string): void {
  checkHttpsUrl(value, at);
  // `iss` is matched exactly, so an issuer that does not round-trip would never match.
  if (new URL(value).search) fail(`${at} must not carry a query`);
  if (value.includes("*")) fail(`${at} must not contain a wildcard`);
}
function algorithms(value: unknown, at: string): JwtAlgorithm[] | undefined {
  if (value === undefined) return undefined;
  if (
    !Array.isArray(value) ||
    value.length === 0 ||
    !value.every((a) => (JWT_ALGORITHMS as readonly unknown[]).includes(a))
  )
    fail(`${at} must be a non-empty list of ${JWT_ALGORITHMS.join(", ")}`);
  return value as JwtAlgorithm[];
}
function tokenUse(value: unknown, at: string): TokenUseSetting | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) return fail(`${at} must be an object`);
  exactKeys(value, ["claim", "value"], at);
  return {
    claim: str(value.claim, `${at}.claim`, 100),
    value: str(value.value, `${at}.value`, 100),
  };
}
function typList(value: unknown, at: string): string[] | undefined {
  if (value === undefined) return undefined;
  if (
    !Array.isArray(value) ||
    value.length === 0 ||
    !value.every((t) => typeof t === "string" && t)
  )
    fail(`${at} must be a non-empty list of strings`);
  return value as string[];
}
function lifetime(
  value: unknown,
  at: string,
  max = MAX_LIFETIME_SEC,
): number | undefined {
  if (value === undefined) return undefined;
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < 60 ||
    value > max
  )
    fail(`${at} must be an integer number of seconds from 60 to ${max}`);
  return value;
}
function inlineJwks(value: unknown, at: string): IssuerSettings["jwks"] {
  if (value === undefined) return undefined;
  if (
    !isRecord(value) ||
    !Array.isArray(value.keys) ||
    value.keys.length === 0 ||
    !value.keys.every(isRecord)
  )
    fail(`${at} must be { keys: [...] } with at least one key`);
  return value as IssuerSettings["jwks"];
}
function claimPath(value: unknown, at: string): ClaimPath {
  if (typeof value === "string") return str(value, at, 100);
  if (!Array.isArray(value) || value.length === 0)
    return fail(
      `${at} must be a claim name or a non-empty list of claim names`,
    );
  if (value.length > MAX_CLAIM_PATH_DEPTH)
    fail(`${at} has more than ${MAX_CLAIM_PATH_DEPTH} segments`);
  return value.map((seg, i) => str(seg, `${at}[${i}]`, 100));
}
function claimValue(value: unknown, at: string): ClaimValue {
  if (typeof value === "number") {
    if (!Number.isFinite(value)) fail(`${at} must be a finite number`);
    return value;
  }
  if (typeof value === "boolean") return value;
  const val = str(value, at, 256);
  if (val.includes("*") || val.includes("?"))
    fail(`${at} must not contain wildcards`);
  return val;
}
function claimMatches(value: unknown, at: string): ClaimMatch[] {
  if (!Array.isArray(value) || value.length === 0)
    return fail(`${at} must be a non-empty list`);
  if (value.length > MAX_GRANT_CONDITIONS)
    fail(`${at} has more than ${MAX_GRANT_CONDITIONS} entries`);
  return value.map((raw, i): ClaimMatch => {
    const where = `${at}[${i}]`;
    if (!isRecord(raw)) return fail(`${where} must be an object`);
    exactKeys(raw, ["claim", "value"], where);
    if (raw.claim === undefined || raw.value === undefined)
      fail(`${where} needs both claim and value`);
    return {
      claim: claimPath(raw.claim, `${where}.claim`),
      value: claimValue(raw.value, `${where}.value`),
    };
  });
}
function grants(value: unknown, at: string): GrantSetting[] {
  if (!Array.isArray(value) || value.length === 0)
    fail(`${at} must be a non-empty list`);
  if (value.length > MAX_GRANTS)
    fail(`${at} has more than ${MAX_GRANTS} entries`);
  return value.map((raw, i): GrantSetting => {
    const where = `${at}[${i}]`;
    if (!isRecord(raw)) return fail(`${where} must be an object`);
    exactKeys(raw, ["claim", "value", "all", "org", "scopes"], where);
    if ((raw.claim === undefined) !== (raw.value === undefined))
      fail(`${where}.claim and ${where}.value go together`);
    if (raw.claim === undefined && raw.all === undefined)
      fail(`${where} needs claim and value, or all`);
    const own =
      raw.claim !== undefined
        ? {
            claim: claimPath(raw.claim, `${where}.claim`),
            value: claimValue(raw.value, `${where}.value`),
          }
        : {};
    const all =
      raw.all !== undefined ? claimMatches(raw.all, `${where}.all`) : undefined;
    const org = str(raw.org, `${where}.org`, 100);
    if (!SLUG.test(org)) fail(`${where}.org is not a valid organization slug`);
    if (
      !Array.isArray(raw.scopes) ||
      raw.scopes.length === 0 ||
      !raw.scopes.every((s) => (API_SCOPES as readonly unknown[]).includes(s))
    )
      fail(
        `${where}.scopes must be a non-empty subset of ${API_SCOPES.join(", ")}`,
      );
    return {
      ...own,
      ...(all ? { all } : {}),
      org,
      scopes: [...new Set(raw.scopes as ApiScope[])],
    };
  });
}
/** The claim a path selects, or undefined when any step is missing or not an object. */
export function claimAt(
  claims: Readonly<Record<string, unknown>>,
  path: ClaimPath,
): unknown {
  const segments = typeof path === "string" ? [path] : path;
  let current: unknown = claims;
  for (const seg of segments) {
    if (
      typeof current !== "object" ||
      current === null ||
      Array.isArray(current) ||
      !Object.hasOwn(current, seg)
    )
      return undefined;
    current = (current as Record<string, unknown>)[seg];
  }
  return current;
}
function claimMatch(
  claims: Readonly<Record<string, unknown>>,
  path: ClaimPath,
  want: ClaimValue,
  emailTrusted: boolean,
): boolean {
  const value = claimAt(claims, path);
  const single =
    typeof path === "string" ? path : path.length === 1 ? path[0] : undefined;
  if (single === "email") {
    // An email is compared case-insensitively and only when verified (or the issuer is trusted).
    if (claims.email_verified !== true && !emailTrusted) return false;
    return typeof want === "string" && typeof value === "string"
      ? value.toLowerCase() === want.toLowerCase()
      : false;
  }
  return Array.isArray(value) ? value.includes(want) : value === want;
}
/** Whether a grant's conditions all hold for verified claims (org and scopes are not looked at). */
export function grantMatches(
  grant: Pick<GrantSetting, "claim" | "value" | "all">,
  claims: Readonly<Record<string, unknown>>,
  emailTrusted: boolean,
): boolean {
  if (
    grant.claim !== undefined &&
    grant.value !== undefined &&
    !claimMatch(claims, grant.claim, grant.value, emailTrusted)
  )
    return false;
  for (const c of grant.all ?? [])
    if (!claimMatch(claims, c.claim, c.value, emailTrusted)) return false;
  // A grant with no condition at all never matches (validation refuses it; this is the backstop).
  return grant.claim !== undefined || (grant.all?.length ?? 0) > 0;
}
function headerName(value: unknown, at: string): string {
  const name = str(value, at, 64).toLowerCase();
  if (!HEADER_NAME.test(name)) fail(`${at} is not a valid header name`);
  if (name === "authorization" || name === "cookie")
    fail(`${at} must not be ${name}`);
  return name;
}

const ERRTRAQ_ISSUER = /^errtraq:[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
/** `clockSkewSec`: an integer from 0 to `MAX_ISSUER_CLOCK_SKEW_SEC`; 0 is valid (no tolerance). */
function clockSkewOf(value: unknown, at: string): number | undefined {
  if (value === undefined) return undefined;
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < 0 ||
    value > MAX_ISSUER_CLOCK_SKEW_SEC
  )
    fail(
      `${at} must be an integer number of seconds from 0 to ${MAX_ISSUER_CLOCK_SKEW_SEC}`,
    );
  return value;
}
/** `notBefore` as seconds since the epoch, from seconds or an ISO 8601 timestamp. */
function notBeforeOf(value: unknown, at: string): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value === "number" && Number.isInteger(value) && value > 0)
    return value;
  if (typeof value === "string") {
    const ms = Date.parse(value);
    if (Number.isFinite(ms)) return Math.floor(ms / 1000);
  }
  return fail(`${at} must be seconds since the epoch or an ISO 8601 timestamp`);
}

/**
 * Validate one issuer and apply its preset's defaults and rules, so the verifier sees a fully
 * resolved shape. Idempotent: a resolved issuer parses to itself.
 */
export function parseIssuerSettings(
  raw: unknown,
  at = "issuers[0]",
): IssuerSettings {
  if (!isRecord(raw)) return fail(`${at} must be an object`);
  exactKeys(
    raw,
    [
      "preset",
      "projectRef",
      "issuer",
      "audience",
      "audienceClaim",
      "jwksUri",
      "jwks",
      "algorithms",
      "tokenUse",
      "typ",
      "maxLifetimeSec",
      "clockSkewSec",
      "notBefore",
      "grants",
    ],
    at,
  );
  const preset = raw.preset as IssuerPreset | undefined;
  if (preset !== undefined && !ISSUER_PRESETS.includes(preset))
    fail(`${at}.preset must be one of ${ISSUER_PRESETS.join(", ")}`);
  const projectRef = optionalStr(raw.projectRef, `${at}.projectRef`);
  if (projectRef !== undefined && preset !== "supabase")
    fail(`${at}.projectRef is only for the supabase preset`);
  if (preset === "supabase") {
    if (projectRef !== undefined && raw.issuer !== undefined)
      fail(`${at}: set projectRef or issuer, not both`);
    if (projectRef === undefined && raw.issuer === undefined)
      fail(
        `${at}.projectRef (or issuer, https://<ref>.supabase.co/auth/v1) is required for the supabase preset`,
      );
    if (
      projectRef !== undefined &&
      projectRef !== REFERENCE_PLACEHOLDER &&
      !SUPABASE_PROJECT_REF.test(projectRef)
    )
      fail(
        `${at}.projectRef must be the project reference (lowercase letters and digits), not a URL`,
      );
  }
  const issuerRaw =
    raw.issuer ??
    (preset === "github-actions" ? GITHUB_ACTIONS_ISSUER : undefined) ??
    (projectRef === REFERENCE_PLACEHOLDER
      ? REFERENCE_PLACEHOLDER
      : projectRef !== undefined
        ? supabaseIssuer(projectRef)
        : undefined);
  const issuer = str(issuerRaw, `${at}.issuer`);
  if (preset === "errtraq") {
    if (!ERRTRAQ_ISSUER.test(issuer) && issuer !== REFERENCE_PLACEHOLDER)
      fail(
        `${at}.issuer must look like errtraq:<stack name> for the errtraq preset`,
      );
  } else checkIssuer(issuer, `${at}.issuer`);
  if (
    preset === "supabase" &&
    issuer !== REFERENCE_PLACEHOLDER &&
    !/^https:\/\/[a-z0-9]{1,63}\.supabase\.co\/auth\/v1$/.test(issuer)
  )
    fail(
      `${at}.issuer must look like https://<project ref>.supabase.co/auth/v1 for the supabase preset (a custom domain: use the generic issuer, without the preset)`,
    );
  let jwksUri = optionalStr(raw.jwksUri, `${at}.jwksUri`);
  // Supabase serves its OpenID discovery document inconsistently across projects; the key set URL is fixed.
  if (preset === "supabase" && !jwksUri && !raw.jwks)
    jwksUri =
      issuer === REFERENCE_PLACEHOLDER
        ? REFERENCE_PLACEHOLDER
        : `${issuer}/.well-known/jwks.json`;
  if (jwksUri) checkHttpsUrl(jwksUri, `${at}.jwksUri`);
  const jwks = inlineJwks(raw.jwks, `${at}.jwks`);
  if (jwksUri && jwks) fail(`${at}: set jwksUri or jwks, not both`);
  const audienceClaim = optionalStr(raw.audienceClaim, `${at}.audienceClaim`);
  if (
    preset === "supabase" &&
    Array.isArray(raw.algorithms) &&
    raw.algorithms.some((a) => typeof a === "string" && /^HS\d+$/.test(a))
  )
    fail(
      `${at}.algorithms: HS256 (the legacy JWT secret) cannot be verified from a key set and is not supported; in the Supabase dashboard (Authentication, JWT Signing Keys) migrate the project to asymmetric signing keys (ES256 or RS256)`,
    );
  let algs = algorithms(raw.algorithms, `${at}.algorithms`);
  const use = tokenUse(raw.tokenUse, `${at}.tokenUse`);
  const typ = typList(raw.typ, `${at}.typ`);
  const maxLifetimeSec = lifetime(
    raw.maxLifetimeSec,
    `${at}.maxLifetimeSec`,
    preset === "errtraq" ? ERRTRAQ_MAX_LIFETIME_SEC : MAX_LIFETIME_SEC,
  );
  const clockSkewSec = clockSkewOf(raw.clockSkewSec, `${at}.clockSkewSec`);
  const notBefore = notBeforeOf(raw.notBefore, `${at}.notBefore`);
  let audience = optionalStr(raw.audience, `${at}.audience`);
  let grantList: GrantSetting[] | undefined;
  if (preset === "errtraq") {
    if (!jwks)
      fail(`${at}.jwks is required for the errtraq preset (the public keys)`);
    if (raw.grants !== undefined)
      fail(
        `${at}.grants is not allowed for the errtraq preset: its grants come from the token's org and scope claims`,
      );
    if (audienceClaim)
      fail(`${at}.audienceClaim is not allowed for the errtraq preset`);
    if (use) fail(`${at}.tokenUse is not allowed for the errtraq preset`);
    algs ??= ["ES256"];
    if (algs.some((a) => a !== "ES256"))
      fail(`${at}.algorithms must be ["ES256"] for the errtraq preset`);
    audience ??= ERRTRAQ_DEFAULT_AUDIENCE;
  } else {
    if (!audience)
      fail(
        preset
          ? preset === "supabase"
            ? `${at}.audience is required for the supabase preset: Supabase tokens carry the audience "authenticated" for every project and user, so name the audience you check explicitly`
            : `${at}.audience is required for the ${preset} preset: set the audience your CI job requests`
          : `${at}.audience must be a non-empty string`,
      );
    grantList = grants(raw.grants, `${at}.grants`);
    if (preset === "github-actions" || preset === "gitlab") algs ??= ["RS256"];
    if (preset === "supabase") {
      // Only asymmetric signing keys can be verified from a key set. The legacy HS256 shared
      // secret cannot, and must never be pasted into a stack.
      algs ??= ["ES256", "RS256"];
      if (algs.some((a) => a !== "ES256" && a !== "RS256"))
        fail(
          `${at}.algorithms must be ES256 and/or RS256 for the supabase preset (Supabase signs with asymmetric keys)`,
        );
    }
  }
  const checkedAudience = str(audience, `${at}.audience`, 512);
  return {
    ...(preset ? { preset } : {}),
    issuer,
    audience: checkedAudience,
    ...(audienceClaim ? { audienceClaim } : {}),
    ...(jwksUri ? { jwksUri } : {}),
    ...(jwks ? { jwks } : {}),
    ...(algs ? { algorithms: algs } : {}),
    ...(use ? { tokenUse: use } : {}),
    ...(typ ? { typ } : {}),
    ...(maxLifetimeSec ? { maxLifetimeSec } : {}),
    ...(clockSkewSec === undefined ? {} : { clockSkewSec }),
    ...(notBefore ? { notBefore } : {}),
    ...(grantList ? { grants: grantList } : {}),
  };
}
/** The deprecated single-issuer form. */
export function parseOidcSettings(raw: unknown): IssuerSettings {
  return parseIssuerSettings(raw, "oidc");
}
function parseIssuers(raw: unknown): IssuerSettings[] {
  if (!Array.isArray(raw) || raw.length > MAX_ISSUERS)
    fail(`issuers must be a list of at most ${MAX_ISSUERS} issuers`);
  const out = (raw as unknown[]).map((item, i) =>
    parseIssuerSettings(item, `issuers[${i}]`),
  );
  return out;
}

function parseSignedProxy(raw: Record<string, unknown>): SignedProxySettings {
  exactKeys(
    raw,
    [
      "kind",
      "preset",
      "header",
      "issuer",
      "audience",
      "signer",
      "team",
      "jwksUri",
      "jwks",
      "keyUrl",
      "algorithms",
      "tokenUse",
      "typ",
      "maxLifetimeSec",
      "assumeEmailVerified",
      "grants",
    ],
    "proxy",
  );
  const preset = (raw.preset ?? "generic") as SignedProxyPreset;
  if (!SIGNED_PROXY_PRESETS.includes(preset))
    fail(`proxy.preset must be one of ${SIGNED_PROXY_PRESETS.join(", ")}`);
  const out: SignedProxySettings = {
    kind: "signed",
    preset,
    grants: grants(raw.grants, "proxy.grants"),
  };
  if (raw.header !== undefined)
    out.header = headerName(raw.header, "proxy.header");
  if (raw.issuer !== undefined) {
    out.issuer = str(raw.issuer, "proxy.issuer");
    // Pomerium's issuer is a bare hostname, the others are URLs.
    if (preset !== "pomerium") checkIssuer(out.issuer, "proxy.issuer");
  }
  if (raw.audience !== undefined)
    out.audience = str(raw.audience, "proxy.audience", 512);
  if (raw.signer !== undefined)
    out.signer = str(raw.signer, "proxy.signer", 512);
  if (raw.team !== undefined) {
    out.team = str(raw.team, "proxy.team", 63);
    if (!/^[a-z0-9-]+$/i.test(out.team) && out.team !== REFERENCE_PLACEHOLDER)
      fail("proxy.team must be the Cloudflare team name only");
  }
  if (raw.jwksUri !== undefined) {
    out.jwksUri = str(raw.jwksUri, "proxy.jwksUri");
    checkHttpsUrl(out.jwksUri, "proxy.jwksUri");
  }
  const jwks = inlineJwks(raw.jwks, "proxy.jwks");
  if (jwks) out.jwks = jwks;
  if (out.jwksUri && out.jwks) fail("proxy: set jwksUri or jwks, not both");
  if (raw.keyUrl !== undefined) {
    out.keyUrl = str(raw.keyUrl, "proxy.keyUrl");
    if (!out.keyUrl.includes("{kid}"))
      fail("proxy.keyUrl needs a {kid} placeholder");
    checkHttpsUrl(out.keyUrl.replace("{kid}", "kid"), "proxy.keyUrl");
  }
  const algs = algorithms(raw.algorithms, "proxy.algorithms");
  if (algs) out.algorithms = algs;
  const use = tokenUse(raw.tokenUse, "proxy.tokenUse");
  if (use) out.tokenUse = use;
  const typ = typList(raw.typ, "proxy.typ");
  if (typ) out.typ = typ;
  const life = lifetime(raw.maxLifetimeSec, "proxy.maxLifetimeSec");
  if (life) out.maxLifetimeSec = life;
  if (raw.assumeEmailVerified !== undefined) {
    if (typeof raw.assumeEmailVerified !== "boolean")
      fail("proxy.assumeEmailVerified must be a boolean");
    out.assumeEmailVerified = raw.assumeEmailVerified;
  }
  // Every preset must bind the assertion to this deployment: an audience, or an ALB signer.
  if (!out.audience && !out.signer)
    fail("proxy: audience (or, for aws-alb, signer) is required");
  if (preset === "aws-alb" && !out.signer)
    fail("proxy.signer is required for aws-alb");
  if (preset === "cloudflare-access" && !out.team && !out.issuer)
    fail("proxy.team (or issuer) is required for cloudflare-access");
  if (preset === "generic") {
    if (!out.header) fail("proxy.header is required for the generic preset");
    if (!out.jwks && !out.jwksUri && !out.keyUrl && !out.issuer)
      fail(
        "proxy: the generic preset needs jwks, jwksUri, keyUrl or an issuer",
      );
  }
  if (preset === "pomerium" && !out.jwksUri && !out.jwks && !out.audience)
    fail("proxy: pomerium needs audience (the service domain) or jwksUri");
  return out;
}

function parseUnsignedProxy(
  raw: Record<string, unknown>,
): UnsignedProxySettings {
  exactKeys(
    raw,
    [
      "kind",
      "trustUnsignedHeaders",
      "preset",
      "secretHeader",
      "secret",
      "mapping",
      "emailVerified",
      "grants",
    ],
    "proxy",
  );
  if (raw.trustUnsignedHeaders !== true)
    fail("proxy: unsigned identity headers need trustUnsignedHeaders: true");
  const preset = (raw.preset ?? "custom") as UnsignedProxyPreset;
  if (!UNSIGNED_PROXY_PRESETS.includes(preset))
    fail(`proxy.preset must be one of ${UNSIGNED_PROXY_PRESETS.join(", ")}`);
  const secret = str(raw.secret, "proxy.secret", 512);
  if (secret.length < MIN_SECRET_LENGTH)
    fail(`proxy.secret must be at least ${MIN_SECRET_LENGTH} characters`);
  const out: UnsignedProxySettings = {
    kind: "unsigned",
    trustUnsignedHeaders: true,
    preset,
    secretHeader: headerName(raw.secretHeader, "proxy.secretHeader"),
    secret,
    grants: grants(raw.grants, "proxy.grants"),
  };
  if (raw.mapping !== undefined) {
    if (
      !Array.isArray(raw.mapping) ||
      raw.mapping.length === 0 ||
      raw.mapping.length > 20
    )
      fail("proxy.mapping must be a list of 1 to 20 entries");
    out.mapping = raw.mapping.map((m, i): HeaderMapping => {
      if (!isRecord(m)) return fail(`proxy.mapping[${i}] must be an object`);
      exactKeys(m, ["header", "claim", "list"], `proxy.mapping[${i}]`);
      return {
        header: headerName(m.header, `proxy.mapping[${i}].header`),
        claim: str(m.claim, `proxy.mapping[${i}].claim`, 100),
        ...(m.list === true ? { list: true } : {}),
      };
    });
  }
  if (preset === "custom" && !out.mapping)
    fail("proxy.mapping is required for the custom preset");
  if (out.mapping?.some((m) => m.header === out.secretHeader))
    fail("proxy.mapping must not map the shared secret header");
  if (raw.emailVerified !== undefined) {
    if (typeof raw.emailVerified !== "boolean")
      fail("proxy.emailVerified must be a boolean");
    out.emailVerified = raw.emailVerified;
  }
  return out;
}

export function parseProxySettings(raw: unknown): ProxySettings {
  if (!isRecord(raw)) return fail("proxy must be an object");
  if (raw.kind === "signed") return parseSignedProxy(raw);
  if (raw.kind === "unsigned") return parseUnsignedProxy(raw);
  return fail('proxy.kind must be "signed" or "unsigned"');
}

/**
 * Validate the whole settings object; throws an Error with a field path and no secret values.
 * `oidc` (deprecated) is folded into `issuers`; issuers must be distinct.
 */
export function parseAuthSettings(raw: unknown): AuthSettings {
  if (!isRecord(raw)) return fail("auth settings must be an object");
  exactKeys(raw, ["issuers", "oidc", "proxy"], "auth");
  const issuers = [
    ...(raw.oidc === undefined ? [] : [parseOidcSettings(raw.oidc)]),
    ...(raw.issuers === undefined ? [] : parseIssuers(raw.issuers)),
  ];
  if (issuers.length > MAX_ISSUERS)
    fail(`at most ${MAX_ISSUERS} issuers are supported`);
  const seen = new Set<string>();
  for (const { issuer } of issuers) {
    // Config references validate as one shared placeholder; only real strings can collide.
    if (issuer === REFERENCE_PLACEHOLDER) continue;
    if (seen.has(issuer))
      fail(`issuers must be distinct: ${issuer} appears twice`);
    seen.add(issuer);
  }
  return {
    issuers,
    ...(raw.proxy === undefined
      ? {}
      : { proxy: parseProxySettings(raw.proxy) }),
  };
}

/** Replace config references with a placeholder; reports where the proxy secret was a reference. */
export function withoutReferences(raw: unknown): {
  value: unknown;
  secretIsReference: boolean;
} {
  let secretIsReference = false;
  const walk = (v: unknown, path: string): unknown => {
    if (isEnvRef(v) || isVariableRef(v) || isOutputRef(v)) {
      if (path === "proxy.secret") secretIsReference = true;
      // A key set held in a stack variable validates (and counts) as one realistic P-256 key.
      if (/(?:^|\.)jwks$/.test(path))
        return {
          keys: [
            {
              kty: "EC",
              crv: "P-256",
              alg: "ES256",
              use: "sig",
              kid: "0123456789abcdef",
              x: "A".repeat(43),
              y: "A".repeat(43),
            },
          ],
        };
      return REFERENCE_PLACEHOLDER;
    }
    if (Array.isArray(v)) return v.map((x, i) => walk(x, `${path}.${i}`));
    if (isRecord(v))
      return Object.fromEntries(
        Object.entries(v).map(([k, x]) => [
          k,
          walk(x, path ? `${path}.${k}` : k),
        ]),
      );
    return v;
  };
  const value = walk(raw, "");
  return { value, secretIsReference };
}

/**
 * Stack-time validation shared by the platforms. The unsigned secret must be a config reference.
 * Placeholders are valid URLs, so reference-typed fields validate like their resolved values.
 */
export function validateAuthSettingsInStack(raw: unknown): AuthSettings {
  const { value, secretIsReference } = withoutReferences(raw);
  const parsed = parseAuthSettings(value);
  if (parsed.proxy?.kind === "unsigned" && !secretIsReference)
    fail(
      "proxy.secret must be a config reference (env or variable), not a literal",
    );
  return parsed;
}

/** The raw auth settings object of a platform config (`issuers`, `oidc`, `proxyAuth`). */
export function rawAuthSettings(config: {
  issuers?: unknown;
  oidc?: unknown;
  proxyAuth?: unknown;
}): Record<string, unknown> {
  return {
    ...(config.issuers === undefined ? {} : { issuers: config.issuers }),
    ...(config.oidc === undefined ? {} : { oidc: config.oidc }),
    ...(config.proxyAuth === undefined ? {} : { proxy: config.proxyAuth }),
  };
}

/** Whether a platform config carries any sign-in setting. */
export function hasAuthSettings(config: {
  issuers?: unknown;
  oidc?: unknown;
  proxyAuth?: unknown;
}): boolean {
  return (
    config.issuers !== undefined ||
    config.oidc !== undefined ||
    config.proxyAuth !== undefined
  );
}

/** Message for the first problem in a platform's `issuers` / `oidc` / `proxyAuth` settings, or undefined. */
export function authSettingsProblem(
  config: { issuers?: unknown; oidc?: unknown; proxyAuth?: unknown },
  options: { resolved?: boolean } = {},
): string | undefined {
  const raw = rawAuthSettings(config);
  try {
    if (options.resolved) parseAuthSettings(raw);
    else validateAuthSettingsInStack(raw);
    return undefined;
  } catch (error) {
    return error instanceof Error ? error.message : "invalid sign-in settings";
  }
}

/** The runtime shape of a platform's settings, or undefined when no sign-in is configured. */
export function authSettingsOf(config: {
  issuers?: unknown;
  oidc?: unknown;
  proxyAuth?: unknown;
}): AuthSettings | undefined {
  if (
    config.issuers === undefined &&
    config.oidc === undefined &&
    config.proxyAuth === undefined
  )
    return undefined;
  return parseAuthSettings(rawAuthSettings(config));
}
