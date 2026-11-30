import {
  clientSecretLengthOk,
  hashClientSecret,
  type TokenIssuerClientSetting,
  type TokenIssuerSettings,
} from "@moriyoshi/errtraq-core/runtime";
import { AWS_IAM_ASSERTION_TYPE, awsIamAuthenticator } from "./aws-iam-auth.js";
import type { ClientCertificate } from "./client-cert-auth.js";
import { mtlsAuthenticators } from "./client-cert-auth.js";
import { timingSafeEqual } from "./identity-proxy.js";
import {
  AuthError,
  JwksKeySource,
  type KeySource,
  unverifiedIssuer,
  verifyJwt,
} from "./jwt.js";

/** `client_assertion_type` of a JWT bearer client assertion (RFC 7523). */
export const JWT_BEARER_ASSERTION_TYPE =
  "urn:ietf:params:oauth:client-assertion-type:jwt-bearer";
/** An assertion is a bearer credential: at most this long after `iat` (design section 4.1). */
export const ASSERTION_MAX_LIFETIME_SEC = 60;
/** Clock skew tolerated on `iat` and `exp` of an assertion. */
export const ASSERTION_SKEW_SEC = 30;
const MAX_ASSERTION_BYTES = 4096;
const MAX_JTI = 256;

/** What an authenticator sees of one token request. */
export interface ClientAuthRequest {
  /** The parsed form body (no duplicated parameters). */
  params: URLSearchParams;
  headers: Headers;
  /** The exact token endpoint URL: the audience an assertion must name. */
  tokenEndpoint: string;
  /** Seconds since the epoch. */
  now: number;
  /**
   * The verified client certificate of the connection, from the platform's TLS layer or edge only
   * (never from a header; design section 4.4.1).
   */
  clientCertificate?: ClientCertificate;
}
export type ClientAuthResult =
  | {
      ok: true;
      clientId: string;
      /** What the proof was: shown in the audit log only. */
      evidence: {
        method: string;
        jti?: string;
        kid?: string;
        /** The verified IAM ARN (`aws-iam`): shown in the audit log only. */
        principal?: string;
        /** SHA-256 of the client certificate (mTLS): shown in the audit log only. */
        certificate?: string;
      };
    }
  | {
      ok: false;
      error: "invalid_client" | "invalid_request";
      /** A class safe to log; never shown to the caller. */
      reason: string;
    };

/**
 * One way a client proves who it is (design section 4). It yields a registered client id or a
 * refusal and knows nothing of scopes, lifetimes or signing: policy and minting stay in the app.
 */
export interface ClientAuthenticator {
  /** The `auth.method` of the clients this authenticator serves. */
  readonly method: string;
  /** Whether the request carries this method's credentials (at least the first parameter). */
  applies(request: ClientAuthRequest): boolean;
  authenticate(request: ClientAuthRequest): Promise<ClientAuthResult>;
}

const refuse = (
  error: "invalid_client" | "invalid_request",
  reason: string,
): ClientAuthResult => ({ ok: false, error, reason });

/**
 * `private_key_jwt` (RFC 7523 section 3, OIDC Core 9): the assertion is signed with ES256 by one
 * of the client's registered public keys, with `iss` = `sub` = the client id, `aud` = the exact
 * token endpoint URL, `iat` and `exp` at most 60 seconds apart, and a `jti`. `none`, symmetric and
 * every other algorithm are refused by the shared verifier's algorithm list.
 */
export function privateKeyJwtAuthenticator(options: {
  clients: readonly TokenIssuerClientSetting[];
}): ClientAuthenticator {
  const keys = new Map<string, KeySource>(
    options.clients.flatMap((client) =>
      client.auth.method === "private_key_jwt"
        ? [[client.id, new JwksKeySource({ jwks: client.auth.jwks })] as const]
        : [],
    ),
  );
  return {
    method: "private_key_jwt",
    applies: ({ params }) =>
      params.get("client_assertion_type") !== AWS_IAM_ASSERTION_TYPE &&
      (params.has("client_assertion") || params.has("client_assertion_type")),
    async authenticate(request) {
      const { params } = request;
      if (params.get("client_assertion_type") !== JWT_BEARER_ASSERTION_TYPE)
        return refuse("invalid_request", "unsupported client_assertion_type");
      const assertion = params.get("client_assertion");
      if (!assertion)
        return refuse("invalid_request", "missing client_assertion");
      if (assertion.length > MAX_ASSERTION_BYTES)
        return refuse("invalid_client", "assertion too large");
      const claimed = unverifiedIssuer(assertion);
      // Only to pick the client's keys; nothing in the assertion is trusted until it verifies.
      const source = claimed === undefined ? undefined : keys.get(claimed);
      if (claimed === undefined || !source)
        return refuse("invalid_client", "unknown client");
      const hinted = params.get("client_id");
      if (hinted !== null && hinted !== claimed)
        return refuse("invalid_client", "client_id mismatch");
      try {
        const { header, claims } = await verifyJwt(assertion, source, {
          algorithms: ["ES256"],
          issuer: claimed,
          audience: request.tokenEndpoint,
          maxLifetimeSec: ASSERTION_MAX_LIFETIME_SEC,
          now: () => request.now,
        });
        const { now } = request;
        const { sub, jti, iat, exp } = claims;
        if (sub !== claimed) return refuse("invalid_client", "sub mismatch");
        if (typeof jti !== "string" || !jti || jti.length > MAX_JTI)
          return refuse("invalid_client", "missing jti");
        if (typeof iat !== "number" || typeof exp !== "number")
          return refuse("invalid_client", "missing iat or exp");
        if (exp <= iat || exp - iat > ASSERTION_MAX_LIFETIME_SEC)
          return refuse("invalid_client", "assertion lifetime too long");
        if (iat - now > ASSERTION_SKEW_SEC)
          return refuse("invalid_client", "issued in the future");
        if (now - exp >= ASSERTION_SKEW_SEC)
          return refuse("invalid_client", "assertion expired");
        return {
          ok: true,
          clientId: claimed,
          evidence: {
            method: "private_key_jwt",
            jti,
            ...(header.kid ? { kid: header.kid } : {}),
          },
        };
      } catch (error) {
        if (error instanceof AuthError)
          return refuse("invalid_client", error.reason);
        throw error;
      }
    },
  };
}

/**
 * The authenticators the settings call for: `private_key_jwt` always, `aws-iam` and `client_secret`
 * when a client uses them. `fetch` reaches STS for `aws-iam` and is replaced in tests.
 */
export function authenticatorsFor(
  settings: Pick<TokenIssuerSettings, "clients" | "awsIam">,
  options: { fetch?: typeof fetch } = {},
): ClientAuthenticator[] {
  const list = [privateKeyJwtAuthenticator({ clients: settings.clients })];
  if (settings.clients.some((client) => client.auth.method === "client_secret"))
    list.push(clientSecretAuthenticator({ clients: settings.clients }));
  if (settings.clients.some((client) => client.auth.method === "aws-iam"))
    list.push(
      awsIamAuthenticator({
        clients: settings.clients,
        awsIam: settings.awsIam,
        ...(options.fetch ? { fetch: options.fetch } : {}),
      }),
    );
  list.push(...mtlsAuthenticators({ clients: settings.clients }));
  return list;
}

/** Form-urlencoding decode of one Basic credential part (RFC 6749 appendix B); undefined if malformed. */
function formDecode(value: string): string | undefined {
  try {
    return decodeURIComponent(value.replaceAll("+", " "));
  } catch {
    return undefined;
  }
}

/** Stands in for the hash of an unknown client, so an unknown id costs the same as a wrong secret. */
const UNKNOWN_CLIENT_HASH = `sha256:${"0".repeat(64)}`;
const BASIC_PREFIX = /^basic(?:\s+|$)/i;

/**
 * `client_secret` (RFC 6749 2.3.1, the weakest method: a bearer secret on every request). Takes
 * `client_secret_basic` (HTTP Basic, id and secret form-urlencoded) or `client_secret_post` (the
 * body), never both. Only a SHA-256 of the secret is configured; the presented secret is hashed
 * and compared in constant time, for a known client or a stand-in alike. Every failure is the
 * same generic `invalid_client`; the secret appears in no reason and no log.
 */
export function clientSecretAuthenticator(options: {
  clients: readonly TokenIssuerClientSetting[];
}): ClientAuthenticator {
  const hashes = new Map<string, string>(
    options.clients.flatMap((client) =>
      client.auth.method === "client_secret"
        ? [[client.id, client.auth.secretHash] as const]
        : [],
    ),
  );
  return {
    method: "client_secret",
    applies: ({ params, headers }) =>
      params.has("client_secret") ||
      BASIC_PREFIX.test(headers.get("authorization") ?? ""),
    async authenticate({ params, headers }) {
      const header = headers.get("authorization") ?? "";
      const basic = BASIC_PREFIX.test(header);
      if (basic && params.has("client_secret"))
        return refuse("invalid_request", "two client secret locations");
      let id: string | undefined;
      let secret: string | undefined;
      if (basic) {
        let decoded: string;
        try {
          const encoded = header.replace(BASIC_PREFIX, "").trim();
          decoded = new TextDecoder("utf-8", { fatal: true }).decode(
            Uint8Array.from(atob(encoded), (c) => c.charCodeAt(0)),
          );
        } catch {
          return refuse("invalid_client", "malformed basic credentials");
        }
        const colon = decoded.indexOf(":");
        if (colon < 0)
          return refuse("invalid_client", "malformed basic credentials");
        id = formDecode(decoded.slice(0, colon));
        secret = formDecode(decoded.slice(colon + 1));
        const hinted = params.get("client_id");
        if (hinted !== null && hinted !== id)
          return refuse("invalid_client", "client_id mismatch");
      } else {
        id = params.get("client_id") ?? undefined;
        secret = params.get("client_secret") ?? undefined;
      }
      if (!id || secret === undefined)
        return refuse("invalid_client", "missing client credentials");
      const known = hashes.get(id);
      // An implausible length never matches a configured hash (the CLI issues 43 characters).
      const lengthOk = clientSecretLengthOk(secret);
      const presented = lengthOk
        ? await hashClientSecret(secret)
        : UNKNOWN_CLIENT_HASH;
      const matches = await timingSafeEqual(
        presented,
        known ?? UNKNOWN_CLIENT_HASH,
      );
      if (known === undefined)
        return refuse("invalid_client", "unknown client");
      if (!matches || !lengthOk)
        return refuse("invalid_client", "wrong secret");
      return { ok: true, clientId: id, evidence: { method: "client_secret" } };
    },
  };
}
