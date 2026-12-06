/**
 * Settings and policy of the token issuer's sign-in for the web UI (GITHUB_SIGNIN_PLAN.md): the
 * `tokenIssuer.signin` block with one or both upstream providers (GitHub, Google), and the rules from the
 * signed-in identity to one organization and its scopes. Plain data and pure functions (no I/O);
 * the provider calls live in `http`.
 */
import {
  API_SCOPES,
  type ApiScope,
  checkHttpsUrl,
  REFERENCE_PLACEHOLDER,
} from "./auth-settings.js";
import { SEALING_KEY_PATTERN } from "./sealed.js";

/** Lifetime of a sign-in token unless configured (decision Q4: 8 hours, GitHub's own user-token lifetime). */
export const SIGNIN_DEFAULT_LIFETIME_SEC = 8 * 3600;
/** Smallest configurable sign-in lifetime. */
export const SIGNIN_MIN_LIFETIME_SEC = 300;
/** Google's issuer, as its discovery document names it. */
export const GOOGLE_ISSUER = "https://accounts.google.com";
const MAX_RULES = 100;
const MAX_UI_ORIGINS = 10;
const CLIENT_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const ORG_SLUG = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
/** A GitHub user or organization login. */
const GITHUB_LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const TEAM_SLUG = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
/** One address, no wildcard: a rule names a person, not a pattern. */
const EMAIL = /^[^\s@*]+@[^\s@*]+\.[^\s@*]+$/;
const DOMAIN =
  /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

export interface GitHubSigninSettings {
  /** The GitHub App's client id. */
  clientId: string;
  /** The GitHub App's client secret; a config reference in the stack file. */
  clientSecret: string;
  /** Web origin of the sign-in pages: `https://github.com`, or a GitHub Enterprise Server. */
  baseUrl: string;
  /** REST API root: `https://api.github.com`, or `https://<host>/api/v3`. */
  apiUrl: string;
}

export interface GoogleSigninSettings {
  /** The OAuth client id of a "Web application" client. */
  clientId: string;
  /** Its client secret; a config reference in the stack file. */
  clientSecret: string;
  /** `https://accounts.google.com`; the endpoints and keys come from its discovery document. */
  issuer: string;
}

export type SigninProvider = "github" | "google";

/**
 * Exactly one matcher says whom the rule admits: `user`, `userId`, `githubOrg` and `team` with
 * GitHub, `domain` with Google, `email` with either. `provider` pins the rule to one provider;
 * it is required with `email` when both providers are configured.
 */
export interface SigninRule {
  /** Only identities of this provider match. Implied by every matcher but `email`. */
  provider?: SigninProvider;
  /** A GitHub login, compared case-insensitively. */
  user?: string;
  /** A GitHub user id: unlike the login, it survives a rename. */
  userId?: number;
  /** Active members of this GitHub organization. */
  githubOrg?: string;
  /** Active members of this team, `<organization>/<team slug>`. */
  team?: string;
  /** One verified email address, compared case-insensitively. */
  email?: string;
  /** Google Workspace accounts of this domain (the ID token's `hd`), lowercase. */
  domain?: string;
  /** The Errtraq organization the token acts in. */
  org: string;
  /** Explicit, never implied; `erasure:*` and `alerts:*` only when named. */
  scopes: ApiScope[];
}

export interface SigninSettings {
  /** The UI's `client_id` at the sign-in provider. */
  clientId: string;
  /** Origins of the UI: the redirect URI is `<origin>/auth/callback` exactly, and CORS is allowed from them. */
  uiOrigins: string[];
  /** Lifetime of sign-in tokens, within the issuer's cap. */
  lifetimeSec: number;
  /** At least one of `github` and `google`; both put a chooser in front of the providers. */
  github?: GitHubSigninSettings;
  google?: GoogleSigninSettings;
  /** base64url of 32 random bytes; a config reference in the stack file. */
  sealingKey: string;
  rules: SigninRule[];
}

/** What the provider said about the signed-in user. Organization logins and teams are lowercase. */
export interface SigninIdentity {
  provider: SigninProvider;
  /** The provider's stable id: GitHub's numeric user id, Google's `sub`. */
  id: string;
  /** GitHub login. */
  login?: string;
  name?: string;
  /** Present only when the provider has verified it. */
  email?: string;
  /** Google Workspace domain (`hd`), lowercase. */
  domain?: string;
  /** GitHub organizations (of those the rules name) where the membership is active. */
  orgs: string[];
  /** GitHub teams (of those the rules name) where the membership is active, `<org>/<slug>`. */
  teams: string[];
}

/** The providers the settings sign in with, GitHub first. Never empty in parsed settings. */
export function signinProviders(settings: SigninSettings): SigninProvider[] {
  return [
    ...(settings.github ? (["github"] as const) : []),
    ...(settings.google ? (["google"] as const) : []),
  ];
}

/** The provider's name for people. */
export function signinProviderLabel(provider: SigninProvider): string {
  return provider === "github" ? "GitHub" : "Google";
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
function origin(value: unknown, at: string): string {
  if (typeof value !== "string" || !value) return fail(`${at} must be a URL`);
  checkHttpsUrl(value, at, false);
  if (new URL(value).search || value.endsWith("?"))
    fail(`${at} must not carry a query`);
  return new URL(value).origin;
}
function rootUrl(value: unknown, at: string, fallback: string): string {
  if (value === undefined) return fallback;
  if (typeof value !== "string" || !value) return fail(`${at} must be a URL`);
  checkHttpsUrl(value, at);
  const url = new URL(value);
  if (url.search || value.endsWith("?")) fail(`${at} must not carry a query`);
  return `${url.origin}${url.pathname}`.replace(/\/+$/, "");
}
/** A secret: a reference in a stack file (validated as the placeholder), the value at runtime. */
function secretText(value: unknown, at: string): string {
  if (typeof value !== "string" || !value || value.length > 512)
    fail(`${at} must be a config reference (env or variable)`);
  return value;
}
function clientIdText(value: unknown, at: string, what: string): string {
  if (typeof value !== "string" || !/^[A-Za-z0-9._-]{1,200}$/.test(value))
    fail(`${at} must be ${what}`);
  return value;
}

const MATCHERS: Record<SigninProvider, readonly string[]> = {
  github: ["user", "userId", "githubOrg", "team", "email"],
  google: ["email", "domain"],
};

function rule(
  value: unknown,
  at: string,
  providers: readonly SigninProvider[],
): SigninRule {
  if (!isRecord(value)) return fail(`${at} must be an object`);
  exactKeys(
    value,
    [
      "provider",
      "user",
      "userId",
      "githubOrg",
      "team",
      "email",
      "domain",
      "org",
      "scopes",
    ],
    at,
  );
  let pinned: SigninProvider | undefined;
  if (value.provider !== undefined) {
    if (value.provider !== "github" && value.provider !== "google")
      fail(`${at}.provider must be "github" or "google"`);
    if (!providers.includes(value.provider))
      fail(
        `${at}.provider is ${value.provider}, which is not configured in this sign-in`,
      );
    pinned = value.provider;
  }
  // The providers the rule may match: the pinned one, or every configured one.
  const scope = pinned ? [pinned] : providers;
  const allowed = [...new Set(scope.flatMap((p) => MATCHERS[p]))];
  const matchers = Object.keys(value).filter(
    (key) => key !== "org" && key !== "scopes" && key !== "provider",
  );
  const foreign = matchers.find((key) => !allowed.includes(key));
  if (foreign) {
    const only = scope.length === 1 ? (scope[0] as SigninProvider) : undefined;
    fail(
      only
        ? `${at}.${foreign} does not apply to ${signinProviderLabel(only)} sign-in (use ${allowed.join(", ")})`
        : `${at}.${foreign} does not apply to any configured provider (use ${allowed.join(", ")})`,
    );
  }
  if (
    matchers.length === 1 &&
    matchers[0] === "email" &&
    !pinned &&
    providers.length > 1
  )
    fail(
      `${at}.provider is required with email when both github and google are configured (the address could belong to either)`,
    );
  if (matchers.length !== 1)
    fail(`${at} needs exactly one of ${allowed.join(", ")}`);
  if (
    value.user !== undefined &&
    (typeof value.user !== "string" || !GITHUB_LOGIN.test(value.user))
  )
    fail(`${at}.user must be a GitHub login`);
  if (
    value.userId !== undefined &&
    (typeof value.userId !== "number" ||
      !Number.isSafeInteger(value.userId) ||
      value.userId < 1)
  )
    fail(`${at}.userId must be a GitHub user id (a positive integer)`);
  if (
    value.githubOrg !== undefined &&
    (typeof value.githubOrg !== "string" || !GITHUB_LOGIN.test(value.githubOrg))
  )
    fail(`${at}.githubOrg must be a GitHub organization login`);
  if (value.team !== undefined) {
    const [owner, slug, ...rest] =
      typeof value.team === "string" ? value.team.split("/") : [];
    if (
      rest.length > 0 ||
      !owner ||
      !slug ||
      !GITHUB_LOGIN.test(owner) ||
      !TEAM_SLUG.test(slug)
    )
      fail(`${at}.team must be "<organization>/<team slug>"`);
  }
  if (
    value.email !== undefined &&
    (typeof value.email !== "string" ||
      value.email.length > 254 ||
      !EMAIL.test(value.email))
  )
    fail(`${at}.email must be one email address (no wildcards)`);
  if (
    value.domain !== undefined &&
    (typeof value.domain !== "string" ||
      !DOMAIN.test(value.domain.toLowerCase()))
  )
    fail(
      `${at}.domain must be a Google Workspace domain such as "example.com"`,
    );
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
  return {
    ...(pinned ? { provider: pinned } : {}),
    ...(value.user === undefined ? {} : { user: value.user as string }),
    ...(value.userId === undefined ? {} : { userId: value.userId as number }),
    ...(value.githubOrg === undefined
      ? {}
      : { githubOrg: value.githubOrg as string }),
    ...(value.team === undefined ? {} : { team: value.team as string }),
    ...(value.email === undefined ? {} : { email: value.email as string }),
    ...(value.domain === undefined
      ? {}
      : { domain: (value.domain as string).toLowerCase() }),
    org: value.org,
    scopes: [...new Set(value.scopes as ApiScope[])],
  };
}

function githubSettings(raw: unknown, at: string): GitHubSigninSettings {
  if (!isRecord(raw)) return fail(`${at} must be an object`);
  exactKeys(raw, ["clientId", "clientSecret", "baseUrl", "apiUrl"], at);
  return {
    clientId: clientIdText(
      raw.clientId,
      `${at}.clientId`,
      "the GitHub App's client id",
    ),
    clientSecret: secretText(raw.clientSecret, `${at}.clientSecret`),
    baseUrl: rootUrl(raw.baseUrl, `${at}.baseUrl`, "https://github.com"),
    apiUrl: rootUrl(raw.apiUrl, `${at}.apiUrl`, "https://api.github.com"),
  };
}

function googleSettings(raw: unknown, at: string): GoogleSigninSettings {
  if (!isRecord(raw)) return fail(`${at} must be an object`);
  exactKeys(raw, ["clientId", "clientSecret", "issuer"], at);
  return {
    clientId: clientIdText(
      raw.clientId,
      `${at}.clientId`,
      'the OAuth client id ("<number>-<id>.apps.googleusercontent.com")',
    ),
    clientSecret: secretText(raw.clientSecret, `${at}.clientSecret`),
    issuer: rootUrl(raw.issuer, `${at}.issuer`, GOOGLE_ISSUER),
  };
}

/**
 * Validate `tokenIssuer.signin` and apply the defaults (8 hours, never above `maxLifetimeSec`; the
 * public GitHub or Google). In a stack file the two secrets are references, which arrive here as
 * the placeholder; `tokenIssuerProblem` checks that they are references.
 */
export function parseSigninSettings(
  raw: unknown,
  at: string,
  maxLifetimeSec: number,
): SigninSettings {
  if (!isRecord(raw)) return fail(`${at} must be an object`);
  exactKeys(
    raw,
    [
      "clientId",
      "uiOrigins",
      "lifetimeSec",
      "github",
      "google",
      "sealingKey",
      "rules",
    ],
    at,
  );
  if (typeof raw.clientId !== "string" || !CLIENT_ID.test(raw.clientId))
    fail(
      `${at}.clientId may contain letters, digits, ".", "_" and "-" (max 100)`,
    );
  if (
    !Array.isArray(raw.uiOrigins) ||
    raw.uiOrigins.length === 0 ||
    raw.uiOrigins.length > MAX_UI_ORIGINS
  )
    fail(`${at}.uiOrigins must list 1 to ${MAX_UI_ORIGINS} origins of the UI`);
  const uiOrigins = [
    ...new Set(
      raw.uiOrigins.map((value, i) => origin(value, `${at}.uiOrigins[${i}]`)),
    ),
  ];
  let lifetimeSec = Math.min(SIGNIN_DEFAULT_LIFETIME_SEC, maxLifetimeSec);
  if (raw.lifetimeSec !== undefined) {
    if (
      typeof raw.lifetimeSec !== "number" ||
      !Number.isInteger(raw.lifetimeSec) ||
      raw.lifetimeSec < SIGNIN_MIN_LIFETIME_SEC ||
      raw.lifetimeSec > maxLifetimeSec
    )
      fail(
        `${at}.lifetimeSec must be an integer number of seconds from ${SIGNIN_MIN_LIFETIME_SEC} to ${maxLifetimeSec} (the issuer's maxLifetimeSec)`,
      );
    lifetimeSec = raw.lifetimeSec;
  }
  // The UI shows one sign-on button either way: with both providers the issuer hosts the chooser.
  const providers: SigninProvider[] = [
    ...(raw.github === undefined ? [] : (["github"] as const)),
    ...(raw.google === undefined ? [] : (["google"] as const)),
  ];
  if (providers.length === 0)
    fail(`${at} needs at least one of github and google`);
  const sealingKey = secretText(raw.sealingKey, `${at}.sealingKey`);
  if (
    sealingKey !== REFERENCE_PLACEHOLDER &&
    !SEALING_KEY_PATTERN.test(sealingKey)
  )
    fail(
      `${at}.sealingKey must be base64url of 32 random bytes (run errtraq token secret generate and keep the secret, not the hash)`,
    );
  if (!Array.isArray(raw.rules) || raw.rules.length === 0)
    fail(
      `${at}.rules must be a non-empty list: nobody signs in without a rule`,
    );
  if (raw.rules.length > MAX_RULES)
    fail(`${at}.rules has more than ${MAX_RULES} entries`);
  return {
    clientId: raw.clientId,
    uiOrigins,
    lifetimeSec,
    ...(raw.github === undefined
      ? {}
      : { github: githubSettings(raw.github, `${at}.github`) }),
    ...(raw.google === undefined
      ? {}
      : { google: googleSettings(raw.google, `${at}.google`) }),
    sealingKey,
    rules: raw.rules.map((value, i) =>
      rule(value, `${at}.rules[${i}]`, providers),
    ),
  };
}

/** The GitHub memberships worth asking about: only those some rule names, lowercase. */
export function signinMemberships(rules: readonly SigninRule[]): {
  orgs: string[];
  teams: string[];
} {
  const orgs = new Set<string>();
  const teams = new Set<string>();
  for (const r of rules) {
    if (r.githubOrg) orgs.add(r.githubOrg.toLowerCase());
    if (r.team) teams.add(r.team.toLowerCase());
  }
  return { orgs: [...orgs], teams: [...teams] };
}

export type SigninGrant =
  | { ok: true; org: string; scopes: ApiScope[]; rules: number[] }
  | { ok: false; reason: "no_rule" | "two_orgs" };

/** Whether `r` admits `identity`. */
function admits(r: SigninRule, identity: SigninIdentity): boolean {
  if (r.provider !== undefined && r.provider !== identity.provider)
    return false;
  if (r.email !== undefined)
    return identity.email?.toLowerCase() === r.email.toLowerCase();
  if (r.domain !== undefined)
    return identity.provider === "google" && identity.domain === r.domain;
  if (identity.provider !== "github") return false;
  if (r.user !== undefined)
    return r.user.toLowerCase() === identity.login?.toLowerCase();
  if (r.userId !== undefined) return String(r.userId) === identity.id;
  if (r.githubOrg !== undefined)
    return identity.orgs.includes(r.githubOrg.toLowerCase());
  return r.team !== undefined && identity.teams.includes(r.team.toLowerCase());
}

/**
 * From the signed-in identity to the token's organization and scopes: the union of every matching
 * rule, within one organization. No match, or matches in two organizations, refuses the sign-in.
 */
export function resolveSignin(
  rules: readonly SigninRule[],
  identity: SigninIdentity,
): SigninGrant {
  const matched = rules.flatMap((r, i) => (admits(r, identity) ? [i] : []));
  if (matched.length === 0) return { ok: false, reason: "no_rule" };
  const orgs = new Set(matched.map((i) => rules[i]?.org));
  if (orgs.size > 1) return { ok: false, reason: "two_orgs" };
  const granted = new Set(matched.flatMap((i) => rules[i]?.scopes ?? []));
  return {
    ok: true,
    org: rules[matched[0] as number]?.org as string,
    scopes: API_SCOPES.filter((scope) => granted.has(scope)),
    rules: matched,
  };
}
