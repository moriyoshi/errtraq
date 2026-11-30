/**
 * Fetch a fresh errtraq API token from a token issuer (`private_key_jwt`, RFC 7523). Web-standard
 * APIs only (fetch, WebCrypto, TextEncoder) and no dependencies, so it runs on Node, Workers and
 * in tests. The client's key never leaves this process: it signs a 60 second assertion and sends
 * that, or hands the signing input to a signer you supply (a KMS key).
 */

import {
  cachingTokenSource,
  checkTokenUrl,
  DEFAULT_REFRESH_FRACTION,
  type IssuedToken,
  requestToken,
  TokenRequestError,
} from "./request.js";

export { DEFAULT_REFRESH_FRACTION, type IssuedToken, TokenRequestError };

/** Seconds an assertion stays valid; the issuer refuses anything longer. */
const ASSERTION_LIFETIME_SEC = 60;
const ASSERTION_TYPE = "urn:ietf:params:oauth:client-assertion-type:jwt-bearer";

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

/**
 * A client secret, for a client the issuer registered with `client_secret` (the weakest method:
 * a bearer secret on every request; prefer a key). Read it from a secret store or the environment,
 * never from source. Sent as HTTP Basic by default (`secretIn: "basic"`), or in the body.
 */
export interface ClientSecretKey {
  clientSecret: string;
  secretIn?: "basic" | "body";
  privateJwk?: never;
  signer?: never;
}

export type FetchTokenOptions = (TokenKey | ClientSecretKey) & {
  /** The issuer's token endpoint, for example `https://tokens.example.com/token`: the assertion's audience. */
  tokenUrl: string;
  clientId: string;
  /** Scopes to request (a subset of what the client may obtain); omit for everything it may. */
  scope?: string | readonly string[];
  fetch?: typeof fetch;
  /** Milliseconds since the epoch; defaults to `Date.now`. */
  now?: () => number;
};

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
  if ("clientSecret" in options && options.clientSecret !== undefined) {
    const { clientSecret, clientId } = options;
    if (!clientSecret) throw new TypeError("clientSecret must not be empty");
    if (options.secretIn === "body")
      return requestToken(options, {
        client_id: clientId,
        client_secret: clientSecret,
      });
    // RFC 6749 2.3.1: id and secret are form-urlencoded before the Basic encoding.
    const form = (value: string) =>
      encodeURIComponent(value).replace(/%20/g, "+");
    const bytes = encoder.encode(`${form(clientId)}:${form(clientSecret)}`);
    let binary = "";
    for (const byte of bytes) binary += String.fromCharCode(byte);
    return requestToken(
      options,
      {},
      { authorization: `Basic ${btoa(binary)}` },
    );
  }
  const assertion = await createClientAssertion(
    options as TokenKey & {
      tokenUrl: string;
      clientId: string;
      now?: () => number;
    },
  );
  return requestToken(options, {
    client_assertion_type: ASSERTION_TYPE,
    client_assertion: assertion,
    client_id: options.clientId,
  });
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
  return cachingTokenSource(() => fetchErrtraqToken(options), options);
}
