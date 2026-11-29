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
  withoutReferences,
} from "./auth-settings.js";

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
// TODO(TI-d): the `aws-iam` method joins this union.
export type ClientAuthSetting = PrivateKeyJwtAuthSetting;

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

function authSetting(value: unknown, at: string): ClientAuthSetting {
  if (!isRecord(value)) return fail(`${at} must be an object`);
  if (value.method !== "private_key_jwt")
    fail(`${at}.method must be "private_key_jwt"`);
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
  exactKeys(raw, ["publicUrl", "lifetimeSec", "maxLifetimeSec", "clients"], at);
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
  if (!Array.isArray(raw.clients) || raw.clients.length === 0)
    fail(`${at}.clients must be a non-empty list`);
  if (raw.clients.length > MAX_CLIENTS)
    fail(`${at}.clients has more than ${MAX_CLIENTS} entries`);
  const clients = raw.clients.map((client, i) =>
    clientSetting(client, `${at}.clients[${i}]`, maxLifetimeSec),
  );
  const seen = new Set<string>();
  for (const { id } of clients) {
    if (seen.has(id)) fail(`${at}.clients: id ${id} appears twice`);
    seen.add(id);
  }
  return {
    publicUrl: publicUrl.origin,
    lifetimeSec,
    maxLifetimeSec,
    clients,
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
  options: { resolved?: boolean } = {},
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
    parseTokenIssuerSettings(value, {
      apiMaxLifetimeSec:
        typeof cap === "number" ? cap : ERRTRAQ_DEFAULT_MAX_LIFETIME_SEC,
    });
    return undefined;
  } catch (error) {
    return error instanceof Error ? error.message : "invalid tokenIssuer";
  }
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
 * configuration only; a request naming anything outside it is refused (no silent narrowing), and
 * an absent `scope` means the whole ceiling. The lifetime is the client's (or the issuer's)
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
    const outside = requested.filter(
      (scope) => !(client.scopes as readonly string[]).includes(scope),
    );
    if (outside.length > 0)
      return {
        ok: false,
        error: "invalid_scope",
        description: "A requested scope is outside what the client may obtain",
      };
    scopes = client.scopes.filter((scope) => requested.includes(scope));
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
  return {
    issuer: errtraq.issuer,
    audience: errtraq.audience || ERRTRAQ_DEFAULT_AUDIENCE,
    apiMaxLifetimeSec:
      typeof cap === "number" ? cap : ERRTRAQ_DEFAULT_MAX_LIFETIME_SEC,
    tokenIssuer: config.tokenIssuer,
  };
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
    ["issuer", "audience", "apiMaxLifetimeSec", "tokenIssuer"],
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
  return { issuer: raw.issuer, audience: raw.audience, settings };
}
