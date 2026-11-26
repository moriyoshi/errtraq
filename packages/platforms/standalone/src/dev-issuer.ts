import {
  type ErrtraqPrivateJwk,
  publicJwksOf,
  signJwt,
} from "@moriyoshi/errtraq-core";
import { Hono } from "hono";

/**
 * A built-in OpenID provider for local development only. It auto-approves every authorization
 * request as one fixed local user (no password), so it must never be reachable beyond the local
 * machine; the standalone platform refuses to start it on a non-loopback host.
 *
 * Only the Authorization Code flow with PKCE (S256) is implemented, with exact redirect URI
 * matching, single-use authorization codes and a short code lifetime. Nothing is persisted but the
 * signing key; the codes live in memory.
 */

/** Where the issuer is mounted. */
export const DEV_ISSUER_PATH = "/_dev/oidc";
export const DEV_CLIENT_ID = "errtraq-dev";
export const DEV_SUBJECT = "dev-user";
/** Path of the UI's sign-in callback (see `CALLBACK_PATH` in the UI). */
export const UI_CALLBACK_PATH = "/auth/callback";
const CODE_TTL_SEC = 60;
const TOKEN_TTL_SEC = 3600;
const MAX_PENDING_CODES = 100;
const MAX_FIELD = 2048;
const B64URL = /^[A-Za-z0-9_-]+$/;

export interface DevIssuerOptions {
  /** Full issuer URL, e.g. `http://127.0.0.1:8787/_dev/oidc`. */
  issuer: string;
  privateJwk: ErrtraqPrivateJwk;
  /** Origins whose `/auth/callback` is an accepted redirect URI (and which may call it by CORS). */
  uiOrigins: readonly string[];
  /** Seconds since the epoch. */
  now?: () => number;
  /** The user every sign-in produces. */
  user?: { subject: string; email: string; name: string };
}

interface PendingCode {
  redirectUri: string;
  challenge: string;
  nonce: string | undefined;
  expiresAt: number;
}

function randomCode(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary)
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
}
async function s256(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(verifier),
  );
  let binary = "";
  for (const byte of new Uint8Array(digest))
    binary += String.fromCharCode(byte);
  return btoa(binary)
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
}
/** Plain-text error page: this endpoint is reached by a browser redirect, never a script. */
const bad = (message: string) =>
  new Response(`${message}\n`, {
    status: 400,
    headers: {
      "content-type": "text/plain; charset=utf-8",
      "cache-control": "no-store",
    },
  });

export function createDevIssuer(options: DevIssuerOptions) {
  const now = options.now ?? (() => Math.floor(Date.now() / 1000));
  const user = options.user ?? {
    subject: DEV_SUBJECT,
    email: "dev@localhost",
    name: "Local developer",
  };
  const issuer = options.issuer.replace(/\/+$/, "");
  const redirectUris = new Set(
    options.uiOrigins.map((origin) => `${origin}${UI_CALLBACK_PATH}`),
  );
  const origins = new Set(options.uiOrigins);
  const codes = new Map<string, PendingCode>();
  const sweep = () => {
    const at = now();
    for (const [code, entry] of codes)
      if (entry.expiresAt <= at) codes.delete(code);
  };
  const jwks = publicJwksOf(options.privateJwk);

  const app = new Hono({ strict: false });
  // Browsers fetch discovery, the keys and the token endpoint from the UI origin.
  app.use(`${DEV_ISSUER_PATH}/*`, async (c, next) => {
    const origin = c.req.header("origin");
    const allowed = origin !== undefined && origins.has(origin);
    if (c.req.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: allowed
          ? {
              "access-control-allow-origin": origin,
              "access-control-allow-methods": "GET, POST",
              "access-control-allow-headers": "content-type",
              "access-control-max-age": "600",
              vary: "origin",
            }
          : {},
      });
    }
    await next();
    c.header("Cache-Control", "no-store");
    if (allowed) {
      c.header("Access-Control-Allow-Origin", origin);
      c.header("Vary", "origin");
    }
  });
  app.get(`${DEV_ISSUER_PATH}/.well-known/openid-configuration`, (c) =>
    c.json({
      issuer,
      authorization_endpoint: `${issuer}/authorize`,
      token_endpoint: `${issuer}/token`,
      jwks_uri: `${issuer}/jwks`,
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code"],
      subject_types_supported: ["public"],
      id_token_signing_alg_values_supported: ["ES256"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"],
      scopes_supported: ["openid", "profile", "email"],
    }),
  );
  app.get(`${DEV_ISSUER_PATH}/jwks`, (c) => c.json(jwks));

  app.get(`${DEV_ISSUER_PATH}/authorize`, (c) => {
    const q = (name: string) => {
      const value = c.req.query(name);
      return value !== undefined && value.length <= MAX_FIELD
        ? value
        : undefined;
    };
    // Until both are valid, nothing is ever redirected: an error page, not an open redirect.
    const redirectUri = q("redirect_uri");
    if (!redirectUri || !redirectUris.has(redirectUri))
      return bad("invalid redirect_uri");
    if (q("client_id") !== DEV_CLIENT_ID) return bad("invalid client_id");
    const back = (params: Record<string, string>) => {
      const url = new URL(redirectUri);
      for (const [key, value] of Object.entries(params))
        url.searchParams.set(key, value);
      return c.redirect(url.toString(), 302);
    };
    const state = q("state");
    const echo: Record<string, string> = state === undefined ? {} : { state };
    if (q("response_type") !== "code")
      return back({ error: "unsupported_response_type", ...echo });
    const challenge = q("code_challenge");
    if (
      q("code_challenge_method") !== "S256" ||
      !challenge ||
      !B64URL.test(challenge) ||
      challenge.length < 43
    )
      return back({
        error: "invalid_request",
        error_description: "PKCE with S256 is required",
        ...echo,
      });
    sweep();
    if (codes.size >= MAX_PENDING_CODES)
      return back({ error: "temporarily_unavailable", ...echo });
    const code = randomCode();
    codes.set(code, {
      redirectUri,
      challenge,
      nonce: q("nonce"),
      expiresAt: now() + CODE_TTL_SEC,
    });
    return back({ code, ...echo });
  });

  const tokenError = (error: string, status = 400) =>
    new Response(JSON.stringify({ error }), {
      status,
      headers: {
        "content-type": "application/json",
        "cache-control": "no-store",
      },
    });
  app.post(`${DEV_ISSUER_PATH}/token`, async (c) => {
    if (
      !/^application\/x-www-form-urlencoded/i.test(
        c.req.header("content-type") ?? "",
      )
    )
      return tokenError("invalid_request");
    let form: URLSearchParams;
    try {
      const text = await c.req.text();
      if (text.length > 8192) return tokenError("invalid_request");
      form = new URLSearchParams(text);
    } catch {
      return tokenError("invalid_request");
    }
    if (form.get("grant_type") !== "authorization_code")
      return tokenError("unsupported_grant_type");
    const code = form.get("code") ?? "";
    // Single use: the code is gone whether or not the rest of the request is valid.
    const entry = codes.get(code);
    codes.delete(code);
    const verifier = form.get("code_verifier") ?? "";
    if (
      !entry ||
      entry.expiresAt <= now() ||
      form.get("client_id") !== DEV_CLIENT_ID ||
      form.get("redirect_uri") !== entry.redirectUri ||
      verifier.length < 43 ||
      verifier.length > 128 ||
      !/^[A-Za-z0-9._~-]+$/.test(verifier) ||
      (await s256(verifier)) !== entry.challenge
    )
      return tokenError("invalid_grant");
    const at = now();
    const token = await signJwt(options.privateJwk, {
      iss: issuer,
      aud: DEV_CLIENT_ID,
      sub: user.subject,
      email: user.email,
      email_verified: true,
      name: user.name,
      ...(entry.nonce ? { nonce: entry.nonce } : {}),
      iat: at,
      exp: at + TOKEN_TTL_SEC,
      jti: crypto.randomUUID(),
    });
    return c.json({
      access_token: token,
      id_token: token,
      token_type: "Bearer",
      expires_in: TOKEN_TTL_SEC,
      scope: "openid profile email",
    });
  });
  return { app, issuer, jwks, user, clientId: DEV_CLIENT_ID };
}
