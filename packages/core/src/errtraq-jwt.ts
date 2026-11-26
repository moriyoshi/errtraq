/**
 * errtraq-signed JWTs: an operator-held ES256 key signs short-lived tokens, and the API trusts the
 * public half through an issuer with the `errtraq` preset. WebCrypto only, so it runs wherever the
 * verifier does; the private key is only ever handled by the operator's tooling (the CLI, a CI
 * secret), never by a cloud resource.
 */
/** Smallest and default lifetimes of a minted token, in seconds. */
export const MIN_TOKEN_TTL_SEC = 60;
export const DEFAULT_TOKEN_TTL_SEC = 3600;

// Type aliases (not interfaces): they stay assignable to the settings' `Record<string, unknown>` keys.
export type ErrtraqPublicJwk = {
  kty: "EC";
  crv: "P-256";
  x: string;
  y: string;
  kid: string;
  alg: "ES256";
  use: "sig";
};
export type ErrtraqPrivateJwk = ErrtraqPublicJwk & { d: string };
export interface ErrtraqKeyPair {
  /** Secret: written to a private file or a secret store, never logged. */
  privateJwk: ErrtraqPrivateJwk;
  /** What goes into the issuer's inline `jwks`. */
  publicJwks: { keys: [ErrtraqPublicJwk] };
}

function base64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary)
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
}
const utf8 = (value: string) => new TextEncoder().encode(value);

/** RFC 7638 thumbprint of the public half, shortened: a stable, collision-resistant `kid`. */
async function thumbprintKid(jwk: { crv: string; x: string; y: string }) {
  const canonical = `{"crv":"${jwk.crv}","kty":"EC","x":"${jwk.x}","y":"${jwk.y}"}`;
  const digest = await crypto.subtle.digest("SHA-256", utf8(canonical));
  return base64Url(new Uint8Array(digest)).slice(0, 16);
}

/** A new ES256 key pair with a thumbprint `kid`. */
export async function generateErrtraqKeyPair(): Promise<ErrtraqKeyPair> {
  const pair = (await crypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  const jwk = (await crypto.subtle.exportKey("jwk", pair.privateKey)) as {
    crv: "P-256";
    x: string;
    y: string;
    d: string;
  };
  const kid = await thumbprintKid(jwk);
  const publicJwk: ErrtraqPublicJwk = {
    kty: "EC",
    crv: "P-256",
    x: jwk.x,
    y: jwk.y,
    kid,
    alg: "ES256",
    use: "sig",
  };
  return {
    privateJwk: { ...publicJwk, d: jwk.d },
    publicJwks: { keys: [publicJwk] },
  };
}

/** The public key set belonging to a private JWK, for configuring or rotating an issuer. */
export function publicJwksOf(privateJwk: ErrtraqPrivateJwk): {
  keys: [ErrtraqPublicJwk];
} {
  const { d: _secret, ...publicJwk } = privateJwk;
  return { keys: [publicJwk] };
}

/** Validate the shape of a private JWK read from a file; never echoes its contents. */
export function parseErrtraqPrivateJwk(value: unknown): ErrtraqPrivateJwk {
  const jwk = value as Partial<ErrtraqPrivateJwk> | null;
  if (
    !jwk ||
    typeof jwk !== "object" ||
    jwk.kty !== "EC" ||
    jwk.crv !== "P-256" ||
    typeof jwk.x !== "string" ||
    typeof jwk.y !== "string" ||
    typeof jwk.d !== "string" ||
    typeof jwk.kid !== "string" ||
    !jwk.kid
  )
    throw new Error(
      "Not an errtraq ES256 private key (expected kty EC, crv P-256, x, y, d, kid)",
    );
  return {
    kty: "EC",
    crv: "P-256",
    x: jwk.x,
    y: jwk.y,
    d: jwk.d,
    kid: jwk.kid,
    alg: "ES256",
    use: "sig",
  };
}

export interface MintErrtraqJwtOptions {
  privateJwk: ErrtraqPrivateJwk;
  /** `errtraq:<stack name>`; must equal the issuer configured on the deployment. */
  issuer: string;
  /** Defaults to `errtraq`. */
  audience?: string;
  /** Organization slug the token acts in (the `org` claim). */
  org: string;
  /** Subset of the API scopes; the `scope` claim. Defaults to read and write. */
  scopes?: readonly string[];
  /** Lifetime in seconds; default one hour. */
  ttlSec?: number;
  subject?: string;
  /** Seconds since the epoch; defaults to the current time. */
  now?: number;
}

/** Sign a JWT for the `errtraq` issuer preset. */
export async function mintErrtraqJwt(
  options: MintErrtraqJwtOptions,
): Promise<string> {
  const ttl = options.ttlSec ?? DEFAULT_TOKEN_TTL_SEC;
  if (!Number.isInteger(ttl) || ttl < MIN_TOKEN_TTL_SEC)
    throw new Error(
      `The lifetime must be at least ${MIN_TOKEN_TTL_SEC} seconds`,
    );
  const scopes = options.scopes ?? ["event:read", "event:write"];
  if (scopes.length === 0) throw new Error("At least one scope is required");
  const now = options.now ?? Math.floor(Date.now() / 1000);
  return signJwt(options.privateJwk, {
    iss: options.issuer,
    aud: options.audience ?? "errtraq",
    sub: options.subject ?? "errtraq",
    org: options.org,
    scope: scopes.join(" "),
    iat: now,
    exp: now + ttl,
    jti: crypto.randomUUID(),
  });
}

/** Sign arbitrary claims with an ES256 private JWK (`typ` JWT, the key's `kid`). */
export async function signJwt(
  privateJwk: ErrtraqPrivateJwk,
  claims: Record<string, unknown>,
): Promise<string> {
  const key = await crypto.subtle.importKey(
    "jwk",
    privateJwk,
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["sign"],
  );
  const header = { alg: "ES256", typ: "JWT", kid: privateJwk.kid };
  const signingInput = `${base64Url(utf8(JSON.stringify(header)))}.${base64Url(utf8(JSON.stringify(claims)))}`;
  const signature = new Uint8Array(
    await crypto.subtle.sign(
      { name: "ECDSA", hash: "SHA-256" },
      key,
      utf8(signingInput),
    ),
  );
  return `${signingInput}.${base64Url(signature)}`;
}
