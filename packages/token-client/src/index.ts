/**
 * Fetch a fresh errtraq API token from a token issuer (`private_key_jwt`, RFC 7523). Web-standard
 * APIs only (fetch, WebCrypto, TextEncoder) and no dependencies, so it runs on Node, Workers and
 * in tests. The client's key never leaves this process: it signs a 60 second assertion and sends
 * that, or hands the signing input to a signer you supply (a KMS key).
 */

/** Seconds an assertion stays valid; the issuer refuses anything longer. */
const ASSERTION_LIFETIME_SEC = 60;
const ASSERTION_TYPE = "urn:ietf:params:oauth:client-assertion-type:jwt-bearer";
/** Fraction of a token's lifetime after which `tokenSource` fetches a new one. */
export const DEFAULT_REFRESH_FRACTION = 0.8;

/** A client's ES256 private key as a JWK (`errtraq keys generate` writes one). */
export interface PrivateJwk {
  kty: "EC";
  crv: "P-256";
  x: string;
  y: string;
  d: string;
  kid?: string;
  [member: string]: unknown;
}
/** Signs the assertion where the key is held elsewhere; the same shape as the server's `TokenSigner`. */
export interface AssertionSigner {
  readonly kid?: string;
  readonly alg: "ES256";
  /** Returns the raw 64-byte `r || s` ES256 signature (not DER) over the signing input. */
  sign(signingInput: Uint8Array): Promise<Uint8Array>;
}

export type TokenKey =
  | { privateJwk: PrivateJwk; signer?: never }
  | { signer: AssertionSigner; privateJwk?: never };

export type FetchTokenOptions = TokenKey & {
  /** The issuer's token endpoint, for example `https://tokens.example.com/token`: the assertion's audience. */
  tokenUrl: string;
  clientId: string;
  /** Scopes to request (a subset of what the client may obtain); omit for everything it may. */
  scope?: string | readonly string[];
  fetch?: typeof fetch;
  /** Milliseconds since the epoch; defaults to `Date.now`. */
  now?: () => number;
};

export interface IssuedToken {
  accessToken: string;
  /** Lifetime the issuer granted, in seconds. */
  expiresIn: number;
  /** Milliseconds since the epoch when the token stops working (as seen by this clock). */
  expiresAt: number;
  scope: string[];
}

/** The issuer refused the request, or answered something that is not a token. Never carries the assertion. */
export class TokenRequestError extends Error {
  constructor(
    message: string,
    readonly status: number,
    /** OAuth `error` code such as `invalid_client`, when the issuer sent one. */
    readonly code?: string,
  ) {
    super(message);
    this.name = "TokenRequestError";
  }
}

const encoder = new TextEncoder();
function base64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary)
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
}
const jsonSegment = (value: unknown) =>
  base64Url(encoder.encode(JSON.stringify(value)));

function checkTokenUrl(value: string): void {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new TypeError("tokenUrl must be a URL");
  }
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback))
    throw new TypeError(
      "tokenUrl must be an HTTPS URL (plain HTTP only for localhost)",
    );
  if (url.username || url.password || url.hash)
    throw new TypeError("tokenUrl must not carry credentials or a fragment");
}

async function signerOf(key: TokenKey): Promise<AssertionSigner> {
  if (key.signer) return key.signer;
  const jwk = key.privateJwk;
  if (jwk?.kty !== "EC" || jwk.crv !== "P-256" || !jwk.d)
    throw new TypeError("privateJwk must be an ES256 private JWK (EC, P-256)");
  const imported = await crypto.subtle.importKey(
    "jwk",
    { kty: "EC", crv: "P-256", x: jwk.x, y: jwk.y, d: jwk.d },
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["sign"],
  );
  return {
    ...(jwk.kid ? { kid: jwk.kid } : {}),
    alg: "ES256",
    async sign(input) {
      return new Uint8Array(
        await crypto.subtle.sign(
          { name: "ECDSA", hash: "SHA-256" },
          imported,
          new Uint8Array(input),
        ),
      );
    },
  };
}

/** The signed client assertion: `iss` = `sub` = the client id, `aud` = the token URL, 60 seconds to live. */
export async function createClientAssertion(
  options: TokenKey & {
    tokenUrl: string;
    clientId: string;
    now?: () => number;
  },
): Promise<string> {
  const signer = await signerOf(options);
  const iat = Math.floor((options.now ?? Date.now)() / 1000);
  const header = {
    alg: "ES256",
    typ: "JWT",
    ...(signer.kid ? { kid: signer.kid } : {}),
  };
  const claims = {
    iss: options.clientId,
    sub: options.clientId,
    aud: options.tokenUrl,
    iat,
    exp: iat + ASSERTION_LIFETIME_SEC,
    jti: crypto.randomUUID(),
  };
  const input = `${jsonSegment(header)}.${jsonSegment(claims)}`;
  const signature = await signer.sign(encoder.encode(input));
  if (signature.length !== 64)
    throw new Error("The signer must return a raw 64-byte ES256 signature");
  return `${input}.${base64Url(signature)}`;
}

/** Ask the issuer for a token: one signed assertion, one POST. */
export async function fetchErrtraqToken(
  options: FetchTokenOptions,
): Promise<IssuedToken> {
  checkTokenUrl(options.tokenUrl);
  const now = options.now ?? Date.now;
  const assertion = await createClientAssertion(options);
  const body = new URLSearchParams({
    grant_type: "client_credentials",
    client_assertion_type: ASSERTION_TYPE,
    client_assertion: assertion,
    client_id: options.clientId,
  });
  const scope = Array.isArray(options.scope)
    ? options.scope.join(" ")
    : (options.scope as string | undefined);
  if (scope) body.set("scope", scope);
  const sentAt = now();
  const response = await (options.fetch ?? fetch)(options.tokenUrl, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      accept: "application/json",
    },
    body,
    redirect: "error",
  });
  let payload: Record<string, unknown> = {};
  try {
    const parsed: unknown = await response.json();
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed))
      payload = parsed as Record<string, unknown>;
  } catch {
    // Not JSON: reported below by status.
  }
  if (!response.ok) {
    const code = typeof payload.error === "string" ? payload.error : undefined;
    const detail =
      typeof payload.error_description === "string"
        ? `: ${payload.error_description}`
        : "";
    throw new TokenRequestError(
      `The token issuer answered ${response.status}${code ? ` ${code}` : ""}${detail}`,
      response.status,
      code,
    );
  }
  const { access_token: token, token_type: type, expires_in: life } = payload;
  if (
    typeof token !== "string" ||
    !token ||
    typeof type !== "string" ||
    type.toLowerCase() !== "bearer" ||
    typeof life !== "number" ||
    !Number.isFinite(life) ||
    life <= 0
  )
    throw new TokenRequestError(
      "The token issuer's answer is not a bearer token",
      response.status,
    );
  return {
    accessToken: token,
    expiresIn: life,
    expiresAt: sentAt + life * 1000,
    scope:
      typeof payload.scope === "string"
        ? payload.scope.split(" ").filter(Boolean)
        : [],
  };
}

export type TokenSourceOptions = FetchTokenOptions & {
  /** Fraction of the lifetime after which a new token is fetched; default 0.8. */
  refreshFraction?: number;
};

/**
 * A function that always returns a usable token: it caches the last one, fetches a new one once
 * `refreshFraction` of its lifetime is gone, and shares one in-flight fetch between concurrent
 * callers. If the issuer cannot be reached while the cached token still works, that token is
 * returned; otherwise the error is thrown (and nothing failed is cached).
 */
export function tokenSource(
  options: TokenSourceOptions,
): () => Promise<string> {
  const now = options.now ?? Date.now;
  const fraction = options.refreshFraction ?? DEFAULT_REFRESH_FRACTION;
  if (!(fraction > 0 && fraction < 1))
    throw new RangeError("refreshFraction must be between 0 and 1");
  let current: (IssuedToken & { refreshAt: number }) | undefined;
  let inflight: Promise<IssuedToken & { refreshAt: number }> | undefined;
  return async () => {
    if (current && now() < current.refreshAt) return current.accessToken;
    inflight ??= fetchErrtraqToken(options)
      .then((issued) => {
        const refreshAt =
          issued.expiresAt - issued.expiresIn * 1000 * (1 - fraction);
        current = { ...issued, refreshAt };
        return current;
      })
      .finally(() => {
        inflight = undefined;
      });
    try {
      return (await inflight).accessToken;
    } catch (error) {
      if (current && now() < current.expiresAt) return current.accessToken;
      throw error;
    }
  };
}
