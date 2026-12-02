import {
  type ActiveStore,
  API_SCOPES,
  type AuthSettings,
  type GrantSetting,
  grantMatches,
  type IssuerSettings,
  type Logger,
  type Org,
  type OrgId,
  type SignedProxySettings,
  type UnsignedProxySettings,
} from "@moriyoshi/errtraq-core/runtime";
import {
  resolveSignedProxy,
  timingSafeEqual,
  unsignedClaims,
  unsignedIdentityHeaders,
} from "./identity-proxy.js";
import {
  AuthError,
  type Claims,
  type FetchLike,
  JwksKeySource,
  type KeySource,
  looksLikeJwt,
  PemKidKeySource,
  unverifiedIssuer,
  verifyJwt,
} from "./jwt.js";

/** Who a request acts as: the one shape every route reads. */
export interface Principal {
  /** `oidc` for an external or CI issuer, `errtraq` for an errtraq-signed JWT, `proxy` for a proxy. */
  kind: "oidc" | "errtraq" | "proxy";
  orgId: OrgId;
  /**
   * The organization `orgId` names, as read while authenticating this request: a route that names
   * the same organization by slug reuses it instead of reading it again (on D1 every read is a
   * round trip of its own).
   */
  org?: Org;
  scopes: string[];
  /** `sub` (or the forwarded user). */
  subject?: string;
  email?: string;
  /** A sanitised display name from the fixed claim allow-list. */
  displayName?: string;
  /** The issuer that signed the credential, for a JWT principal. */
  issuer?: string;
}

/** Claims that may supply a display name, first match wins. Nothing else is ever surfaced. */
const DISPLAY_NAME_CLAIMS = ["name", "preferred_username", "nickname"] as const;
const MAX_DISPLAY_NAME = 256;

/** Trim, strip control characters and cap the length; `undefined` when nothing is left. */
export function sanitiseDisplayName(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  // biome-ignore lint/suspicious/noControlCharactersInRegex: stripping control characters is the point
  const cleaned = value.replace(/[\u0000-\u001f\u007f-\u009f]/g, "").trim();
  const capped = [...cleaned].slice(0, MAX_DISPLAY_NAME).join("").trim();
  return capped || undefined;
}

export function displayNameFrom(claims: Claims): string | undefined {
  for (const claim of DISPLAY_NAME_CLAIMS) {
    const name = sanitiseDisplayName(claims[claim]);
    if (name) return name;
  }
  return undefined;
}
export type AuthResult =
  | { ok: true; principal: Principal }
  | { ok: false; status: 401 | 403; detail: string };

const DENIED = { ok: false, status: 401, detail: "Invalid token" } as const;
const REQUIRED = {
  ok: false,
  status: 401,
  detail: "Authentication required",
} as const;
const NO_GRANT = {
  ok: false,
  status: 403,
  detail: "No access is granted to this identity",
} as const;

export interface AuthenticatorOptions {
  store: ActiveStore;
  /** Seconds since the epoch. */
  now: () => number;
  settings?: AuthSettings;
  fetch?: FetchLike;
  logger?: Pick<Logger, "error">;
}

/** Match grants against verified claims; one organization per principal. */
async function resolveGrants(
  store: ActiveStore,
  grants: readonly GrantSetting[],
  claims: Claims,
  emailTrusted: boolean,
): Promise<{ org: Org; scopes: string[] } | typeof NO_GRANT> {
  const matched = grants.filter((grant) =>
    grantMatches(grant, claims, emailTrusted),
  );
  if (matched.length === 0) return NO_GRANT;
  const slugs = new Set(matched.map((grant) => grant.org));
  // The API is single organization per principal: two organizations at once is refused.
  if (slugs.size !== 1) return NO_GRANT;
  const org = await store.projects.getOrgBySlug([...slugs][0] as string);
  if (!org) return NO_GRANT;
  return {
    org,
    scopes: [...new Set(matched.flatMap((grant) => grant.scopes))],
  };
}

/**
 * Grants of an errtraq-signed JWT come from the token itself: an `org` claim and a space
 * separated `scope` claim limited to the API's scope vocabulary. Anything else is refused, so a
 * malformed or over-reaching token never narrows silently into a different grant.
 */
async function resolveErrtraqGrants(
  store: ActiveStore,
  claims: Claims,
): Promise<{ org: Org; scopes: string[] } | typeof NO_GRANT> {
  const slug = claims.org;
  const scope = claims.scope;
  if (typeof slug !== "string" || typeof scope !== "string") return NO_GRANT;
  const scopes = scope.split(" ").filter(Boolean);
  if (
    scopes.length === 0 ||
    !scopes.every((s) => (API_SCOPES as readonly string[]).includes(s))
  )
    return NO_GRANT;
  const org = await store.projects.getOrgBySlug(slug);
  if (!org) return NO_GRANT;
  return { org, scopes: [...new Set(scopes)] };
}

function principalFrom(
  kind: Principal["kind"],
  claims: Claims,
  granted: { org: Org; scopes: string[] },
  issuer?: string,
): Principal {
  const subject =
    typeof claims.sub === "string"
      ? claims.sub
      : typeof claims.email === "string"
        ? claims.email
        : undefined;
  const displayName = displayNameFrom(claims);
  return {
    kind,
    orgId: granted.org.id,
    org: granted.org,
    scopes: granted.scopes,
    ...(subject ? { subject } : {}),
    ...(typeof claims.email === "string" ? { email: claims.email } : {}),
    ...(displayName ? { displayName } : {}),
    ...(issuer ? { issuer } : {}),
  };
}

/** Per-request facts the platform knows and a client cannot set. */
export interface AuthenticateContext {
  /**
   * Whether the request reached the service through the identity-aware proxy. `false` skips the
   * configured proxy source for this request (its assertion header is ignored, not refused), so a
   * genuine assertion replayed to an address that bypasses the proxy authenticates nobody.
   * Default `true`: platforms where the proxy is the only way in need not set it.
   */
  proxyTrusted?: boolean;
}

/** Builds the per-request authenticator: the configured proxy first, then a Bearer JWT. */
export function createAuthenticator(options: AuthenticatorOptions) {
  const { store, now, settings } = options;
  const fetchFn = options.fetch;
  const onFetchFailure = (cls: string) =>
    options.logger?.error("Identity key fetch failed", { class: cls });
  const common = {
    ...(fetchFn ? { fetch: fetchFn } : {}),
    now,
    onFetchFailure,
  };

  // One entry per issuer, keyed by the exact `iss`; a token is only ever tried against its own.
  const issuers = new Map<
    string,
    { settings: IssuerSettings; keys: KeySource }
  >();
  for (const issuer of settings?.issuers ?? []) {
    if (issuers.has(issuer.issuer))
      throw new Error(`Duplicate issuer ${issuer.issuer}`);
    issuers.set(issuer.issuer, {
      settings: issuer,
      keys: new JwksKeySource({
        ...common,
        // An errtraq issuer string is a label, never a discovery URL.
        ...(issuer.preset === "errtraq" ? {} : { issuer: issuer.issuer }),
        ...(issuer.jwks ? { jwks: issuer.jwks } : {}),
        ...(issuer.jwksUri ? { jwksUri: issuer.jwksUri } : {}),
      }),
    });
  }

  const signed: SignedProxySettings | undefined =
    settings?.proxy?.kind === "signed" ? settings.proxy : undefined;
  const unsigned: UnsignedProxySettings | undefined =
    settings?.proxy?.kind === "unsigned" ? settings.proxy : undefined;
  const signedResolved = signed ? resolveSignedProxy(signed) : undefined;
  const signedKeys: KeySource | undefined = signedResolved
    ? signedResolved.keys.type === "pem"
      ? new PemKidKeySource({
          ...common,
          urlTemplate: signedResolved.keys.urlTemplate,
        })
      : new JwksKeySource({
          ...common,
          ...(signedResolved.keys.issuer
            ? { issuer: signedResolved.keys.issuer }
            : {}),
          ...(signedResolved.keys.jwks
            ? { jwks: signedResolved.keys.jwks }
            : {}),
          ...(signedResolved.keys.jwksUri
            ? { jwksUri: signedResolved.keys.jwksUri }
            : {}),
        })
    : undefined;
  const unsignedHeaders = unsigned ? unsignedIdentityHeaders(unsigned) : [];

  async function guarded(
    verify: () => Promise<{
      kind: Principal["kind"];
      claims: Claims;
      trusted: boolean;
      /** Absent for an errtraq-signed JWT, whose grants are in its claims. */
      grants?: readonly GrantSetting[];
      issuer?: string;
    }>,
  ): Promise<AuthResult> {
    let verified: Awaited<ReturnType<typeof verify>>;
    try {
      verified = await verify();
    } catch (error) {
      // Class only; never the token, the claims or the reason text a client could probe.
      if (error instanceof AuthError && error.kind === "unavailable")
        onFetchFailure("unavailable");
      return DENIED;
    }
    const granted = verified.grants
      ? await resolveGrants(
          store,
          verified.grants,
          verified.claims,
          verified.trusted,
        )
      : await resolveErrtraqGrants(store, verified.claims);
    if ("ok" in granted) return granted;
    return {
      ok: true,
      principal: principalFrom(
        verified.kind,
        verified.claims,
        granted,
        verified.issuer,
      ),
    };
  }

  /** `undefined` means no proxy assertion is present, so the next source may run. */
  async function proxy(request: Request): Promise<AuthResult | undefined> {
    if (signed && signedResolved && signedKeys) {
      const assertion = request.headers.get(signedResolved.header);
      if (assertion === null) return undefined;
      return guarded(async () => {
        const verified = await verifyJwt(assertion, signedKeys, {
          ...signedResolved.rules,
          now,
        });
        return {
          kind: "proxy",
          claims: verified.claims,
          trusted: signedResolved.assumeEmailVerified,
          grants: signed.grants,
        };
      });
    }
    if (unsigned) {
      if (!unsignedHeaders.some((name) => request.headers.has(name)))
        return undefined;
      return guarded(async () => {
        const secret = request.headers.get(unsigned.secretHeader);
        if (
          secret === null ||
          !(await timingSafeEqual(secret, unsigned.secret))
        )
          throw new AuthError("shared secret mismatch");
        const claims = unsignedClaims(unsigned, request.headers);
        if (typeof claims.sub !== "string" && typeof claims.email !== "string")
          throw new AuthError("no identity");
        return {
          kind: "proxy",
          claims,
          trusted: unsigned.emailVerified === true,
          grants: unsigned.grants,
        };
      });
    }
    return undefined;
  }

  return async function authenticate(
    request: Request,
    context: AuthenticateContext = {},
  ): Promise<AuthResult> {
    const bearer = request.headers
      .get("authorization")
      ?.match(/^Bearer\s+(\S+)$/i)?.[1];
    // 1. The configured proxy; a failed assertion is final. A request the platform says did not
    // pass through the proxy never consults the proxy source: its headers are not read, so they
    // can neither authenticate nor refuse it, and the request falls through to the Bearer JWT.
    const viaProxy =
      context.proxyTrusted === false ? undefined : await proxy(request);
    if (viaProxy) return viaProxy;
    // 2. A Bearer JWT, verified by the issuer it names and by no other. Anything that is not a
    // JWT (an `errtraq_` string from an earlier release included) is simply not a credential.
    if (!bearer) return REQUIRED;
    if (!looksLikeJwt(bearer)) return DENIED;
    const iss = unverifiedIssuer(bearer);
    const entry = iss === undefined ? undefined : issuers.get(iss);
    if (!entry) return DENIED;
    const { settings: issuer, keys } = entry;
    const isErrtraq = issuer.preset === "errtraq";
    return guarded(async () => {
      const verified = await verifyJwt(bearer, keys, {
        algorithms: issuer.algorithms ?? ["RS256", "ES256"],
        issuer: issuer.issuer,
        audience: issuer.audience,
        ...(issuer.audienceClaim
          ? { audienceClaim: issuer.audienceClaim }
          : {}),
        ...(issuer.tokenUse ? { tokenUse: issuer.tokenUse } : {}),
        ...(issuer.typ ? { typ: issuer.typ } : {}),
        ...(issuer.maxLifetimeSec
          ? { maxLifetimeSec: issuer.maxLifetimeSec }
          : {}),
        ...(issuer.clockSkewSec === undefined
          ? {}
          : { clockSkewSec: issuer.clockSkewSec }),
        now,
      });
      // `notBefore` revokes everything issued earlier; errtraq tokens always carry `iat`.
      const iat = verified.claims.iat;
      if (
        (issuer.notBefore !== undefined || isErrtraq) &&
        typeof iat !== "number"
      )
        throw new AuthError("iat required");
      if (
        issuer.notBefore !== undefined &&
        typeof iat === "number" &&
        iat < issuer.notBefore
      )
        throw new AuthError("issued before notBefore");
      return {
        kind: isErrtraq ? "errtraq" : "oidc",
        claims: verified.claims,
        trusted: false,
        ...(isErrtraq ? {} : { grants: issuer.grants ?? [] }),
        issuer: issuer.issuer,
      };
    });
  };
}

/** The header proxy-authenticated writes must carry; a cross-site form cannot set it. */
export const CSRF_HEADER = "x-errtraq-csrf";
const WRITE_METHODS = ["PUT", "POST", "PATCH", "DELETE"];
/** Writes by a cookie-authenticated (proxy) principal need the CSRF header and a JSON body type. */
export function csrfAllowed(request: Request): boolean {
  if (!WRITE_METHODS.includes(request.method)) return true;
  if (request.headers.get(CSRF_HEADER) !== "1") return false;
  const hasBody =
    request.body !== null ||
    request.headers.has("transfer-encoding") ||
    (request.headers.get("content-length") ?? "0") !== "0";
  if (!hasBody) return true;
  return /^application\/(?:[a-z0-9.+-]+\+)?json\s*(?:;|$)/i.test(
    request.headers.get("content-type") ?? "",
  );
}
